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
  createFulfillmentSupportReturnLabelRunners,
  type FulfillmentServices,
} from "@chase-sets/fulfillment/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";

const name = "fulfillment_return_label_runner_parity";
const jobs = {
  support: "fulfillment.support-return-labels",
  reconciliation: "fulfillment.return-label-purchase-reconciliation",
} as const;
type Job = keyof typeof jobs;
const intervals = { support: 5_000, reconciliation: 5 * 60 * 1000 } as const;
const key = "EZTK_return_label_fixture";
const roles = ["return_label_target_writer", "return_label_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = ["return_label_native", "return_label_control", "return_label_incumbent", "incumbent_control"] as const;
/** Whoever wrote the facts before either job ran. */
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
} as unknown as EventStoreContext;
/** Whoever settled the support case, as its queued work keeps them. */
const settledBy = {
  tenantId: "tnt_support",
  audit: { performedByUserId: "usr_operator", forAccountId: "acc_buyer" },
  trace: { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" },
};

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
        GRANT SELECT,UPDATE ON fulfillment_support_return_label_work TO return_label_target_writer;
        GRANT SELECT ON fulfillment_support_return_sources,fulfillment_support_return_remedy_sources TO return_label_target_writer;
        GRANT SELECT ON fulfillment_shipment_pages,fulfillment_shipment_line_pages TO return_label_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO return_label_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO return_label_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO return_label_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO return_label_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO return_label_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** What the stand-in answers to one request. `first` happens before it does. */
type Reply = Readonly<{ status?: number; body?: unknown; hangsUp?: true; first?: () => Promise<void> }>;
/** Replies by request, such as "new found" for a shipment to buy a label of, or "POST shp_1/refund". */
type Script = Readonly<Record<string, Reply>>;

/** The page of the account's latest shipments. */
const LATEST = "?page_size=100";

const purchaseKey = (id: string) => `return-shipment:rsh_${id}:purchase-label`;
/** Stands in for EasyPost on this machine: it keeps what it was asked and answers from its script. */
async function startEasyPost() {
  const asked: { about: string; body: unknown }[] = [];
  const headers = new Set<string>();
  let script: Script = {};
  const server = createServer((request, response) => {
    void (async () => {
      let sent = "";
      for await (const chunk of request.setEncoding("utf8")) sent += String(chunk);
      const body = sent ? (JSON.parse(sent) as { shipment?: { reference?: string } }) : null;
      const path = decodeURIComponent((request.url ?? "").replace(/^\/v2\/shipments\/?/u, ""));
      const about = (path ? request.method + " " + path : "new " + (body?.shipment?.reference ?? "")).replace(
        /return-shipment:rsh_([a-z-]+):purchase-label/u,
        "$1",
      );
      asked.push({ about, body });
      headers.add([request.headers.authorization, request.headers["content-type"]].join(" "));
      const reply = script[about];
      await reply?.first?.();
      if (reply?.hangsUp) return response.destroy();
      response.writeHead(reply ? (reply.status ?? 200) : 418, { "content-type": "application/json" });
      response.end(JSON.stringify(reply?.body ?? {}));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`,
    says: (next: Script) => void (script = next),
    /** What was asked since the last look. */
    asked: () => asked.splice(0),
    headers,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type EasyPost = Awaited<ReturnType<typeof startEasyPost>>;

/** What the carrier says when it refuses, which may repeat an address. */
const refusal = { error: { message: "2 Market St" } };
const rate = (service: string, amount: string) => ({
  id: "rate_" + service,
  carrier: "USPS",
  service,
  rate: amount,
  currency: "USD",
});
const rates = [
  { ...rate("Ground", "4.10"), carrier: "UPS" },
  rate("Priority", "9.10"),
  rate("GroundAdvantage", "4.63"),
];
/** The carrier's rates for a new shipment. */
const rated = (id: string, offered: readonly object[] = rates): Reply => ({
  body: { id: "eps_" + id, mode: "test", rates: offered },
});
const bought = (id: string): Reply => ({
  body: {
    id: "eps_" + id,
    mode: "test",
    tracking_code: "9400" + id,
    postage_label: { id: "pl_" + id, label_pdf_url: `https://labels.example.test/${id}.pdf` },
    selected_rate: rate("GroundAdvantage", "4.63"),
  },
});
/** The carrier offers the service and sells the label. */
const sells = (id: string): Script => ({ ["new " + id]: rated(id), [`POST eps_${id}/buy`]: bought(id) });
/** No label was ever bought under this return's key, and none of the latest shipments is for it. */
const unbought = (id: string): Script => ({
  ["GET " + id]: { status: 404, body: refusal },
  ["GET " + LATEST]: { body: { shipments: [] } },
});
const refund = (id: string, status: string | null): Reply => ({
  body: { id: "eps_" + id, mode: "test", refund_status: status },
});
/** The refund is not asked for yet, and is taken. */
const refunds = (id: string): Script => ({
  [`GET eps_${id}`]: refund(id, null),
  [`POST eps_${id}/refund`]: refund(id, "submitted"),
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

/** One pass of the worker's own scheduled runner: the work it could not settle, or that it failed. */
async function incumbent(job: Job, { control, services }: Side) {
  const log: string[] = [];
  const input = {
    services: { fulfillment: services },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_: string, { result }: { result: object }) => log.unshift(Object.values(result).join(" ")),
      warn: (_: string, about: Readonly<Record<"supportRequestId" | "operation" | "problem", string>>) =>
        log.push([about.supportRequestId.replace("sup_", ""), about.operation, about.problem].join(":")),
      error: () => {},
    },
  } as never;
  const runners =
    job === "support"
      ? createFulfillmentSupportReturnLabelRunners(input)
      : createFulfillmentReturnLabelPurchaseReconciliationRunners(input);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: jobs[job], kind: "job", leaseName: undefined },
  ]);
  try {
    await leased(control, "job:" + jobs[job], "return-label-incumbent", () => runners[0]!.runOnce({} as never));
    return log.join(" ") || "-";
  } catch (error) {
    console.info("incumbent failed: " + (error instanceof Error ? error.name : "unknown"));
    return "failed";
  }
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const RECENT = "BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute'";
// Every column of the facts but their ids, positions and times, which must be the store's own and recent, and what a
// failure is said to come from, which only the incumbent takes from the carrier.
const facts = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(e)-ARRAY['event_id','global_position','occurred_at','recorded_at','payload'] AS kept,
        payload-ARRAY['requestedAt','voidedAt','failedAt','readyAt','failureDetail'] #- '{destinationSnapshot,selectedAt}' AS payload,
        payload->>'failureDetail' IS NOT NULL AS detailed,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,recorded_at ${RECENT} AS recent,
        tenant_id='tnt_test' OR (at ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' AND at::timestamptz ${RECENT}) AS timed,
        tenant_id='tnt_test' OR event_type NOT LIKE '%.requested.%' OR
          (payload#>>'{destinationSnapshot,selectedAt}')::timestamptz ${RECENT} AS selected
        FROM event_store_events e,LATERAL (SELECT COALESCE(payload->>'requestedAt',payload->>'voidedAt',payload->>'failedAt',payload->>'readyAt') AS at) t
        ORDER BY stream_id,stream_version`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_fact FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// Every column of the operations but their times and what a failure is said to come from.
const operations = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(o)-ARRAY['created_at','updated_at','completed_at','error_message'] AS kept,
        completed_at=updated_at AS completed,created_at<=updated_at AS moved,error_message IS NOT NULL AS said
        FROM fulfillment_return_shipment_label_operations o ORDER BY operation_key`,
  );
// Every column of the work, with the minutes until its next turn.
const work = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(w)-ARRAY['queued_at','due_at'] AS kept,round(extract(epoch FROM due_at-now())/60)::int AS due_in
        FROM fulfillment_support_return_label_work w ORDER BY support_request_id,operation`,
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
  work: (probe: (job: Job) => Promise<string>) => Promise<void>,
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
      const probe = async (job: Job) => {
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
          JSON.stringify({
            target,
            control,
            marker: config.marker,
            job,
            interval: intervals[job],
            key,
            base: easypost.base,
          }),
        );
        if (!(await done)) throw new Error("return label runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || !/^[a-z0-9 :_-]+$/u.test(receipt)) throw new Error("invalid runner receipt");
        return receipt.replaceAll(/sup_|rsh_/gu, "");
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("support")).toBe("pass refused");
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
  "buys and voids the return labels of support cases natively with the incumbent's facts, work, requests to EasyPost and handback",
  async () => {
    if (!config) throw new Error("missing return label fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const easypost = await startEasyPost();
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const ours = side(native, control, easypost);
      const theirs = side(inc, otherControl, easypost);
      const sides = [ours, theirs] as const;
      const each = async (sql: string, values: readonly unknown[] = []) => {
        for (const { db } of sides) await db.query(sql, values);
      };

      const at = "2026-06-01T00:00:00.000Z";
      const address = (name: string) => ({
        name,
        line1: "2 Market St",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      });
      const parcel = {
        mailpieceClass: "parcel",
        serviceLevel: "ground-parcel",
        weightOunces: 10,
        lengthInches: 9,
        widthInches: 6,
        heightInches: 2,
      };
      const letter = { ...parcel, mailpieceClass: "letter", serviceLevel: "letter", weightOunces: 1.5 };

      /** The order a support case is about and the parcel it left in. */
      type Given = Readonly<{
        packages?: readonly object[];
        destination?: object;
        /** The lines the case is about, when they are not the shipment's. */
        about?: readonly string[];
        sourced?: false;
        directive?: string | null;
      }>;
      const sources = async (id: string) =>
        each("INSERT INTO fulfillment_support_return_sources VALUES ($1,$2,$3::jsonb,now())", [
          "sup_" + id,
          "ord_" + id,
          JSON.stringify(["oli_" + id]),
        ]);
      const ships = async (id: string, order: string, line: string, created: string, given: Given = {}) => {
        await each(
          `INSERT INTO fulfillment_shipment_pages (shipment_id,order_id,buyer_account_id,seller_account_id,shipping_option,
              shipping_destination_snapshot,shipping_origin_snapshot,shipping_plan_snapshot,display_reference,status,package_status,created_at,updated_at)
            VALUES ('shp_'||$1::text,'ord_'||$2::text,'acc_buyer','acc_seller','standard',$3::jsonb,$4::jsonb,$5::jsonb,$1,'delivered','prepared',$6,$6)`,
          [
            id,
            order,
            JSON.stringify(given.destination ?? address("Buyer")),
            JSON.stringify(address("Seller")),
            JSON.stringify({ packages: given.packages ?? [parcel] }),
            created,
          ],
        );
        await each(
          `INSERT INTO fulfillment_shipment_line_pages (shipment_id,line_id,line_index,order_line_id,catalog_catalog_item_id,product_id,item_title,quantity)
            VALUES ('shp_'||$1::text,'sli_1',0,'oli_'||$2::text,'cat_1','prd_1','Card',1)`,
          [id, line],
        );
      };
      const cases = async (id: string, given: Given = {}) => {
        await ships(id, id, id, "2026-05-01T00:00:00.000Z", given);
        if (given.sourced !== false) await sources(id);
        if (given.about)
          await each(
            "UPDATE fulfillment_support_return_sources SET affected_order_line_ids=$2::jsonb WHERE support_request_id=$1",
            ["sup_" + id, JSON.stringify(given.about)],
          );
        if (given.directive !== null)
          await each("INSERT INTO fulfillment_support_return_remedy_sources VALUES ($1,$2,$3,now())", [
            "rmd_" + id,
            "sup_" + id,
            given.directive ?? "return-to-seller",
          ]);
      };
      /** What the support facts queue, each due after the one before it. */
      let queued = 0;
      const asks = async (
        id: string,
        operation: "issue" | "void" = "issue",
        flow: string | null = "product-damaged",
        by: unknown = settledBy,
      ) => {
        const issue = operation === "issue";
        await each(
          `INSERT INTO fulfillment_support_return_label_work (support_request_id,operation,flow_type,resolved_at,context_json,due_at)
            VALUES ($1,$2,$3,$4,$5::jsonb,now()-interval '1 day'+$6*interval '1 minute')`,
          [
            "sup_" + id,
            operation,
            issue ? flow : null,
            issue ? "2026-05-20T12:34:56.789Z" : null,
            JSON.stringify(by),
            ++queued,
          ],
        );
      };
      const turn = () =>
        each("UPDATE fulfillment_support_return_label_work SET due_at=now()-interval '1 day' WHERE due_at IS NOT NULL");
      /** Leaves nothing to do, so that no phase meets another's work. */
      const settled = () =>
        each("UPDATE fulfillment_support_return_label_work SET due_at=NULL WHERE due_at IS NOT NULL");

      const command = async (
        id: string,
        given: Readonly<{ type: string; [field: string]: unknown }>,
        on: readonly Side[] = sides,
      ) => {
        for (const { services } of on)
          await services.returnShipments.commandHandler({
            streamId: "fulfillment.return-shipment-rsh_" + id,
            context,
            command: {
              metadata: {
                correlationRemedyId: "rmd_" + id,
                causationId: "seed",
                idempotencyKey: ["seed", id, given.type].join(":"),
                policyVersion: "return-policy-v1",
              },
              ...given,
            } as never,
          });
      };
      const labelled = (mode: string) => (id: string) => ({
        type: "MarkReturnShipmentLabelReady",
        carrierName: "USPS",
        trackingIdentifier: "9400" + id,
        labelProviderReference: "pl_" + id,
        labelDocumentUrl: "https://labels.example.test/1.pdf",
        postageProviderName: "easypost",
        postageProviderMode: mode,
        postageProviderShipmentId: "eps_" + id,
        postageProviderLabelId: "pl_" + id,
        postageAmountCents: 499,
        postageCurrency: "USD",
        readyAt: at,
      });
      const steps = {
        ready: labelled("test"),
        /** With a label another postage account bought. */
        elsewhere: labelled("production"),
        failed: () => ({
          type: "RecordReturnShipmentLabelPurchaseFailed",
          failureReason: "unsupported-parcel",
          failureDetail: null,
          failedAt: at,
        }),
        cancelled: () => ({ type: "CancelReturnShipment", reason: null, cancelledAt: at }),
        accepted: () => ({ type: "RecordReturnShipmentCarrierAccepted", occurredAt: at }),
        voided: () => ({
          type: "VoidReturnShipmentLabel",
          refundStatus: "submitted",
          refundReference: null,
          reason: null,
          voidedAt: at,
        }),
      };
      /** The case's return as an earlier try left it, and what happened to it. */
      const returns = async (id: string, then: readonly (keyof typeof steps)[] = [], order = id) => {
        await command(id, {
          type: "RequestReturnShipment",
          returnShipmentId: "rsh_" + id,
          remedyId: "rmd_" + id,
          supportRequestId: "sup_" + id,
          orderId: "ord_" + order,
          outboundShipmentId: "shp_" + id,
          affectedOrderLineIds: ["oli_" + id],
          returnDirective: "return-to-seller",
          shipFromSnapshot: address("Buyer"),
          destinationSnapshot: {
            destinationType: "seller",
            sellerAccountId: "acc_seller",
            snapshotVersion: "outbound-shipment-origin-v1",
            displayName: "Seller return",
            displayInstructions: "Use the provided label.",
            postalAddress: address("Seller"),
            region: "us",
            selectedAt: at,
          },
          packageRequirements: { weightOunces: 10, lengthInches: 9, widthInches: 6, heightInches: 2 },
          costPayer: "seller",
          costAllocationReference: null,
          shipByDeadlineAt: "2099-06-10T00:00:00.000Z",
          returnByDeadlineAt: "2099-06-20T00:00:00.000Z",
          requestedAt: at,
        });
        for (const step of then) await command(id, steps[step](id));
      };
      /** The operation an earlier try left. */
      const leaves = (id: string, status: string) =>
        each(
          `INSERT INTO fulfillment_return_shipment_label_operations (operation_key,operation_kind,return_shipment_id,remedy_id,provider_name,provider_mode,idempotency_key,status,created_at,updated_at)
            VALUES ($1,'purchase-label',$2,$3,'easypost','test',$1,$4,now(),now())`,
          [purchaseKey(id), "rsh_" + id, "rmd_" + id, status],
        );

      async function parity() {
        const kept = await facts(native);
        expect(kept).toEqual(await facts(inc));
        for (const fact of kept)
          expect(fact).toMatchObject({ minted: true, one_time: true, recent: true, timed: true, selected: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await operations(native)).toEqual(await operations(inc));
        expect(await work(native)).toEqual(await work(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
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
      /** The native work that is not settled, with its tries and the minutes until the next. */
      const open = async () =>
        (
          await all(
            native,
            `SELECT replace(support_request_id,'sup_','')||':'||operation||':'||attempts||':'||round(extract(epoch FROM due_at-now())/60) AS open
              FROM fulfillment_support_return_label_work WHERE due_at IS NOT NULL ORDER BY 1`,
          )
        )
          .map((row) => row.open)
          .join(" ");
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      const next = async (when: string, controls: readonly PgQueryable[] = [control, otherControl]) => {
        for (const c of controls) await c.query("UPDATE platform_scheduled_runners SET next_run_at=" + when);
      };
      const comeDue = () => next("now()");
      const abouts = (asked: readonly { about: string }[]) => asked.map(({ about }) => about).join(", ");

      await withProbe(config, passwords, easypost, async (probe) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(easypost.asked()).toEqual([]);
        // The native job and the incumbent's over the same work, each asking EasyPost the same, except that the
        // incumbent looks at once for a label it got no answer about.
        const both = async (tag: string) => {
          await comeDue();
          const ran = await probe("support");
          const asked = easypost.asked();
          const counted = await incumbent("support", theirs);
          const theirAsked = easypost.asked();
          expect(
            theirAsked.filter(({ about }) => !/^GET (?!eps_)/u.test(about)),
            tag,
          ).toEqual(asked);
          note(tag, ran, counted, abouts(asked), await news());
          await parity();
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + jobs.support, "another-worker", () => probe("support")));
        await both("a-empty");
        await next("now()+interval '1 hour'");
        note("a-not-due", await probe("support"));
        await incumbent("support", theirs);
        await parity();
        console.info("a: schedule");

        // Labels bought: by whoever pays, in the parcel the order left in or an envelope's size, for the shipment the
        // case's lines left in.
        await cases("parcel");
        await asks("parcel");
        await cases("letter", { packages: [letter] });
        await asks("letter", "issue", "return-request");
        await cases("priority", { packages: [letter, { ...parcel, serviceLevel: "priority-parcel" }] });
        await asks("priority");
        await cases("second");
        await ships("first-of-two", "second", "other", "2026-04-01T00:00:00.000Z");
        await asks("second");
        easypost.says({ ...sells("parcel"), ...sells("letter"), ...sells("priority"), ...sells("second") });
        await both("b-bought");
        await both("b-none");
        console.info("b: labels");

        // Cases a label cannot be asked for yet are tried again, later each time.
        await cases("sourceless", { sourced: false });
        await asks("sourceless");
        await cases("unsent", { about: ["oli_unsent", "oli_elsewhere"] });
        await asks("unsent");
        await cases("planless", { packages: [] });
        await asks("planless");
        await cases("flowless");
        await asks("flowless", "issue", null);
        await cases("placeless", { destination: {} });
        await asks("placeless");
        await both("c-unready");
        note("c-open", await open());
        await sources("sourceless");
        await turn();
        easypost.says(sells("sourceless"));
        await both("c-later");
        note("c-open", await open());
        await settled();
        console.info("c: not yet");

        // Returns a case may not have are refused for good, and nothing is asked.
        await cases("unlinked", { directive: null });
        await asks("unlinked");
        await cases("kept", { directive: "refund-without-return" });
        await asks("kept");
        await cases("lineless", { about: [] });
        await asks("lineless");
        await cases("weightless", { packages: [{ ...parcel, weightOunces: 0 }] });
        await asks("weightless");
        await cases("ended");
        await returns("ended", ["cancelled"]);
        await asks("ended");
        await cases("other");
        await returns("other", [], "another");
        await asks("other");
        await both("d-refused");
        console.info("d: refusals");

        // Labels the carrier does not sell.
        for (const id of ["unrated", "unserved", "refused", "crossed-mode"]) {
          await cases(id);
          await asks(id);
        }
        easypost.says({
          "new unrated": rated("unrated", rates.slice(0, 1)),
          ...unbought("unrated"),
          "new unserved": rated("unserved", rates.slice(0, 2)),
          ...unbought("unserved"),
          "new refused": { status: 422, body: refusal },
          ...unbought("refused"),
          "new crossed-mode": { body: Object.assign({}, rated("crossed-mode").body, { mode: "production" }) },
        });
        await both("e-unsold");
        const saying = await all(
          native,
          `SELECT DISTINCT payload->>'failureReason' AS reason,payload->>'failureDetail' AS detail,error_message AS message
            FROM event_store_events e JOIN fulfillment_return_shipment_label_operations o ON e.stream_id='fulfillment.return-shipment-'||o.return_shipment_id
            WHERE event_type LIKE '%.label-purchase-failed.%' ORDER BY 1,2`,
        );
        const unserved = "USPS does not offer this service for the return's package.";
        const unsold = (status: number) => `EasyPost refused the return label (status ${status}).`;
        const otherMode = "The shipment is not in this postage account's mode.";
        expect(saying).toEqual([
          { reason: "label-purchase-rejected", detail: otherMode, message: otherMode },
          { reason: "provider-error", detail: unsold(422), message: unsold(422) },
          { reason: "unsupported-parcel", detail: unserved, message: unserved },
        ]);
        console.info("e: no label sold");

        // What an earlier try left: nothing is asked again.
        const left = { labelled: ["ready"], succeeded: [], failed: [], told: ["failed"], pending: [] } as const;
        for (const [id, then] of Object.entries(left)) {
          await cases(id);
          await returns(id, then);
          await asks(id);
          if (id !== "labelled") await leaves(id, id === "told" ? "failed" : id);
        }
        await both("f-standing");
        note("f-open", await open());
        await settled();
        console.info("f: earlier tries");

        // Cancelled cases, by what became of their label.
        await returns("taken", ["ready"]);
        await returns("before", ["ready"]);
        await returns("rejected", ["ready"]);
        await returns("down", ["ready"]);
        await returns("bare");
        await returns("voided", ["ready", "voided"]);
        await returns("custody", ["ready", "accepted"]);
        for (const id of ["taken", "before", "rejected", "down", "unknown", "bare", "voided", "custody"])
          await asks(id, "void");
        easypost.says({
          ...refunds("taken"),
          "GET eps_before": refund("before", "refunded"),
          "GET eps_rejected": refund("rejected", null),
          "POST eps_rejected/refund": refund("rejected", "rejected"),
          "GET eps_down": { status: 500, body: refusal },
          ...refunds("custody"),
        });
        await both("g-cancelled");
        note("g-open", await open());
        await turn();
        easypost.says({ ...refunds("down"), "GET eps_custody": refund("custody", "submitted") });
        await both("g-again");
        await settled();
        // Only the account that bought a label can be asked for its money, so another one asks nothing and tries again.
        await returns("elsewhere", ["elsewhere"]);
        await asks("elsewhere", "void");
        await both("g-elsewhere");
        note("g-open", await open());
        await settled();
        console.info("g: voids");

        // A void waits until its case's label is settled.
        await cases("crossed");
        await asks("crossed", "void");
        await asks("crossed");
        await cases("held");
        await asks("held", "void");
        await asks("held");
        await each(
          "UPDATE fulfillment_support_return_label_work SET due_at=now()+interval '5 minutes' WHERE support_request_id='sup_held' AND operation='issue'",
        );
        easypost.says({ ...sells("crossed"), ...refunds("crossed") });
        await both("h-crossed");
        note("h-open", (await open()).replace(/held:void:0:-\d+/u, "held:void:0:due"));
        await settled();
        console.info("h: cancelled before the label");

        // Ten at a time.
        for (const id of "abcdefghijk") await asks("many-" + id, "void");
        await both("i-ten");
        await both("i-rest");
        console.info("i: many");

        // Neither job gets far without the work.
        const table = "fulfillment_support_return_label_work";
        await each(`ALTER TABLE ${table} RENAME TO gone`);
        await comeDue();
        note("j-no-work", await probe("support"), await incumbent("support", theirs), easypost.asked().length);
        await each(`ALTER TABLE gone RENAME TO ${table}`);
        await both("j-back");
        console.info("j: refused reads");

        // Both workers know the job during a handover, and one runs each interval.
        const wait = () => next("now()+interval '1 hour'");
        await cases("over");
        await asks("over");
        easypost.says({ ...sells("over"), ...sells("back") });
        await comeDue();
        note("k-native", await probe("support"));
        await incumbent("support", theirs);
        easypost.asked();
        await parity();
        await cases("back");
        await asks("back");
        await wait();
        note(
          "k-incumbent-waits",
          await incumbent("support", ours),
          easypost.asked().length,
          (await open().then(Boolean)) ? "open" : "settled",
        );
        await comeDue();
        note("k-incumbent", await incumbent("support", ours), abouts(easypost.asked()));
        await wait();
        note("k-native-waits", await probe("support"));
        await comeDue();
        await incumbent("support", theirs);
        easypost.asked();
        await wait();
        await parity();
        console.info("k: handover and handback");

        // Where they differ, only the native job is asked. It leaves a purchase nobody has the answer of to the
        // purchase reconciliation, where the incumbent looks for the label at once.
        const alone = async (tag: string, job: Job = "support") => {
          await comeDue();
          note(tag, await probe(job), abouts(easypost.asked()), await news(), await open());
        };
        // Both try work again whose context they cannot read.
        for (const id of ["lost", "gone", "unread"]) {
          await cases(id);
          await asks(id, "issue", "product-damaged", id === "unread" ? { tenantId: "tnt_support" } : settledBy);
        }
        easypost.says({
          "new lost": rated("lost"),
          "POST eps_lost/buy": { hangsUp: true },
          "GET lost": bought("lost"),
          "new gone": rated("gone"),
          "POST eps_gone/buy": { status: 402, body: refusal },
          ...unbought("gone"),
        });
        await alone("l-unknown");
        await comeDue();
        note("l-incumbent", await incumbent("support", theirs), abouts(easypost.asked()));
        await each(
          "UPDATE fulfillment_support_return_label_work SET due_at=NULL WHERE support_request_id='sup_unread'",
        );
        await turn();
        await alone("l-claimed");
        await native.query(
          "UPDATE fulfillment_return_shipment_label_operations SET created_at=now()-interval '31 minutes',updated_at=now()-interval '31 minutes' WHERE status='pending' AND return_shipment_id IN ('rsh_lost','rsh_gone')",
        );
        await alone("l-found", "reconciliation");
        await turn();
        await alone("l-settled");
        // A carrier that takes its time holds up what comes after it until the next pass.
        for (const id of ["slow", "after"]) {
          await cases(id);
          await asks(id);
        }
        const slowly = () => new Promise<void>((resolve) => setTimeout(resolve, 3_500));
        easypost.says({ ...sells("slow"), "new slow": { ...rated("slow"), first: slowly }, ...sells("after") });
        await comeDue();
        note("l-slow", await probe("support"), abouts(easypost.asked()));
        await alone("l-after");
        console.info("l: answers nobody has");

        // The native job says once that a label was bought for a return cancelled meanwhile, and leaves it to the purchase
        // reconciliation, which gives it back.
        await cases("left");
        await asks("left");
        const cancels = () => command("left", steps.cancelled(), [ours]);
        easypost.says({ ...sells("left"), "POST eps_left/buy": { ...bought("left"), first: cancels } });
        await alone("m-left");
        const standing = async () =>
          (
            await all(
              native,
              "SELECT operation_kind||':'||status AS standing FROM fulfillment_return_shipment_label_operations WHERE return_shipment_id='rsh_left' ORDER BY 1",
            )
          )
            .map((row) => row.standing)
            .join(" ");
        note("m-left-operations", await standing());
        await native.query(
          "UPDATE fulfillment_return_shipment_label_operations SET updated_at=now()-interval '6 minutes' WHERE return_shipment_id='rsh_left'",
        );
        easypost.says({ "GET left": bought("left"), ...refunds("left") });
        await alone("m-given-back", "reconciliation");
        note("m-left-operations", await standing());
        console.info("m: cancelled while the label is bought");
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

// What the native job claimed, was done with and bought or voided, and why it could not settle each other one; what
// the incumbent could not; what each asked EasyPost; and the facts the native one recorded.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | - |  | ",
  "a-not-due=not due",
  "b-bought=ran 4 4 4 | - | new parcel, POST eps_parcel/buy, new letter, POST eps_letter/buy, new priority, POST eps_priority/buy, new second, POST eps_second/buy | parcel+requested parcel+label-ready letter+requested letter+label-ready priority+requested priority+label-ready second+requested second+label-ready",
  "b-none=ran 0 0 0 | - |  | ",
  "c-unready=ran 5 0 0 sourceless:issue:source-missing unsent:issue:source-missing planless:issue:package-missing flowless:issue:flow-unsupported placeless:issue:address-unreadable | sourceless:issue:error unsent:issue:error planless:issue:error flowless:issue:error placeless:issue:error |  | ",
  "c-open=flowless:issue:1:1 placeless:issue:1:1 planless:issue:1:1 sourceless:issue:1:1 unsent:issue:1:1",
  "c-later=ran 5 1 1 flowless:issue:flow-unsupported placeless:issue:address-unreadable planless:issue:package-missing unsent:issue:source-missing | flowless:issue:error placeless:issue:error planless:issue:error unsent:issue:error | new sourceless, POST eps_sourceless/buy | sourceless+requested sourceless+label-ready",
  "c-open=flowless:issue:2:2 placeless:issue:2:2 planless:issue:2:2 unsent:issue:2:2",
  "d-refused=ran 6 0 0 unlinked:issue:invalid-return-linkage kept:issue:invalid-return-linkage lineless:issue:invalid-return-linkage weightless:issue:duplicate-authorization ended:issue:policy-cancelled other:issue:invalid-return-linkage | unlinked:issue:refused kept:issue:refused lineless:issue:refused weightless:issue:refused ended:issue:refused other:issue:refused |  | ",
  "e-unsold=ran 4 0 0 unrated:issue:carrier-no-rate unserved:issue:carrier-no-rate refused:issue:carrier-refused-422 crossed-mode:issue:carrier-other-mode | unrated:issue:refused unserved:issue:refused refused:issue:refused crossed-mode:issue:refused | new unrated, new unserved, new refused, new crossed-mode | unrated+requested unrated+label-purchase-failed unserved+requested unserved+label-purchase-failed refused+requested refused+label-purchase-failed crossed-mode+requested crossed-mode+label-purchase-failed",
  "f-standing=ran 5 3 0 failed:issue:not-purchased told:issue:not-purchased | failed:issue:refused told:issue:refused |  | failed+label-purchase-failed",
  "f-open=pending:issue:1:5",
  "g-cancelled=ran 8 5 2 rejected:void:refund-refused down:void:carrier-refused-500 custody:void:record-refused | rejected:void:refused down:void:error custody:void:error | GET eps_taken, POST eps_taken/refund, GET eps_before, GET eps_rejected, POST eps_rejected/refund, GET eps_down, GET eps_custody, POST eps_custody/refund | taken+label-voided before+label-voided",
  "g-open=custody:void:1:1 down:void:1:1",
  "g-again=ran 2 1 1 custody:void:record-refused | custody:void:error | GET eps_custody, GET eps_down, POST eps_down/refund | down+label-voided",
  "g-elsewhere=ran 1 0 0 elsewhere:void:postage-account-changed | elsewhere:void:error |  | ",
  "g-open=elsewhere:void:1:1",
  "h-crossed=ran 2 2 2 | - | new crossed, POST eps_crossed/buy, GET eps_crossed, POST eps_crossed/refund | crossed+requested crossed+label-ready crossed+label-voided",
  "h-open=held:issue:0:5 held:void:0:due",
  "i-ten=ran 10 10 0 | - |  | ",
  "i-rest=ran 1 1 0 | - |  | ",
  "j-no-work=database refused | failed | 0",
  "j-back=ran 0 0 0 | - |  | ",
  "k-native=ran 1 1 1",
  "k-incumbent-waits=- | 0 | open",
  "k-incumbent=- | new back, POST eps_back/buy",
  "k-native-waits=not due",
  "l-unknown=ran 3 0 0 lost:issue:carrier-unreachable gone:issue:carrier-refused-402 unread:issue:context-unreadable | new lost, POST eps_lost/buy, new gone, POST eps_gone/buy | over+requested over+label-ready back+requested back+label-ready lost+requested gone+requested | gone:issue:1:1 lost:issue:1:1 unread:issue:1:1",
  "l-incumbent=unread:issue:error | new lost, POST eps_lost/buy, GET lost, new gone, POST eps_gone/buy, GET gone, GET ?page_size=100",
  "l-claimed=ran 2 2 0 |  |  | gone:issue:2:5 lost:issue:2:5",
  "l-found=ran 2 1 1 gone:not-purchased | GET gone, GET ?page_size=100, GET lost | lost+label-ready | gone:issue:2:5 lost:issue:2:5",
  "l-settled=ran 2 1 0 gone:issue:not-purchased |  | gone+label-purchase-failed | ",
  "l-slow=ran 1 1 1 | new slow, POST eps_slow/buy",
  "l-after=ran 1 1 1 | new after, POST eps_after/buy | slow+requested slow+label-ready after+requested after+label-ready | ",
  "m-left=ran 1 0 0 left:issue:label-left-over | new left, POST eps_left/buy | left+requested | ",
  "m-left-operations=purchase-label:provider-succeeded",
  "m-given-back=ran 1 1 1 | GET left, GET eps_left, POST eps_left/refund |  | ",
  "m-left-operations=orphan-label-void:provider-succeeded purchase-label:succeeded",
];
