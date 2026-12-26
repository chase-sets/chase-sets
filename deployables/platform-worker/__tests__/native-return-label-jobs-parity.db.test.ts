import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createEasyPostPostageLabelProvider } from "@chase-sets/easypost-postage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as fulfillmentModule } from "@chase-sets/fulfillment";
import {
  createFulfillmentReturnLabelPurchaseReconciliationRunners,
  createFulfillmentReturnShipmentDeadlineSweepRunners,
  type FulfillmentServices,
} from "@chase-sets/fulfillment/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";

const name = "fulfillment_return_label_runner_parity";
const jobs = {
  sweep: "fulfillment.return-shipment-deadline-sweep",
  reconciliation: "fulfillment.return-label-purchase-reconciliation",
} as const;
type Job = keyof typeof jobs;
const intervalMs = 5 * 60 * 1000;
const key = "EZTK_return_label_fixture";
const roles = ["return_label_target_writer", "return_label_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = ["return_label_native", "return_label_control", "return_label_incumbent", "incumbent_control"] as const;
/** Whoever wrote the facts before either job ran. */
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
} as unknown as EventStoreContext;

function configuration() {
  const url = process.env.RETURN_LABEL_RUNNER_URL,
    marker = process.env.RETURN_LABEL_RUNNER_MARKER,
    binary = process.env.RETURN_LABEL_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.RETURN_LABEL_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_return_label_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_return_label_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid return label runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "return-label-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const [native, inc] = [pool("return_label_native"), pool("return_label_incumbent")];
  const [control, otherControl] = [pool("return_label_control"), pool("incumbent_control")];
  // The context's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(fulfillmentModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON fulfillment_return_shipment_operator_pages TO return_label_target_writer;
        GRANT SELECT,INSERT,UPDATE ON fulfillment_return_shipment_label_operations TO return_label_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO return_label_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO return_label_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO return_label_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO return_label_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO return_label_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** What the stand-in answers to one request. `first` happens before it does. */
type Reply = Readonly<{ status?: number; body?: unknown; hangsUp?: true; first?: () => Promise<void> }>;
/** Replies by request, such as "POST shp_1/refund", each list in the order they are asked for. */
type Script = Readonly<Record<string, readonly Reply[]>>;

/** Stands in for EasyPost on this machine: it keeps what it was asked and answers from its script. */
async function startEasyPost() {
  const asked: string[] = [];
  const headers = new Set<string>();
  let script: Script = {};
  let left = new Map<string, Reply[]>();
  const server = createServer((request, response) => {
    const about = (request.method ?? "") + " " + (request.url ?? "").replace("/v2/shipments/", "");
    asked.push(about);
    headers.add([request.headers.authorization, request.headers["content-type"]].join(" "));
    const reply = left.get(about)?.shift();
    void (async () => {
      await reply?.first?.();
      if (reply?.hangsUp) return response.destroy();
      response.writeHead(reply ? (reply.status ?? 200) : 418, { "content-type": "application/json" });
      response.end(typeof reply?.body === "string" ? reply.body : JSON.stringify(reply?.body ?? {}));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rewind = () => {
    left = new Map(Object.entries(script).map(([about, replies]) => [about, [...replies]]));
  };
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`,
    says: (next: Script) => {
      script = next;
      rewind();
    },
    /** What was asked since the last look. The script starts over. */
    asked: () => {
      rewind();
      return asked.splice(0);
    },
    headers,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type EasyPost = Awaited<ReturnType<typeof startEasyPost>>;

/** A label's shipment, as far as either job reads one. */
const shipment = (id: string, more: Record<string, unknown> = {}) => ({ id: "shp_" + id, mode: "test", ...more });
const refund = (id: string, status: string | null): Reply => ({ body: shipment(id, { refund_status: status }) });
/** The refund is not asked for yet, and is taken. */
const refunds = (id: string): Script => ({
  [`GET shp_${id}`]: [refund(id, null)],
  [`POST shp_${id}/refund`]: [refund(id, "submitted")],
});
const purchaseKey = (id: string) => `return-shipment:rsh_${id}:purchase-label`;
/** What a purchase under this return's key comes to. */
const purchase = (id: string, reply: Reply): Script => ({
  ["GET " + encodeURIComponent(purchaseKey(id))]: [reply],
});
const sold = (id: string, more: Record<string, unknown> = {}): Reply => ({
  body: shipment(id, {
    tracking_code: "9400" + id,
    postage_label: {
      id: "pl_" + id,
      label_url: "https://labels.test/1.png",
      label_pdf_url: "https://labels.test/1.pdf",
    },
    selected_rate: { id: "rate_1", carrier: "USPS", service: "Priority", rate: "5.29", currency: "USD" },
    ...more,
  }),
});

/** One runtime's own copy of everything. */
type Side = Readonly<{ db: PgTransactionalPool; control: PgTransactionalPool; services: FulfillmentServices }>;

function side(db: PgTransactionalPool, control: PgTransactionalPool, easypost: EasyPost): Side {
  const services = fulfillmentModule.createServices(createProjectionAwarePool(db), {
    postageLabelProvider: createEasyPostPostageLabelProvider({ apiKey: key, apiBaseUrl: easypost.base, mode: "test" }),
  }) as FulfillmentServices;
  return { db, control, services };
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const short = (id: string) => id.replace("rsh_", "");
/** One pass of the worker's own scheduled runner: what it logged, or that it failed. */
async function incumbent(job: Job, { control, services }: Side) {
  const log: string[] = [];
  const input = {
    services: { fulfillment: services },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_: string, { result }: { result: object }) => log.unshift(Object.values(result).join(" ")),
      warn: (_: string, { returnShipmentId }: { returnShipmentId: string }) => log.push(short(returnShipmentId)),
      error: () => {},
    },
  } as never;
  const runners =
    job === "sweep"
      ? createFulfillmentReturnShipmentDeadlineSweepRunners(input)
      : createFulfillmentReturnLabelPurchaseReconciliationRunners(input);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: jobs[job], kind: "job", leaseName: undefined },
  ]);
  try {
    await leased(control, "job:" + jobs[job], "return-label-incumbent", () => runners[0]!.runOnce({} as never));
    return log.join(" ") || "not due";
  } catch (error) {
    console.info("incumbent failed: " + (error instanceof Error ? error.name : "unknown"));
    return "failed";
  }
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the facts but their ids, positions and times, which must be the store's own and recent.
const facts = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(e)-ARRAY['event_id','global_position','occurred_at','recorded_at','payload'] AS kept,
        payload-ARRAY['voidedAt','expiredAt','readyAt','failedAt'] AS payload,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        occurred_at=recorded_at AS one_time,recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent,
        tenant_id='tnt_test' OR (at ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND at::timestamptz BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute') AS timed
        FROM event_store_events e,LATERAL (SELECT COALESCE(payload->>'voidedAt',payload->>'expiredAt',payload->>'readyAt',payload->>'failedAt') AS at) t
        ORDER BY stream_id,stream_version`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_fact FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
/** What a failed void of a return's own label says in both runtimes. */
const VOID_ERRORS = [
  "The provider rejected the return label refund.",
  "This return label was bought with another postage account, so its refund has to be requested there.",
];
// Every column of the operations but their times, and what a carrier's failure said, which only the incumbent keeps.
const operations = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(o)-ARRAY['created_at','updated_at','completed_at','error_message'] AS kept,
        completed_at=updated_at AS completed,created_at<=updated_at AS moved,
        CASE WHEN operation_kind='void-label' AND error_message<>ALL($1::text[]) THEN 'unsaid' ELSE error_message END AS error
        FROM fulfillment_return_shipment_label_operations o ORDER BY operation_key`,
    [VOID_ERRORS],
  );
// The row count of every table: a job that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  easypost: EasyPost,
  work: (probe: (job: Job, interval?: number) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "return-label-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const probe = async (job: Job, interval = intervalMs) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 65_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 1024) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({ target, control, marker: config.marker, job, interval, key, base: easypost.base }),
        );
        if (!(await done)) throw new Error("return label runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || !/^[a-z0-9 :_-]+$/u.test(receipt)) throw new Error("invalid runner receipt");
        return receipt.replaceAll("rsh_", "");
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("sweep")).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "expires lapsed returns and settles stale label purchases natively with the incumbent's facts, requests to EasyPost and handback",
  async () => {
    if (!config) throw new Error("missing return label fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const easypost = await startEasyPost();
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const ours = side(native, control, easypost);
      const theirs = side(inc, otherControl, easypost);
      const sides = [ours, theirs] as const;

      const at = "2026-06-01T00:00:00.000Z";
      const stream = (id: string) => "fulfillment.return-shipment-rsh_" + id;
      // A key of its own for each command: a return ignores a repeated one.
      const metadata = (id: string, type: string) => ({
        correlationRemedyId: "rmd_" + id,
        causationId: "seed",
        idempotencyKey: ["seed", id, type].join(":"),
        policyVersion: "return-policy-v1",
      });
      const address = {
        name: "Buyer",
        line1: "2 Market St",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      };
      const command = async (
        { services }: Side,
        id: string,
        command: Readonly<{ type: string; [field: string]: unknown }>,
      ) => {
        await services.returnShipments.commandHandler({
          streamId: stream(id),
          context,
          command: { metadata: metadata(id, command.type), ...command } as never,
        });
      };
      const commands = {
        failed: {
          type: "RecordReturnShipmentLabelPurchaseFailed",
          failureReason: "provider-error",
          failureDetail: null,
          failedAt: at,
        },
        accepted: { type: "RecordReturnShipmentCarrierAccepted", occurredAt: at },
        cancelled: { type: "CancelReturnShipment", reason: null, cancelledAt: at },
        noted: { type: "RaiseReturnShipmentException", exceptionType: "damaged-in-transit", notes: null, raisedAt: at },
        voided: {
          type: "VoidReturnShipmentLabel",
          refundStatus: "submitted",
          refundReference: null,
          reason: null,
          voidedAt: at,
        },
      };
      /** A return whose parcel had to leave by then, with its label unless it says otherwise, and what happened to it. */
      const returns = async (
        id: string,
        by: string,
        label: boolean | "another account's" = true,
        ...then: (keyof typeof commands)[]
      ) => {
        for (const side of sides) {
          await command(side, id, {
            type: "RequestReturnShipment",
            returnShipmentId: "rsh_" + id,
            remedyId: "rmd_" + id,
            supportRequestId: "sup_1",
            orderId: "ord_1",
            outboundShipmentId: "shp_1",
            affectedOrderLineIds: ["oli_1"],
            returnDirective: "return-to-seller",
            shipFromSnapshot: address,
            destinationSnapshot: {
              destinationType: "seller",
              sellerAccountId: "acc_seller",
              snapshotVersion: "outbound-shipment-origin-v1",
              displayName: "Seller return",
              displayInstructions: "Use the provided label.",
              postalAddress: { ...address, name: "Seller" },
              region: "us",
              selectedAt: at,
            },
            packageRequirements: { weightOunces: 10, lengthInches: 9, widthInches: 6, heightInches: 2 },
            costPayer: "platform",
            costAllocationReference: null,
            shipByDeadlineAt: by,
            returnByDeadlineAt: "2099-06-20T00:00:00.000Z",
            requestedAt: at,
          });
          if (label)
            await command(side, id, {
              type: "MarkReturnShipmentLabelReady",
              carrierName: "USPS",
              trackingIdentifier: "9400" + id,
              labelProviderReference: "pl_" + id,
              labelDocumentUrl: "https://labels.test/1.pdf",
              postageProviderName: "easypost",
              postageProviderMode: label === true ? "test" : "production",
              postageProviderShipmentId: "shp_" + id,
              postageProviderLabelId: "pl_" + id,
              postageAmountCents: 499,
              postageCurrency: "USD",
              readyAt: at,
            });
          for (const step of then) await command(side, id, commands[step]);
        }
      };
      const lapsed = (hour: number) => `2026-06-10T${String(hour).padStart(2, "0")}:00:00.000Z`;
      /** Brings the pages up to the facts, as the projection does. */
      const reached = new Map<Side, string>();
      const project = async () => {
        for (const side of sides) {
          const { handlers } = side.services.returnShipments.projectors[0]!;
          const fresh = await all(
            side.db,
            "SELECT global_position::text AS position,event_type,payload FROM event_store_events WHERE global_position>$1::bigint ORDER BY global_position",
            [reached.get(side) ?? "0"],
          );
          for (const { position, event_type, payload } of fresh) {
            await handlers[String(event_type)]!({ data: payload } as never);
            reached.set(side, String(position));
          }
        }
      };
      /** A label operation somebody left, by default this account's from yesterday. */
      const leaves = async (
        kind: "purchase" | "void",
        id: string,
        minutes: number,
        status = "pending",
        more: Readonly<{ account?: readonly [string, string]; days?: number; label?: true; says?: string }> = {},
      ) => {
        const operation = `return-shipment:rsh_${id}:${kind}-label`;
        const label = more.label ? ["shp_" + id, "pl_" + id, "9400" + id] : [null, null, null];
        for (const { db } of sides)
          await db.query(
            `INSERT INTO fulfillment_return_shipment_label_operations (operation_key,operation_kind,return_shipment_id,remedy_id,provider_name,provider_mode,idempotency_key,status,created_at,updated_at,provider_shipment_id,provider_label_id,tracking_identifier,error_message)
              VALUES ($1,$2,$3,$4,$7,$8,$1,$5,now()-$9*interval '1 day',now()-$6*interval '1 minute',$10,$11,$12,$13)`,
            [
              operation,
              kind + "-label",
              "rsh_" + id,
              "rmd_" + id,
              status,
              minutes,
              ...(more.account ?? ["easypost", "test"]),
              more.days ?? 1,
              ...label,
              more.says ?? null,
            ],
          );
      };

      async function parity() {
        const kept = await facts(native);
        expect(kept).toEqual(await facts(inc));
        for (const fact of kept)
          expect(fact).toMatchObject({ minted: true, one_time: true, recent: true, timed: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await operations(native)).toEqual(await operations(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
        expect(
          await all(
            native,
            "SELECT DISTINCT error_message FROM fulfillment_return_shipment_label_operations WHERE operation_kind='void-label' AND error_message<>ALL($1::text[])",
            [["The return label void request failed.", ...VOID_ERRORS]],
          ),
        ).toEqual([]);
      }
      /** What the native jobs recorded since the last look, by return. */
      const seen = new Set<string>();
      const news = async () => {
        const recorded = await all(
          native,
          "SELECT event_id AS id,stream_id,event_type FROM event_store_events WHERE tenant_id<>'tnt_test' ORDER BY global_position",
        );
        const fresh = recorded.filter(({ id }) => !seen.has(String(id)));
        for (const { id } of fresh) seen.add(String(id));
        return fresh
          .map(({ stream_id, event_type }) => {
            const id = String(stream_id).replace("fulfillment.return-shipment-rsh_", "");
            return id + "+" + String(event_type).split(".")[2];
          })
          .join(" ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        // A purchase is asked for by its return's key, which the script above spells out.
        const said = receipt.join(" | ").replaceAll(/return-shipment%3Arsh_([a-z-]+)%3Apurchase-label/gu, "$1");
        receipts.push(tag + "=" + said);
        console.info(receipts.at(-1));
      };
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, easypost, async (probe) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(easypost.asked()).toEqual([]);
        // The native job and the incumbent's over the same returns, each asking EasyPost the same.
        const both = async (tag: string, job: Job) => {
          const ran = await probe(job);
          const asked = easypost.asked();
          const counted = await incumbent(job, theirs);
          expect(easypost.asked(), tag).toEqual(asked);
          note(tag, ran, counted, asked.join(", "), await news());
          await parity();
        };
        const again = async (tag: string, job: Job) => {
          await comeDue();
          await both(tag, job);
        };

        // One worker runs a job at a time, at most once in its interval.
        for (const job of ["sweep", "reconciliation"] as const) {
          note("a-contended", await leased(control, "job:" + jobs[job], "another-worker", () => probe(job)));
          await both("a-empty", job);
          await both("a-again", job);
          note("a-shorter", await probe(job, 60_000));
        }
        await parity();
        console.info("a: schedule");

        // Lapsed returns: without a label to pay back, with one in every state of its refund, and some
        // that moved on since their page was written.
        await returns("bare", lapsed(1), false);
        await returns("plain", lapsed(2));
        await returns("before", lapsed(3));
        await returns("twice", lapsed(4));
        await returns("voided", lapsed(5), true, "voided");
        await returns("failed", lapsed(6), false, "failed");
        await returns("refused", lapsed(7));
        await returns("cannot", lapsed(8));
        await returns("down", lapsed(9));
        await returns("hung", lapsed(10));
        await returns("silent", lapsed(11));
        await returns("moved", lapsed(12));
        await returns("ended", lapsed(13));
        await returns("gone", lapsed(14), true, "accepted");
        await returns("later", "2099-06-10T00:00:00.000Z");
        // A label the return does not keep every id of, as an old fact may have left it.
        await returns("partial", lapsed(15), false);
        for (const { db } of sides)
          await createPostgresEventStore({ pool: db }).appendToStream({
            streamId: stream("partial"),
            expectedVersion: "any",
            context,
            events: [
              {
                eventType: "fulfillment.return-shipment.label-ready.v1",
                payload: { returnShipmentId: "rsh_partial", postageProviderShipmentId: "shp_partial", readyAt: at },
              },
            ],
          });
        await project();
        for (const side of sides) {
          await command(side, "moved", commands.accepted);
          await command(side, "ended", commands.cancelled);
        }
        const none = (id: string) => refund(id, null);
        easypost.says({
          ...refunds("plain"),
          "GET shp_before": [refund("before", "refunded")],
          "GET shp_twice": [none("twice"), refund("twice", "submitted")],
          "POST shp_twice/refund": [{ status: 422, body: { error: { message: "2 Market St" } } }],
          "GET shp_refused": [none("refused")],
          "POST shp_refused/refund": [refund("refused", "rejected")],
          "GET shp_cannot": [none("cannot"), none("cannot")],
          "POST shp_cannot/refund": [{ status: 422, body: { error: { message: "2 Market St" } } }],
          "GET shp_down": [{ status: 500, body: { error: { message: "2 Market St" } } }],
          "GET shp_hung": [{ hangsUp: true }],
          "GET shp_silent": [none("silent")],
          "POST shp_silent/refund": [none("silent")],
        });
        await both("b-not-yet", "sweep");
        await again("b-lapsed", "sweep");
        // Those that failed are tried again, the longest untried first and after one never tried.
        await returns("fresh", lapsed(20));
        await project();
        easypost.says({
          ...refunds("fresh"),
          "GET shp_refused": [refund("refused", "rejected")],
          "GET shp_cannot": [refund("cannot", "not_applicable")],
          ...refunds("down"),
          "GET shp_hung": [refund("hung", "submitted")],
          ...refunds("silent"),
        });
        await again("b-retried", "sweep");
        await project();
        easypost.says({ "GET shp_refused": [refund("refused", "refunded")], ...refunds("cannot") });
        await again("b-refunded", "sweep");
        await project();
        await again("b-none", "sweep");
        console.info("b: lapsed returns");

        // A refund whose answer was never recorded is asked after, not for another.
        await returns("asked", lapsed(1));
        await leaves("void", "asked", 1);
        await project();
        easypost.says({ "GET shp_asked": [refund("asked", "submitted")] });
        await again("c-unrecorded", "sweep");
        await project();
        // A parcel handed over while its refund is asked for keeps its return open, and the operation unsettled.
        let running: Side = ours;
        const meanwhile = (id: string, step: keyof typeof commands): Reply => ({
          ...refund(id, "submitted"),
          first: () => command(running, id, commands[step]),
        });
        const apart = async (tag: string, job: Job) => {
          await comeDue();
          running = ours;
          const ran = await probe(job);
          const asked = easypost.asked();
          running = theirs;
          const counted = await incumbent(job, theirs);
          expect(easypost.asked(), tag).toEqual(asked);
          note(tag, ran, counted, asked.join(", "), await news());
        };
        await returns("racing", lapsed(1));
        await project();
        easypost.says({
          "GET shp_racing": [none("racing")],
          "POST shp_racing/refund": [meanwhile("racing", "accepted")],
        });
        await apart("c-handed-over", "sweep");
        await parity();
        await project();
        await again("c-in-custody", "sweep");
        // Any other fact does not matter to the native job. The incumbent refuses, and asks again on its next pass.
        await returns("noted", lapsed(1));
        await project();
        easypost.says({ "GET shp_noted": [none("noted")], "POST shp_noted/refund": [meanwhile("noted", "noted")] });
        await apart("c-noted", "sweep");
        easypost.says({ "GET shp_noted": [refund("noted", "submitted")] });
        await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("c-noted-incumbent", await incumbent("sweep", theirs), easypost.asked().join(", "));
        await parity();
        await project();
        console.info("c: what happens meanwhile");

        // Purchases nobody settled, by what EasyPost has for each and where its return stands.
        await returns("found", "2099-06-10T00:00:00.000Z", false);
        await returns("retried", "2099-06-10T00:00:00.000Z", false, "failed");
        await returns("labelled", "2099-06-10T00:00:00.000Z");
        await returns("over", "2099-06-10T00:00:00.000Z", false, "cancelled");
        const waiting = ["nothing", "listed", "astray", "unbought", "untracked", "off", "cut", "bare-label", "recent"];
        for (const id of waiting) await returns(id, "2099-06-10T00:00:00.000Z", false);
        const stale = ["found", "retried", "labelled", "over", "unknown", ...waiting.slice(0, -1)];
        for (const [i, id] of stale.entries())
          await leaves("purchase", id, 60 - i, id === "retried" ? "provider-succeeded" : "pending");
        await leaves("purchase", "recent", 4);
        await leaves("void", "found", 60);
        const unknown: Reply = { status: 404, body: { error: { message: "2 Market St" } } };
        easypost.says({
          ...purchase("found", sold("found")),
          ...purchase(
            "retried",
            // A live label without a price, whose document is no PDF.
            sold("retried", {
              mode: "production",
              selected_rate: null,
              postage_label: { label_url: "https://labels.test/1.png" },
            }),
          ),
          // Neither return can use the label its purchase bought, so each is given back at once.
          ...purchase("labelled", sold("other")),
          ...refunds("other"),
          ...purchase("over", sold("over")),
          ...refunds("over"),
          ...purchase("unknown", sold("unknown")),
          ...purchase("nothing", unknown),
          ...purchase("listed", unknown),
          ...purchase("astray", unknown),
          // A key EasyPost does not know is looked for among the latest shipments, if those can be read.
          "GET /v2/shipments?page_size=100": [
            { body: { shipments: [shipment("else", { reference: "another" })] } },
            {
              body: {
                shipments: [
                  shipment("else", { reference: null }),
                  sold("listed", { reference: purchaseKey("listed") }).body,
                ],
              },
            },
            unknown,
          ],
          ...purchase("unbought", { body: shipment("unbought", { tracking_code: null, postage_label: null }) }),
          ...purchase("untracked", sold("untracked", { tracking_code: "" })),
          ...purchase("off", { status: 503, body: "down" }),
          ...purchase("cut", { hangsUp: true }),
          ...purchase("bare-label", sold("bare-label", { postage_label: { id: "pl_1" } })),
        });
        await again("d-stale", "reconciliation");
        // The native job puts back those it could not settle, so that they do not hold up the others.
        const untried = (db: PgQueryable) =>
          all(
            db,
            "SELECT return_shipment_id AS id FROM fulfillment_return_shipment_label_operations WHERE status='pending' AND operation_kind='purchase-label' AND updated_at<now()-interval '5 minutes' ORDER BY updated_at",
          );
        const unsettled = ["astray", "untracked", "off", "cut", "bare-label"];
        expect(await untried(native)).toEqual([]);
        expect(await untried(inc)).toEqual(unsettled.map((id) => ({ id: "rsh_" + id })));
        await comeDue();
        note("d-put-back", await probe("reconciliation"), easypost.asked().length);
        const age = async (ids: string[]) => {
          for (const [i, id] of ids.entries())
            for (const { db } of sides)
              await db.query(
                "UPDATE fulfillment_return_shipment_label_operations SET updated_at=now()-$2*interval '1 minute' WHERE operation_key=$1",
                [purchaseKey(id), 60 - i],
              );
        };
        await age(unsettled);
        easypost.says(Object.assign({}, ...unsettled.map((id) => purchase(id, sold(id)))));
        await again("d-back", "reconciliation");
        // One started less than 30 minutes ago may still get its label, so finding none settles nothing.
        const unsold = (id: string) =>
          purchase(id, { body: shipment(id, { tracking_code: null, postage_label: null }) });
        const started = async (minutes: number) => {
          for (const { db } of sides)
            await db.query(
              "UPDATE fulfillment_return_shipment_label_operations SET created_at=now()-$2*interval '1 minute' WHERE operation_key=ANY($1)",
              [[purchaseKey("late"), purchaseKey("never")], minutes],
            );
        };
        for (const id of ["late", "never"]) {
          await returns(id, "2099-06-10T00:00:00.000Z", false);
          await leaves("purchase", id, id === "late" ? 20 : 19);
        }
        await started(29);
        easypost.says({ ...unsold("late"), ...unsold("never") });
        await again("d-young", "reconciliation");
        await started(90);
        await age(["late", "never"]);
        easypost.says({ ...purchase("late", sold("late")), ...unsold("never") });
        await again("d-old", "reconciliation");
        console.info("d: stale purchases");

        // Where they differ, only the native job is asked: an answer it cannot make out asks for no refund,
        // and a label no return can take leaves its purchase as it was.
        const alone = async (tag: string, job: Job) => {
          await comeDue();
          note(tag, await probe(job), easypost.asked().join(", "), await news());
        };
        await returns("odd", lapsed(1));
        await project();
        easypost.says({ "GET shp_odd": [{ body: "<html>" }], "POST shp_odd/refund": [refund("odd", "submitted")] });
        await alone("e-unreadable", "sweep");
        easypost.says(refunds("odd"));
        await again("e-readable", "sweep");
        await project();
        await returns("blank", "2099-06-10T00:00:00.000Z", false);
        await leaves("purchase", "blank", 60);
        easypost.says(purchase("blank", sold("blank", { tracking_code: " " })));
        await alone("e-blank", "reconciliation");
        await age(["blank"]);
        easypost.says(purchase("blank", sold("blank")));
        await again("e-tracked", "reconciliation");
        console.info("e: answers the incumbent takes otherwise");

        // Neither job gets far without the operations, and nothing is asked.
        await returns("last", lapsed(1));
        await project();
        easypost.says(refunds("last"));
        const operationsTable = "fulfillment_return_shipment_label_operations";
        for (const { db } of sides) await db.query(`ALTER TABLE ${operationsTable} RENAME TO gone`);
        for (const job of ["sweep", "reconciliation"] as const) {
          await comeDue();
          note("f-no-operations", await probe(job), await incumbent(job, theirs), easypost.asked().length);
        }
        for (const { db } of sides) await db.query(`ALTER TABLE gone RENAME TO ${operationsTable}`);
        await again("f-back", "sweep");
        await project();
        console.info("f: refused reads");

        // Both workers know the job during a handover, and one runs each interval.
        await returns("first", lapsed(1));
        await project();
        easypost.says(refunds("first"));
        await comeDue();
        note("g-native", await probe("sweep"));
        note("g-incumbent-waits", await incumbent("sweep", ours));
        easypost.asked();
        await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await incumbent("sweep", theirs);
        await parity();
        await returns("second", lapsed(1));
        await project();
        easypost.says(refunds("second"));
        await comeDue();
        note("g-incumbent", await incumbent("sweep", ours));
        note("g-native-waits", await probe("sweep"));
        easypost.asked();
        await incumbent("sweep", theirs);
        easypost.asked();
        await news();
        await parity();
        console.info("g: handover and handback");

        // Labels no return can use, by what the carrier says of the refund, and where the return has room to say so.
        const far = "2099-06-10T00:00:00.000Z";
        await returns("turned", far, false, "cancelled");
        await returns("own", far);
        await returns("mute", far, false, "cancelled");
        await returns("tracked", far);
        await returns("said", far, false);
        const found = ["turned", "own", "mute", "tracked"];
        for (const [i, id] of found.entries()) await leaves("purchase", id, 60 - i);
        // A purchase that ends without a label keeps what stopped it.
        await leaves("purchase", "said", 50, "pending", { says: "The postage provider answered HTTP 500." });
        easypost.says({
          ...purchase("turned", sold("turned")),
          "GET shp_turned": [none("turned")],
          "POST shp_turned/refund": [refund("turned", "rejected")],
          ...purchase("own", sold("spare")),
          "GET shp_spare": [refund("spare", "rejected")],
          ...purchase("mute", sold("mute")),
          "GET shp_mute": [{ hangsUp: true }],
          // The return's own label, by its tracking code alone.
          ...purchase("tracked", sold("twin", { tracking_code: "9400 TRACKED" })),
          ...unsold("said"),
        });
        await again("h-unused", "reconciliation");
        // A void is due again five minutes after it was asked for, and once a day while the carrier decides.
        const untouched = async (id: string, hours: number) => {
          for (const { db } of sides)
            await db.query(
              "UPDATE fulfillment_return_shipment_label_operations SET updated_at=now()-$2*interval '1 hour' WHERE operation_kind='orphan-label-void' AND return_shipment_id=$1",
              ["rsh_" + id, hours],
            );
        };
        await again("h-taken", "reconciliation");
        await untouched("mute", 1);
        easypost.says(refunds("mute"));
        await again("h-asked", "reconciliation");
        await untouched("mute", 23);
        await again("h-same-day", "reconciliation");
        await untouched("mute", 25);
        easypost.says({ "GET shp_mute": [refund("mute", "submitted")] });
        await again("h-next-day", "reconciliation");
        await untouched("mute", 25);
        easypost.says({ "GET shp_mute": [refund("mute", "refunded")] });
        await again("h-refunded", "reconciliation");
        await untouched("mute", 25);
        await again("h-done", "reconciliation");
        console.info("h: labels given back");

        // Purchases another account made, and one of this account's that nobody can look up any more. They wait two
        // days for that account.
        const live = { account: ["easypost", "production"] } as const;
        for (const id of ["away", "lost", "unseen"]) await returns(id, far, false);
        await returns("kept", far);
        await returns("theirs", far, false, "cancelled");
        await leaves("purchase", "away", 60, "pending", live);
        await leaves("purchase", "lost", 59, "pending", { ...live, days: 3 });
        await leaves("purchase", "kept", 58, "pending", { ...live, days: 3 });
        await leaves("purchase", "nobody", 57, "pending", { ...live, days: 3 });
        await leaves("purchase", "theirs", 56, "provider-succeeded", { account: ["another", "test"], label: true });
        await leaves("purchase", "unseen", 55, "provider-succeeded", { label: true });
        easypost.says(unsold("unseen"));
        await again("i-another", "reconciliation");
        for (const { db } of sides)
          await db.query(
            "UPDATE fulfillment_return_shipment_label_operations SET created_at=now()-interval '3 days' WHERE operation_key=ANY($1)",
            [["away", "unseen"].map(purchaseKey)],
          );
        await age(["away", "unseen"]);
        await untouched("theirs", 47);
        await again("i-two-days", "reconciliation");
        // Then support is told of a label only that account can give back, whether its refund was asked for or not.
        await returns("half", far, false, "cancelled");
        await returns("spare", far);
        for (const [i, id] of ["half", "spare"].entries())
          for (const { db } of sides)
            await db.query(
              `INSERT INTO fulfillment_return_shipment_label_operations (operation_key,operation_kind,return_shipment_id,remedy_id,provider_name,provider_mode,idempotency_key,status,provider_shipment_id,provider_label_id,tracking_identifier,created_at,updated_at)
                VALUES ($1,'orphan-label-void',$2,$3,'easypost','production',$1,'provider-succeeded','shp_far','pl_far','9400far',now()-interval '5 days',now()-$4*interval '1 hour')`,
              [`return-shipment:rsh_${id}:void-unused-label:shp_far`, "rsh_" + id, "rmd_" + id, 51 - i],
            );
        await untouched("theirs", 52);
        await again("i-given-up", "reconciliation");
        await again("i-none", "reconciliation");
        // A lapsed return whose own label another account bought stays open, and nobody is asked.
        await returns("elsewhere", lapsed(1), "another account's");
        await project();
        await again("i-lapsed", "sweep");
        await again("i-lapsed", "sweep");
        console.info("i: another account");
      });
      // Every request named the account, and said nothing else.
      expect([...easypost.headers]).toEqual([`Basic ${Buffer.from(key + ":").toString("base64")} application/json`]);
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await easypost.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job read as due, reached and settled, and why it could not settle each other one; what the
// incumbent counted (the reconciliation: checked, attached, failed, voided and refused), with each return it could
// not settle; what each asked EasyPost; and the facts the native one recorded.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | 0 0 0 |  | ",
  "a-again=not due | not due |  | ",
  "a-shorter=not due",
  "a-contended=contended",
  "a-empty=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "a-again=not due | not due |  | ",
  "a-shorter=not due",
  "b-not-yet=not due | not due |  | ",
  "b-lapsed=ran 14 9 7 refused:refund-refused cannot:refund-refused down:carrier-refused-500 hung:carrier-unreachable silent:carrier-unreadable | 14 7 2 refused cannot down hung silent | GET shp_plain, POST shp_plain/refund, GET shp_before, GET shp_twice, POST shp_twice/refund, GET shp_twice, GET shp_refused, POST shp_refused/refund, GET shp_cannot, POST shp_cannot/refund, GET shp_cannot, GET shp_down, GET shp_hung, GET shp_silent, POST shp_silent/refund | bare+expired plain+label-voided plain+expired before+label-voided before+expired twice+label-voided twice+expired voided+expired failed+expired partial+expired",
  "b-retried=ran 6 4 4 refused:refund-refused cannot:refund-refused | 6 4 0 refused cannot | GET shp_fresh, POST shp_fresh/refund, GET shp_refused, GET shp_cannot, GET shp_down, POST shp_down/refund, GET shp_hung, GET shp_silent, POST shp_silent/refund | fresh+label-voided fresh+expired down+label-voided down+expired hung+label-voided hung+expired silent+label-voided silent+expired",
  "b-refunded=ran 2 2 2 | 2 2 0 | GET shp_refused, GET shp_cannot, POST shp_cannot/refund | refused+label-voided refused+expired cannot+label-voided cannot+expired",
  "b-none=ran 0 0 0 | 0 0 0 |  | ",
  "c-unrecorded=ran 1 1 1 | 1 1 0 | GET shp_asked | asked+label-voided asked+expired",
  "c-handed-over=ran 1 0 0 racing:record-refused | 1 0 0 racing | GET shp_racing, POST shp_racing/refund | ",
  "c-in-custody=ran 0 0 0 | 0 0 0 |  | ",
  "c-noted=ran 1 1 1 | 1 0 0 noted | GET shp_noted, POST shp_noted/refund | noted+label-voided noted+expired",
  "c-noted-incumbent=1 1 0 | GET shp_noted",
  "d-stale=ran 13 6 6 nothing:not-purchased astray:carrier-refused-404 unbought:not-purchased untracked:carrier-unreadable off:carrier-refused-503 cut:carrier-unreachable bare-label:carrier-unreadable | 13 4 2 2 0 astray untracked off cut bare-label | GET found, GET retried, GET labelled, GET shp_other, POST shp_other/refund, GET over, GET shp_over, POST shp_over/refund, GET unknown, GET nothing, GET /v2/shipments?page_size=100, GET listed, GET /v2/shipments?page_size=100, GET astray, GET /v2/shipments?page_size=100, GET unbought, GET untracked, GET off, GET cut, GET bare-label | found+label-ready retried+label-ready listed+label-ready",
  "d-put-back=ran 0 0 0 | 0",
  "d-back=ran 5 5 5 | 5 5 0 0 0 | GET astray, GET untracked, GET off, GET cut, GET bare-label | astray+label-ready untracked+label-ready off+label-ready cut+label-ready bare-label+label-ready",
  "d-young=ran 2 2 0 | 2 0 0 0 0 | GET late, GET never | ",
  "d-old=ran 2 1 1 never:not-purchased | 2 1 1 0 0 | GET late, GET never | late+label-ready",
  "e-unreadable=ran 1 0 0 odd:carrier-unreadable | GET shp_odd | ",
  "e-readable=ran 1 1 1 | 1 1 0 | GET shp_odd, POST shp_odd/refund | odd+label-voided odd+expired",
  "e-blank=ran 1 0 0 blank:record-refused | GET blank | ",
  "e-tracked=ran 1 1 1 | 1 1 0 0 0 | GET blank | blank+label-ready",
  "f-no-operations=database refused | failed | 0",
  "f-no-operations=database refused | failed | 0",
  "f-back=ran 1 1 1 | 1 1 0 | GET shp_last, POST shp_last/refund | last+label-voided last+expired",
  "g-native=ran 1 1 1",
  "g-incumbent-waits=not due",
  "g-incumbent=1 1 0",
  "g-native-waits=not due",
  "h-unused=ran 5 2 1 own:unused-label-refund-refused mute:carrier-unreachable said:not-purchased | 5 1 1 0 2 own mute | GET turned, GET shp_turned, POST shp_turned/refund, GET own, GET shp_spare, GET mute, GET shp_mute, GET tracked, GET said | turned+label-purchase-failed",
  "h-taken=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "h-asked=ran 1 1 1 | 1 0 0 1 0 | GET shp_mute, POST shp_mute/refund | ",
  "h-same-day=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "h-next-day=ran 1 1 0 | 1 0 0 0 0 | GET shp_mute | ",
  "h-refunded=ran 1 1 0 | 1 0 0 0 0 | GET shp_mute | ",
  "h-done=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "i-another=ran 6 3 0 lost:label-purchase-unconfirmed kept:label-purchase-unconfirmed nobody:label-purchase-unconfirmed | 6 0 3 0 0 kept nobody | GET unseen | lost+label-purchase-failed",
  "i-two-days=ran 2 0 0 away:label-purchase-unconfirmed unseen:label-purchase-unconfirmed | 2 0 2 0 0 | GET unseen | away+label-purchase-failed unseen+label-purchase-failed",
  "i-given-up=ran 3 2 0 spare:unused-label-account-changed | 3 0 0 0 3 spare |  | theirs+label-purchase-failed half+label-purchase-failed",
  "i-none=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "i-lapsed=ran 1 0 0 elsewhere:postage-account-changed | 1 0 0 elsewhere |  | ",
  "i-lapsed=ran 1 0 0 elsewhere:postage-account-changed | 1 0 0 elsewhere |  | ",
];
