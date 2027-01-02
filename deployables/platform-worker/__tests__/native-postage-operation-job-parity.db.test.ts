import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createEasyPostPostageLabelProvider } from "@chase-sets/easypost-postage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as fulfillmentModule } from "@chase-sets/fulfillment";
import {
  createFulfillmentPostageOperationReconciliationRunners,
  type FulfillmentServices,
} from "@chase-sets/fulfillment/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";

const name = "fulfillment_postage_operation_runner_parity";
const job = "fulfillment.postage-operation-reconciliation";
const intervalMs = 5 * 60 * 1000;
const key = "EZTK_postage_operation_fixture";
/** Whose labels the account buys: real ones cost money, test ones do not. */
type Mode = "test" | "production";
const roles = ["postage_operation_target_writer", "postage_operation_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = [
  "postage_operation_native",
  "postage_operation_control",
  "postage_operation_incumbent",
  "incumbent_control",
] as const;
/** Whoever worked on the shipments before either job ran. */
const tenant = "tnt_seller";
const context = {
  tenantId: tenant,
  audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
} as unknown as EventStoreContext;

function configuration() {
  const url = process.env.POSTAGE_OPERATION_RUNNER_URL,
    marker = process.env.POSTAGE_OPERATION_RUNNER_MARKER,
    binary = process.env.POSTAGE_OPERATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.POSTAGE_OPERATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_postage_operation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_postage_operation_runner_parity$/u.test(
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
    throw new Error("invalid postage operation runner fixture");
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
          [name, "postage-operation-runner-parity:" + marker, roles, major],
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
  const [native, control, inc, otherControl] = schemas.map(pool) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // The context's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(fulfillmentModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // What the README says the job needs, and no more.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON fulfillment_postage_label_operations TO postage_operation_target_writer;
        GRANT SELECT,UPDATE ON fulfillment_shipment_tenant_resolutions TO postage_operation_target_writer;
        GRANT SELECT ON fulfillment_payment_dispute_holds TO postage_operation_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO postage_operation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO postage_operation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO postage_operation_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO postage_operation_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO postage_operation_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** What the stand-in answers to one request. `first` happens before it does. */
type Reply = Readonly<{ status?: number; body?: unknown; hangsUp?: true; first?: () => Promise<void> }>;
/** Replies by request: "new plain" for a shipment under that reference, or "eps_plain/buy". */
type Script = Readonly<Record<string, Reply>>;
type Asked = Readonly<{ about: string; method: string | undefined; body: unknown }>;

/** Stands in for EasyPost on this machine: it keeps what it was asked and answers from its script. */
async function startEasyPost() {
  const asked: Asked[] = [];
  const headers = new Set<string>();
  let script: Script = {};
  const server = createServer((request, response) => {
    void (async () => {
      let sent = "";
      for await (const chunk of request.setEncoding("utf8")) sent += String(chunk);
      const body = sent ? (JSON.parse(sent) as { shipment?: { reference?: string } }) : null;
      const path = (request.url ?? "").replace(/^\/v2\/shipments\/?/u, "");
      const about = path || "new " + (body?.shipment?.reference ?? "").replace("key_", "");
      asked.push({ about, method: request.method, body });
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
const rate = (id: string, service = "GroundAdvantage", amount = "4.63") => ({
  id: "rate_" + id,
  carrier: "USPS",
  service,
  rate: amount,
  currency: "USD",
});
const rated = (id: string, ...rates: object[]): Reply => ({
  body: {
    id: "eps_" + id,
    mode: "test",
    rates: [{ ...rate(id), id: "rate_other", carrier: "UPS" }, rate(id, "Priority", "9.10"), ...rates],
  },
});
const bought = (id: string, more: Readonly<Record<string, unknown>> = {}): Reply => ({
  body: {
    id: "eps_" + id,
    mode: "test",
    tracking_code: "track_" + id,
    postage_label: { id: "pl_" + id, label_pdf_url: `https://labels.example.test/${id}.pdf` },
    selected_rate: rate(id),
    tracker: { public_url: "https://track.easypost.com/" + id },
    ...more,
  },
});
/** The same answer from an account of this mode. */
const of = (mode: Mode, reply: Reply): Reply => ({ ...reply, body: Object.assign({}, reply.body, { mode }) });
/** The carrier offers the service and sells the label. */
const sells = (id: string, more?: Readonly<Record<string, unknown>>): Script => ({
  ["new " + id]: rated(id, rate(id)),
  [`eps_${id}/buy`]: bought(id, more),
});
const refund = (id: string, status: string): Script => ({
  [`eps_${id}/refund`]: { body: { id: "eps_" + id, refund_status: status } },
});

/** How the refund of a label stands when the carrier is asked about its shipment. */
const stands = (id: string, status: string | null): Script => ({
  ["eps_" + id]: { body: { id: "eps_" + id, refund_status: status } },
});

/** One runtime's own copy of everything. */
type Side = Readonly<{
  db: PgTransactionalPool;
  control: PgTransactionalPool;
  services: (mode: Mode) => FulfillmentServices;
}>;

function side(db: PgTransactionalPool, control: PgTransactionalPool, easypost: EasyPost): Side {
  const services = (mode: Mode) =>
    fulfillmentModule.createServices(createProjectionAwarePool(db), {
      postageLabelProvider: createEasyPostPostageLabelProvider({ apiKey: key, apiBaseUrl: easypost.base, mode }),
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

/**
 * One pass of the worker's own scheduled runner: how many operations it read, could not settle, set aside and closed,
 * or that it failed.
 */
async function incumbent(mode: Mode, { control, services }: Side) {
  let said = "not due";
  type Counted = Record<"checked" | "failed" | "quarantined" | "closed", number>;
  const runners = createFulfillmentPostageOperationReconciliationRunners({
    services: { fulfillment: services(mode) },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_: string, { checked, failed, quarantined, closed }: Counted) =>
        void (said = [checked, failed, quarantined, closed].join(" ")),
      warn: () => {},
      error: () => {},
    },
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  try {
    await leased(control, "job:" + job, "postage-operation-incumbent", () => runners[0]!.runOnce({} as never));
    return said;
  } catch (error) {
    console.info("incumbent failed: " + (error instanceof Error ? error.name : "unknown"));
    return "failed";
  }
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
/** What the incumbent says of a label that came without its insurance. */
const UNINSURED = "A label was sold without the insurance asked for.";
type Uninsured = Readonly<Record<"shipmentId" | "operationId" | "providerShipmentId", string>>;
/** Who both jobs act as. */
const BY = "performed_by_user_id='usr_fulfillment_system'";
const TIMES = "ARRAY['attachedAt','voidedAt','resolvedAt','failedAt']";
/** The incumbent names what a request lacks, or calls it unanswered; the native job has one message for all. */
const OWN_WORDS = "CASE WHEN stream_id='fulfillment.shipment-shp_senderless' THEN 'errorMessage' ELSE '' END";
// Every column of the facts the job recorded but their ids, positions and times, which must be the store's own and
// recent. The time a fact names is the one kept with its operation's answer. That a label came without its insurance
// is recorded when its purchase ends or just after.
const facts = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(e)-ARRAY['event_id','global_position','occurred_at','recorded_at','payload'] AS kept,
        payload-${TIMES}-${OWN_WORDS} AS payload,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        occurred_at=recorded_at AS one_time,recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent,
        EXISTS (SELECT FROM fulfillment_postage_label_operations o
          WHERE COALESCE(o.provider_result_json->>'purchasedAt',o.provider_result_json->>'voidedAt')=
            COALESCE(payload->>'attachedAt',payload->>'voidedAt',payload->>'resolvedAt')
            OR o.completed_at=(payload->>'failedAt')::timestamptz
            OR o.closed_reason='label-uninsured' AND 'fulfillment.shipment-'||o.subject_id=e.stream_id
              AND (payload->>'failedAt')::timestamptz-o.completed_at BETWEEN interval '0' AND interval '5 seconds') AS timed
        FROM event_store_events e WHERE ${BY} ORDER BY stream_id,stream_version`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,e.performed_by_user_id AS by,s.updated_at=e.recorded_at OR NOT (e.${BY}) AS moved_with_fact
        FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// Every column of the operations but their times and claims, of which only whether they are there and new can agree,
// and the id of a void that a job reserved itself. A purchase whose label goes back ends some time after its answer.
const operations = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(o)-ARRAY['created_at','updated_at','completed_at','claim_token','claim_expires_at','provider_result_json']
          -CASE WHEN operation_kind='orphan-label-void' THEN 'operation_id' ELSE '' END AS kept,
        operation_id ~ '^pop_' AS named,created_at>now()-interval '10 minutes' AS fresh,provider_result_json-ARRAY['purchasedAt','voidedAt'] AS answer,claim_token IS NULL AS free,claim_expires_at IS NULL AS unclaimed,
        claim_expires_at>now() AS held,updated_at>now()-interval '2 minutes' AS moved,completed_at IS NULL AS open,
        CASE WHEN closed_reason IS DISTINCT FROM 'label-voided' THEN
          completed_at=COALESCE(provider_result_json->>'purchasedAt',provider_result_json->>'voidedAt')::timestamptz END AS completed_with_answer,
        COALESCE(provider_result_json->>'purchasedAt',provider_result_json->>'voidedAt') ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' AS timed
        FROM fulfillment_postage_label_operations o ORDER BY operation_key`,
  );
// Operations moved at a time that is not one of the worker's, which has no microseconds.
const mistimed = (db: PgQueryable) =>
  all(
    db,
    `SELECT operation_id FROM fulfillment_postage_label_operations
        WHERE updated_at>now()-interval '2 minutes' AND updated_at<>date_trunc('milliseconds',updated_at)`,
  );
const tenants = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(r)-'resolved_at' AS kept,resolved_at>now()-interval '10 minutes' AS moved
        FROM fulfillment_shipment_tenant_resolutions r ORDER BY shipment_id`,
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
  work: (probe: (mode: Mode, interval?: number) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "postage-operation-runner-"));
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
      const probe = async (mode: Mode, interval = intervalMs) => {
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
          if (result.length > 4096) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            job: "operations",
            target,
            control,
            marker: config.marker,
            interval,
            key,
            mode,
            base: easypost.base,
          }),
        );
        if (!(await done)) throw new Error("postage operation runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || !/^[a-z0-9 .:_-]+$/u.test(receipt))
          throw new Error("invalid runner receipt");
        return receipt.replaceAll("pop_", "");
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("test")).toBe("pass refused");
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
  "finishes shipments' postage operations natively with the incumbent's facts, operations, requests to EasyPost and handback",
  async () => {
    if (!config) throw new Error("missing postage operation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const easypost = await startEasyPost();
    const warned = vi.spyOn(console, "warn");
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const ours = side(native, control, easypost);
      const theirs = side(inc, otherControl, easypost);
      const sides = [ours, theirs] as const;

      const at = (minute: number) => `2026-06-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
      const commands = async ({ services }: Side, id: string, ...given: readonly object[]) => {
        const { shipments } = services("test");
        for (const command of given)
          await shipments.commandHandler({
            streamId: "fulfillment.shipment-shp_" + id,
            context,
            command: command as never,
          });
      };
      const attach = (id: string) => ({
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "pl_" + id,
        trackingIdentifier: "track_" + id,
        postageProviderLabelId: "pl_" + id,
        postageProviderShipmentId: "eps_" + id,
        postageAmountCents: 463,
        postageCurrency: "USD",
        attachedAt: at(5),
      });
      const cancel = (id: string) => [
        {
          type: "CancelShipment",
          cancelledAt: at(6),
          cancellationSignal: { orderId: "ord_" + id, origin: "order-cancelled", reason: "buyer-cancelled" },
        },
        { type: "CancelShipment", cancelledAt: at(7) },
      ];
      const seller = { name: "Seller", line1: "1 Main", city: "Austin", state: "TX", postalCode: "78701" };
      const buyer = { name: "Buyer", line1: "2 Main", city: "Chicago", state: "IL", postalCode: "60601" };
      /** A packed shipment, taken further by `then`. Its tenant binding is resolved unless it says otherwise. */
      const shipment = async (id: string, then: readonly object[] = [], bound: string | null = "acc_seller") => {
        for (const on of sides) {
          await commands(
            on,
            id,
            {
              type: "CreateShipment",
              shipmentId: "shp_" + id,
              orderId: "ord_" + id,
              buyerAccountId: "acc_buyer",
              sellerAccountId: "acc_seller",
              shippingOption: "standard",
              shippingDestinationSnapshot: { ...buyer, country: "US" },
              shippingOriginSnapshot: { ...seller, country: "US" },
              lines: [
                {
                  lineId: "spl_" + id,
                  orderLineId: "oli_" + id,
                  catalogItemId: "cat_1",
                  productId: "cat_1::",
                  itemTitle: "Card",
                  itemSubtitle: null,
                  productSummary: null,
                  quantity: 1,
                },
              ],
              createdAt: at(1),
            },
            { type: "StartShipmentPacking", startedAt: at(2) },
            { type: "ConfirmShipmentPackingLine", lineId: "spl_" + id, confirmedAt: at(3) },
            { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: at(4) },
            ...then,
          );
          if (bound) await bind(on, id, bound);
        }
      };
      const bind = ({ db }: Side, id: string, account: string) =>
        db.query(
          `INSERT INTO fulfillment_shipment_tenant_resolutions (shipment_id,tenant_id,seller_account_id,status,reason_code,resolved_at)
            VALUES ($1,$2,$3,'resolved','authoritative-history',now()-interval '1 day')`,
          ["shp_" + id, tenant, account],
        );

      type Row = Readonly<{
        /** How long ago it was last touched, and until when it is claimed. */
        minutes?: number;
        claimed?: number;
        request?: Readonly<Record<string, unknown>>;
        [column: string]: unknown;
      }>;
      let minute = 600;
      /** An operation as the request that never finished it left it. Each was touched after the one before. */
      const operation = async (id: string, { minutes = (minute -= 1), claimed, request, ...row }: Row) => {
        const values = {
          operation_key: "pop_" + id,
          operation_id: "pop_" + id,
          subject_kind: "shipment",
          subject_id: "shp_" + id,
          tenant_id: tenant,
          seller_account_id: "acc_seller",
          key_digest: "digest_" + id,
          request_hash: "hash_" + id,
          target_key: "target_" + id,
          provider_name: "easypost",
          provider_mode: "test",
          idempotency_key: "key_" + id,
          provider_idempotency_key: "key_" + id,
          status: "reserved",
          request_json: JSON.stringify(request),
          ...row,
        };
        const names = Object.keys(values);
        for (const { db } of sides)
          await db.query(
            `INSERT INTO fulfillment_postage_label_operations (${names.join(",")},created_at,updated_at,claim_token,claim_expires_at)
              VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")},now()-interval '2 days',now()-$${names.length + 1}*interval '1 minute',
                CASE WHEN $${names.length + 2}::int IS NOT NULL THEN 'another-claim' END,now()+$${names.length + 2}::int*interval '1 minute')`,
            [...Object.values(values), minutes, claimed ?? null],
          );
      };
      const party = ({ line1, ...of }: typeof seller) => ({
        ...of,
        street1: line1,
        street2: null,
        company: null,
        country: "US",
        phone: null,
        email: null,
      });
      const request = {
        subjectKind: "shipment",
        // A name the shipment page used, which both runtimes translate into EasyPost's.
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        deliveryConfirmation: null,
        insuranceAmount: null,
        labelSize: null,
        sender: party(seller),
        recipient: party(buyer),
        package: { lengthInches: 7, widthInches: 5, heightInches: 1.5, weightOunces: 4 },
        addressOverride: null,
        postagePolicySnapshot: null,
      };
      const purchase = (id: string, { request: more, ...row }: Row = {}) =>
        operation(id, { operation_kind: "purchase-usps-label", request: { ...request, ...more }, ...row });
      const voids = (id: string, { request: more, ...row }: Row = {}) =>
        operation(id, {
          operation_kind: "void-label",
          request: {
            providerShipmentId: "eps_" + id,
            providerLabelId: "pl_" + id,
            trackingIdentifier: "track_" + id,
            ...more,
          },
          ...row,
        });
      /** A label the carrier sold, and a void it took, whose answer is stored and not yet recorded. */
      const label = (id: string) => ({
        providerName: "easypost",
        providerMode: "test",
        providerShipmentId: "eps_" + id,
        providerLabelId: "pl_" + id,
        providerRateId: "rate_" + id,
        carrierName: "USPS",
        serviceLevel: "GroundAdvantage",
        labelReference: "pl_" + id,
        labelDocumentUrl: `https://labels.example.test/${id}.pdf`,
        trackingIdentifier: "track_" + id,
        publicTrackingUrl: null,
        postageAmountCents: 463,
        postageCurrency: "USD",
        purchasedAt: at(5),
      });
      const taken = (id: string, refundStatus: string) => ({
        providerName: "easypost",
        providerMode: "test",
        refundReference: "eps_" + id,
        refundStatus,
        voidedAt: at(8),
      });
      const answered = (answer: object | null): Row => ({
        status: "provider-succeeded",
        provider_invoked: true,
        provider_result_json: answer && JSON.stringify(answer),
      });
      const age = async (...ids: string[]) => {
        for (const id of ids) {
          minute -= 1;
          for (const { db } of sides)
            await db.query(
              `UPDATE fulfillment_postage_label_operations SET updated_at=now()-$2*interval '1 minute',
                  claim_expires_at=CASE WHEN claim_token IS NOT NULL THEN now()-interval '1 minute' END WHERE operation_id=$1`,
              ["pop_" + id, minute],
            );
        }
      };

      async function parity() {
        const kept = await facts(native);
        expect(kept).toEqual(await facts(inc));
        for (const fact of kept)
          expect(fact).toMatchObject({ minted: true, one_time: true, recent: true, timed: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await operations(native)).toEqual(await operations(inc));
        expect(await mistimed(native)).toEqual([]);
        expect(await tenants(native)).toEqual(await tenants(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      /** What the native job moved since the last look: each operation's status, its facts, and bindings set aside. */
      const standing = new Map<string, string>();
      const news = async () => {
        const moved: string[] = [];
        for (const { id, stands } of await all(
          native,
          `SELECT CASE WHEN operation_kind='orphan-label-void' THEN 'unused:'||substr(subject_id,5) ELSE operation_id END AS id,status||COALESCE('/'||closed_reason,'') AS stands FROM fulfillment_postage_label_operations
            UNION ALL SELECT shipment_id,status FROM fulfillment_shipment_tenant_resolutions
            UNION ALL SELECT stream_id||'@'||stream_version,event_type FROM event_store_events WHERE ${BY} ORDER BY 1`,
        )) {
          const [name, now] = [String(id), String(stands)];
          // A fact, or a void the job reserved, is news by being there.
          const made = /@|^unused:/u.test(name) && !standing.has(name);
          if (made || (standing.has(name) && standing.get(name) !== now))
            moved.push(
              name.replace(/^pop_|^fulfillment.shipment-|@.*$/gu, "") + "+" + now.replace("fulfillment.shipment.", ""),
            );
          standing.set(name, now);
        }
        return moved.join(" ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, easypost, async (probe) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(easypost.asked()).toEqual([]);
        // Whose copy the carrier's answer finds.
        let running: Side = ours;
        // The native job and the incumbent's over the same operations: the same requests, bodies and order.
        const both = async (tag: string, mode: Mode = "test", inOrder = true) => {
          // The native job looks for labels in no order, so what comes of that is compared sorted.
          const sorted = (asked: Asked[]) =>
            inOrder ? asked : [...asked].sort((a, b) => (a.about < b.about ? -1 : a.about > b.about ? 1 : 0));
          await news();
          running = ours;
          let ran = await probe(mode);
          if (!inOrder) ran = [...ran.split(" ").slice(0, 4), ...ran.split(" ").slice(4).sort()].join(" ");
          const asked = sorted(easypost.asked());
          running = theirs;
          warned.mockClear();
          const counted = await incumbent(mode, theirs);
          expect(sorted(easypost.asked()), tag).toEqual(asked);
          // The native job names each label without its insurance that the incumbent warns of, and keeps EasyPost's
          // name for it with the void.
          const uninsured = warned.mock.calls.filter(([said]) => said === UNINSURED).map(([, of]) => of as Uninsured);
          const named = uninsured.map((of) => `${of.shipmentId}.${of.operationId.replace("pop_", "")}`);
          expect((ran.match(/\S+(?=:label-uninsured)/gu) ?? []).sort(), tag).toEqual(named.sort());
          for (const { operationId, providerShipmentId, ...of } of uninsured) {
            expect(Object.keys(of)).toEqual(["shipmentId"]);
            const known = "SELECT provider_shipment_id AS id FROM fulfillment_postage_label_operations";
            expect(await all(native, known + " WHERE request_json->>'purchaseOperationId'=$1", [operationId])).toEqual([
              { id: providerShipmentId },
            ]);
          }
          note(tag, ran, counted, asked.map(({ about }) => about).join(", "), await news());
          await parity();
        };
        const again = async (tag: string, mode?: Mode, inOrder?: boolean) => {
          await comeDue();
          await both(tag, mode, inOrder);
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe("test")));
        await both("a-empty");
        await both("a-again");
        note("a-shorter", await probe("test", 60_000));
        await parity();
        console.info("a: schedule");

        // Labels nobody took to the carrier, by what it says and how each shipment stands.
        const buys = async (id: string, row?: Row, then?: readonly object[]) => {
          await shipment(id, then);
          await purchase(id, row);
        };
        await buys("plain");
        await buys("signed", {
          request: {
            deliveryConfirmation: "signature",
            insuranceAmount: "250",
            labelSize: "7x3",
            package: {
              mailpieceClass: "letter",
              lengthInches: 9.5,
              widthInches: 4.125,
              heightInches: 0.25,
              weightOunces: 1,
            },
          },
        });
        const override = { reason: " The buyer moved. ", actor: "usr_seller", timestamp: at(5) };
        const moved = { ...party(buyer), street1: " 22 Main ", company: "Shop", phone: "5550100" };
        await buys("moved", {
          request: { recipient: moved, addressOverride: { ...override, changedSide: "recipient" } },
        });
        const sentFrom = { ...party(seller), street1: "11 Main", street2: "Unit 2" };
        await buys("sent", { request: { sender: sentFrom, addressOverride: { ...override, changedSide: "sender" } } });
        await buys("swapped", {
          request: { sender: sentFrom, recipient: moved, addressOverride: { ...override, changedSide: "both" } },
        });
        await buys("cancelled", {}, cancel("cancelled"));
        await buys("labelled", {}, [attach("labelled")]);
        await buys("account", { provider_mode: "production" });
        await buys("provider", { provider_name: "another" });
        await buys("held", { claimed: 5 });
        await buys("lapsed", { claimed: -5 });
        await buys("recent", { minutes: 4 });
        await buys("closed", { status: "failed-safe" });
        easypost.says({
          ...sells("plain"),
          "new signed": rated("signed", rate("signed", "GROUNDADVANTAGE")),
          "eps_signed/buy": bought("signed", {
            insurance: "250.00",
            postage_label: { label_url: "https://labels.example.test/signed.png" },
            selected_rate: null,
            tracker: { public_url: "https://elsewhere.example.test/signed" },
          }),
          ...sells("moved"),
          ...sells("sent"),
          ...sells("swapped"),
          ...sells("lapsed"),
        });
        await both("b-not-yet");
        await again("b-bought");
        console.info("b: purchases");

        // A purchase that ends before the label is asked for is closed, and its shipment says why. One that ends after,
        // without an answer that can be read, may have bought a label and is never asked for again. A label without the
        // insurance asked for is given back, and its shipment says why. So does one whose carrier answers in another
        // mode than the account was named with, for which no label is asked.
        for (const id of ["dear", "refused", "down", "hung", "uninsured", "untracked", "unlabelled", "crossed"])
          await buys(id, id === "uninsured" ? { request: { insuranceAmount: "250" } } : {});
        await buys("senderless", { request: { sender: null } });
        await buys("fine");
        easypost.says({
          "new dear": rated("dear"),
          "new refused": { status: 422, body: refusal },
          "new crossed": of("production", rated("crossed", rate("crossed"))),
          ...sells("down"),
          "eps_down/buy": { status: 500, body: refusal },
          ...sells("hung"),
          "eps_hung/buy": { hangsUp: true },
          ...sells("uninsured", { insurance: "100.00" }),
          ...stands("uninsured", null),
          ...refund("uninsured", "submitted"),
          ...sells("untracked", { tracking_code: null }),
          ...sells("unlabelled", { postage_label: null }),
          ...sells("fine"),
        });
        await again("c-unanswered");
        await again("c-none");
        // Then its shipment takes another label.
        await purchase("insured", { subject_id: "shp_uninsured", request: { insuranceAmount: "250" } });
        easypost.says(sells("insured", { insurance: "250.00" }));
        await again("c-insured");
        console.info("c: unknown outcomes");

        // What became of those is looked for by their keys, among the account's latest shipments too.
        const unknown = (minutes?: number): Row => ({
          status: "ambiguous",
          provider_invoked: true,
          closed_reason: "invocation-outcome-unknown",
          ...(minutes ? { minutes } : {}),
        });
        await age("down", "hung", "untracked", "unlabelled");
        await buys("latest", unknown());
        await buys("young", unknown(20));
        await buys("overdue", unknown(40));
        await buys("dropped", unknown(), cancel("dropped"));
        await buys("dropped-bought", unknown(), cancel("dropped-bought"));
        await buys("claimed", { ...unknown(), claimed: 5 });
        await buys("contested", unknown());
        await buys("silent", unknown());
        const insured: Row = { ...unknown(), request: { insuranceAmount: "250" } };
        await buys("underinsured", insured);
        await buys("unnumbered", insured);
        await buys("dropped-underinsured", insured, cancel("dropped-underinsured"));
        await buys("covered", insured);
        await buys("elsewhere", { ...unknown(), provider_mode: "production" });
        await buys("keyless", { ...unknown(), provider_idempotency_key: "" });
        const none: Reply = { status: 404, body: { error: { message: "Not found." } } };
        const latest = { ...(bought("latest").body as object), reference: "key_latest" };
        easypost.says({
          key_down: bought("down"),
          key_hung: none,
          key_untracked: bought("untracked", { tracking_code: null }),
          key_unlabelled: bought("unlabelled", { postage_label: null }),
          key_latest: none,
          key_young: none,
          key_overdue: none,
          key_dropped: none,
          "key_dropped-bought": bought("dropped-bought"),
          key_claimed: bought("claimed"),
          key_contested: {
            ...bought("contested"),
            // Another request claims it while the carrier is asked.
            first: async () => {
              await running.db.query(
                "UPDATE fulfillment_postage_label_operations SET claim_token='another-claim',claim_expires_at=now()+interval '5 minutes' WHERE operation_id='pop_contested'",
              );
            },
          },
          key_silent: { hangsUp: true },
          // Its shipment was cancelled meanwhile, so the label goes back.
          ...stands("dropped-bought", null),
          ...refund("dropped-bought", "submitted"),
          key_covered: bought("covered", { insurance: "250.00" }),
          // So does one without the insurance asked for, whatever became of its shipment.
          key_underinsured: bought("underinsured", { insurance: "100.00" }),
          ...stands("underinsured", null),
          ...refund("underinsured", "submitted"),
          "key_dropped-underinsured": bought("dropped-underinsured"),
          ...stands("dropped-underinsured", null),
          "eps_dropped-underinsured/refund": { status: 422, body: refusal },
          // The carrier does not say how this one's refund stands, so its void waits.
          key_unnumbered: bought("unnumbered", { insurance: null, tracking_code: null }),
          eps_unnumbered: { status: 500, body: refusal },
          "?page_size=100": { body: { shipments: [{ id: "eps_other", reference: null }, latest], has_more: true } },
        });
        await again("k-looked", "test", false);
        for (const { db } of sides)
          await db.query(
            "UPDATE fulfillment_postage_label_operations SET status='failed-safe' WHERE status='ambiguous'",
          );
        const ageUnused = async (...ids: string[]) => {
          for (const { db } of sides)
            await db.query(
              `UPDATE fulfillment_postage_label_operations SET updated_at=now()-interval '10 minutes'
                  WHERE operation_kind='orphan-label-void' AND subject_id=ANY($1::text[])`,
              [ids.map((id) => "shp_" + id)],
            );
        };
        await ageUnused("unnumbered");
        easypost.says({ ...stands("unnumbered", null), ...refund("unnumbered", "submitted") });
        await again("k-again");
        console.info("k: purchases looked for");

        // Voids of labels, by what the carrier says and how each shipment stands.
        const gives = async (id: string, row?: Row, then: readonly object[] = []) => {
          await shipment(id, [attach(id), ...then]);
          await voids(id, row);
        };
        await gives("asked");
        await gives("repaid");
        await gives("denied");
        await gives("never");
        await gives("unvoided");
        await gives("left", {}, [{ type: "DispatchShipment", dispatchedAt: at(9) }]);
        await gives("other", { request: { providerLabelId: "pl_elsewhere" } });
        await gives("nameless", { request: { providerLabelId: null } });
        await gives("void-again");
        await gives("void-down");
        easypost.says({
          ...refund("asked", "submitted"),
          ...refund("repaid", "refunded"),
          ...refund("denied", "rejected"),
          // The carrier's word for a label it cannot refund.
          ...refund("never", "not_applicable"),
          "eps_unvoided/refund": { status: 422, body: refusal },
          ...stands("unvoided", null),
          // It was asked before, and that request stands.
          "eps_void-again/refund": { status: 422, body: refusal },
          ...stands("void-again", "submitted"),
          "eps_void-down/refund": { status: 503, body: { error: { ...refusal.error, code: "SHIPMENT.UNAVAILABLE" } } },
          ...stands("void-down", null),
        });
        await again("d-voids");
        console.info("d: voids");

        // Answers that were stored and not recorded, and operations whose request may still be running.
        await buys("bought", answered(label("bought")));
        await buys("bought-moved", {
          ...answered(label("bought-moved")),
          request: { recipient: moved, addressOverride: { ...override, changedSide: "recipient" } },
        });
        await buys("bought-held", { ...answered(label("bought-held")), claimed: 5 });
        await buys("known", answered(label("known")), [attach("known")]);
        await buys("gone", answered(label("gone")), cancel("gone"));
        await gives("taken", { ...answered(taken("taken", "submitted")), provider_label_id: "pl_taken" });
        await gives("taken-back", answered(taken("taken-back", "refunded")));
        await gives("voided", answered(taken("voided", "refunded")), [
          { type: "VoidShipmentLabel", postageProviderLabelId: "pl_voided", refundStatus: "refunded", voidedAt: at(8) },
        ]);
        await buys("running", { status: "invoking", provider_invoked: true, claimed: 5 });
        await buys("stopped", { status: "invoking", provider_invoked: true, claimed: -5 });
        // The carrier does not say how the refund of the label nobody took stands, so its void waits.
        easypost.says({});
        await again("e-answered");
        console.info("e: recovery");

        // Labels that were bought and never used, which only their voids know of.
        const unused = async (id: string, { request: more, ...row }: Row = {}, then?: readonly object[]) => {
          await shipment(id, then);
          await operation(id, {
            operation_kind: "orphan-label-void",
            request: {
              purchaseOperationId: "pop_before",
              providerShipmentId: "eps_" + id,
              providerLabelId: "pl_" + id,
              trackingIdentifier: "track_" + id,
              ...more,
            },
            ...row,
          });
        };
        const twoDays = 48 * 60;
        await ageUnused("gone");
        await unused("away", { provider_mode: "production" });
        await unused("moved-out", { provider_mode: "production", minutes: twoDays + 5 });
        await unused("moved-off", { ...unknown(), provider_name: "another", minutes: twoDays + 6 });
        await unused("returned");
        await unused("submitted");
        await unused("kept");
        await unused("outage");
        await unused("used", {}, [attach("used")]);
        await unused("taken-up", { claimed: 5 });
        await unused("cut-off", { status: "invoking", provider_invoked: true, claimed: -5 });
        await unused("told", answered(taken("told", "submitted")));
        // Purchases of labels their shipments know by another name, or had before the one they have.
        await buys(
          "renumbered",
          answered({
            ...label("renumbered"),
            providerShipmentId: "eps_new",
            providerLabelId: "pl_new",
            trackingIdentifier: " TRACK_ReNumbered\u00a0",
          }),
          [attach("renumbered")],
        );
        await buys("replaced", answered({ ...label("replaced"), providerShipmentId: "eps_unsaid" }), [
          attach("replaced"),
          {
            type: "VoidShipmentLabel",
            postageProviderLabelId: "pl_replaced",
            refundStatus: "submitted",
            voidedAt: at(8),
          },
          attach("replacing"),
        ]);
        // Labels of shipments that have another, of which the second was given back with the first.
        await buys("surplus", answered(label("surplus")), [attach("chosen")]);
        await buys("surplus-again", answered(label("surplus")), cancel("surplus-again"));
        await unused("unsettled", unknown());
        // The native job comes to an unknown one last, and the incumbent to the one it touched last.
        await ageUnused("unsettled");
        easypost.says({
          ...stands("gone", "refunded"),
          ...stands("returned", "refunded"),
          ...stands("submitted", null),
          ...refund("submitted", "submitted"),
          ...stands("kept", null),
          "eps_kept/refund": { status: 422, body: refusal },
          eps_outage: { status: 500, body: refusal },
          ...stands("surplus", "not_applicable"),
          ...stands("unsettled", "submitted"),
        });
        await again("l-unused");
        await ageUnused("outage");
        await ageUnused("cut-off");
        easypost.says({ ...stands("outage", "submitted"), ...stands("cut-off", "refunded") });
        await again("l-again");
        for (const { db } of sides)
          await db.query(
            "UPDATE fulfillment_postage_label_operations SET status='failed-safe' WHERE operation_id=ANY(ARRAY['pop_away','pop_taken-up'])",
          );
        console.info("l: labels nobody used");

        // Voids of shipments' own labels whose answer was lost. The carrier says how the refund stands before it is
        // asked for one, and the shipment records the answer.
        const lost = (id: string, row?: Row, then?: readonly object[]) => gives(id, { ...unknown(), ...row }, then);
        const told = (id: string, refundStatus: string) => ({
          type: "VoidShipmentLabel",
          postageProviderLabelId: "pl_" + id,
          refundStatus,
          voidedAt: at(8),
        });
        await lost("unasked");
        await lost("asked-before");
        await lost("repaid-before");
        await lost("denied-later");
        await lost("unheard");
        // The carrier's own message can reach the shipment before the void is settled.
        await lost("told-first", {}, [told("told-first", "refunded")]);
        await lost("told-half", {}, [told("told-half", "submitted")]);
        await lost("told-replaced", {}, [told("told-replaced", "submitted"), attach("replacement")]);
        await lost("sent-off", {}, [{ type: "DispatchShipment", dispatchedAt: at(9) }]);
        await lost("misnamed", { request: { providerLabelId: "pl_elsewhere" } });
        await lost("unnamed", { request: { providerLabelId: null } });
        await lost("held-void", { claimed: 5 });
        await lost("contested-void");
        // Another account's waits for that account for two days, and is closed then without being asked for.
        await lost("away-void", { provider_mode: "production", minutes: twoDays - 60 });
        await lost("gone-void", { provider_mode: "production", minutes: twoDays + 60 });
        await lost("gone-told", { provider_name: "another", minutes: twoDays + 61 }, [told("gone-told", "refunded")]);
        easypost.says({
          ...stands("unasked", null),
          ...refund("unasked", "submitted"),
          ...stands("asked-before", "submitted"),
          ...stands("repaid-before", "refunded"),
          ...stands("denied-later", null),
          "eps_denied-later/refund": { status: 422, body: refusal },
          eps_unheard: { hangsUp: true },
          ...stands("told-first", "refunded"),
          ...stands("told-half", "refunded"),
          ...stands("told-replaced", "refunded"),
          "eps_contested-void": {
            ...stands("contested-void", "submitted")["eps_contested-void"],
            first: async () => {
              await running.db.query(
                "UPDATE fulfillment_postage_label_operations SET claim_token='another-claim',claim_expires_at=now()+interval '5 minutes' WHERE operation_id='pop_contested-void'",
              );
            },
          },
        });
        await again("m-lost", "test", false);
        await age("unheard");
        easypost.says({ ...stands("unheard", null), ...refund("unheard", "submitted") });
        await again("m-again", "test", false);
        for (const { db } of sides)
          await db.query(
            "UPDATE fulfillment_postage_label_operations SET status='failed-safe' WHERE operation_id=ANY(ARRAY['pop_away-void','pop_held-void'])",
          );
        console.info("m: voids whose answer was lost");

        // Records that contradict each other set the shipment's tenant binding aside, and nothing is asked.
        await buys("answerless", answered(null));
        await buys("odd", answered({ providerLabelId: "pl_odd" }));
        await gives("unsaid", answered(taken("unsaid", "unheard-of")));
        await shipment("stranger", [], "acc_other");
        await purchase("stranger", { seller_account_id: "acc_other" });
        for (const on of sides) await bind(on, "missing", "acc_seller");
        await purchase("missing");
        await buys("foreign");
        for (const { db } of sides)
          await db.query(
            "UPDATE event_store_events SET tenant_id='tnt_other' WHERE stream_id='fulfillment.shipment-shp_foreign' AND stream_version=2",
          );
        // Nor is anything asked for one without a binding, one of another subject, or one of another seller.
        await shipment("unbound", [], null);
        await purchase("unbound");
        await shipment("resold");
        await purchase("resold", { seller_account_id: "acc_other" });
        await buys("record", { subject_kind: "channel-fulfillment-record" });
        await again("f-contradictions");
        await again("f-none");
        console.info("f: quarantine");

        // A dispute of an order's payment holds it until the bank decides for the seller, so no label is bought for
        // it. Its shipment is told nothing, and a label it has may still be given back.
        const disputed = async (id: string, state: string, from: string | null, until: string | null) => {
          for (const { db } of sides)
            await db.query(
              `INSERT INTO fulfillment_payment_dispute_holds
                  (provider_dispute_id,payment_id,order_ids,state,amount,disputed_at,reported_at,ended_at)
                VALUES ('dp_' || $1,'pay_' || $1,ARRAY['ord_elsewhere','ord_' || $1],$2,4.63,$3,$4,$5)`,
              [id, state, from, at(6), until],
            );
        };
        await buys("frozen");
        await disputed("frozen", "open", at(5), null);
        await buys("forfeit");
        await disputed("forfeit", "lost", at(5), at(7));
        await buys("inquired");
        await disputed("inquired", "inquiry", null, null);
        await buys("acquitted");
        await disputed("acquitted", "won", at(5), at(7));
        await gives("given-back");
        await disputed("given-back", "open", at(5), null);
        easypost.says({ ...sells("inquired"), ...sells("acquitted"), ...refund("given-back", "submitted") });
        await again("n-disputed");
        console.info("n: orders a payment dispute holds");

        // A claim that lapses while the carrier answers stores nothing. The outcome is unknown then.
        await buys("slow");
        await buys("slow-uninsured", { request: { insuranceAmount: "250" } });
        await buys("raced");
        await buys("after");
        await buys("locked");
        // Someone holds the operation's row for longer than a statement of the native job may wait for it.
        const holds: Promise<void>[] = [];
        const hold = async (id: string) => {
          const holder = await running.db.connect();
          await holder.query("BEGIN");
          await holder.query("SELECT 1 FROM fulfillment_postage_label_operations WHERE operation_id=$1 FOR UPDATE", [
            "pop_" + id,
          ]);
          holds.push(
            new Promise((resolve) => setTimeout(resolve, 5_000))
              .then(() => holder.query("COMMIT"))
              .then(() => holder.release()),
          );
        };
        const lapses = (id: string) => async () => {
          await running.db.query(
            "UPDATE fulfillment_postage_label_operations SET claim_expires_at=now()-interval '1 minute' WHERE operation_id=$1",
            ["pop_" + id],
          );
        };
        easypost.says({
          ...sells("slow"),
          "eps_slow/buy": { ...bought("slow"), first: lapses("slow") },
          ...sells("slow-uninsured"),
          "eps_slow-uninsured/buy": { ...bought("slow-uninsured"), first: lapses("slow-uninsured") },
          ...sells("raced"),
          // The shipment is cancelled while its label is bought. The label goes back, and nothing is recorded.
          "eps_raced/buy": { ...bought("raced"), first: () => commands(running, "raced", ...cancel("raced")) },
          ...stands("raced", "submitted"),
          ...sells("after"),
          ...sells("locked"),
          "eps_locked/buy": { ...bought("locked"), first: () => hold("locked") },
        });
        await again("g-raced");
        await Promise.all(holds);
        await age("slow", "slow-uninsured");
        await buys("later");
        easypost.says(sells("later"));
        await again("g-later");
        // A look finds the label again.
        await age("slow-uninsured");
        easypost.says({
          "key_slow-uninsured": bought("slow-uninsured"),
          ...stands("slow-uninsured", null),
          ...refund("slow-uninsured", "submitted"),
        });
        await again("g-found");
        console.info("g: races");

        // Real labels, with the account that pays for them.
        await buys("real", { provider_mode: "production" });
        await buys("mock");
        easypost.says({
          ...sells("real", { mode: "production" }),
          "new real": of("production", rated("real", rate("real"))),
        });
        await again("h-real", "production");
        console.info("h: real labels");

        // Neither job gets far without the operations, and nothing is asked.
        await buys("last");
        easypost.says(sells("last"));
        const table = "fulfillment_postage_label_operations";
        for (const { db } of sides) await db.query(`ALTER TABLE ${table} RENAME TO gone`);
        await comeDue();
        note("i-no-operations", await probe("test"), await incumbent("test", theirs), easypost.asked().length);
        for (const { db } of sides) await db.query(`ALTER TABLE gone RENAME TO ${table}`);
        await again("i-back");
        console.info("i: refused reads");

        // Both workers know the job during a handover, and one runs each interval.
        await buys("first");
        easypost.says(sells("first"));
        await comeDue();
        note("j-native", await probe("test"));
        note("j-incumbent-waits", await incumbent("test", ours));
        expect(easypost.asked()).toHaveLength(2);
        await incumbent("test", theirs);
        easypost.asked();
        await parity();
        await buys("second");
        easypost.says(sells("second"));
        await comeDue();
        note("j-incumbent", await incumbent("test", ours));
        note("j-native-waits", await probe("test"));
        expect(easypost.asked()).toHaveLength(2);
        await incumbent("test", theirs);
        easypost.asked();
        await parity();
        console.info("j: handover and handback");
      });
      // Every request named the account, and said nothing else.
      expect([...easypost.headers]).toEqual([`Basic ${Buffer.from(key + ":").toString("base64")} application/json`]);
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      warned.mockRestore();
      await easypost.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job read as due, was done with and applied or closed, and why it left each other operation; what the
// incumbent read, could not settle, set aside and closed; what each asked EasyPost; and what the native one changed.
const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | 0 0 0 0 |  | ",
  "a-again=not due | not due |  | ",
  "a-shorter=not due",
  "b-not-yet=not due | not due |  | ",
  "b-bought=ran 11 11 10 | 11 0 0 4 | new plain, eps_plain/buy, new signed, eps_signed/buy, new moved, eps_moved/buy, new sent, eps_sent/buy, new swapped, eps_swapped/buy, new lapsed, eps_lapsed/buy | shp_lapsed+label-attached shp_moved+label-attached shp_plain+label-attached shp_sent+label-attached shp_signed+label-attached shp_swapped+label-attached account+failed-safe/postage-account-changed cancelled+failed-safe/shipment-refuses-postage-operation labelled+failed-safe/shipment-refuses-postage-operation lapsed+effect-applied moved+effect-applied plain+effect-applied provider+failed-safe/postage-account-changed sent+effect-applied signed+effect-applied swapped+effect-applied",
  "c-unanswered=ran 11 6 5 shp_uninsured.uninsured:label-uninsured down:carrier-refused-500 hung:carrier-unreachable untracked:carrier-unreadable unlabelled:carrier-unreadable | 11 0 0 5 | new dear, new refused, new down, eps_down/buy, new hung, eps_hung/buy, new uninsured, eps_uninsured/buy, eps_uninsured, eps_uninsured/refund, new untracked, eps_untracked/buy, new unlabelled, eps_unlabelled/buy, new crossed, new fine, eps_fine/buy | shp_crossed+label-purchase-failed shp_dear+label-purchase-failed shp_fine+label-attached shp_refused+label-purchase-failed shp_senderless+label-purchase-failed shp_uninsured+label-purchase-failed crossed+failed-safe/refused-before-buying dear+failed-safe/refused-before-buying down+ambiguous/invocation-outcome-unknown fine+effect-applied hung+ambiguous/invocation-outcome-unknown refused+failed-safe/refused-before-buying senderless+failed-safe/refused-before-buying uninsured+failed-safe/label-uninsured unlabelled+ambiguous/invocation-outcome-unknown untracked+ambiguous/invocation-outcome-unknown unused:uninsured+effect-applied",
  "c-none=ran 1 1 0 | 1 0 0 0 |  | ",
  "c-insured=ran 2 2 1 | 2 0 0 0 | new insured, eps_insured/buy | shp_uninsured+label-attached insured+effect-applied",
  "k-looked=ran 17 12 8 shp_dropped-underinsured.dropped-underinsured:label-uninsured shp_underinsured.underinsured:label-uninsured shp_unnumbered.unnumbered:label-uninsured silent:carrier-unreachable untracked:carrier-unreadable | 19 2 0 8 | ?page_size=100, ?page_size=100, ?page_size=100, ?page_size=100, ?page_size=100, eps_dropped-bought, eps_dropped-bought/refund, eps_dropped-underinsured, eps_dropped-underinsured, eps_dropped-underinsured/refund, eps_underinsured, eps_underinsured/refund, eps_unnumbered, key_claimed, key_contested, key_covered, key_down, key_dropped, key_dropped-bought, key_dropped-underinsured, key_hung, key_latest, key_overdue, key_silent, key_underinsured, key_unlabelled, key_unnumbered, key_untracked, key_young | shp_covered+label-attached shp_down+label-attached shp_hung+label-purchase-failed shp_latest+label-attached shp_overdue+label-purchase-failed shp_underinsured+label-purchase-failed shp_unlabelled+label-purchase-failed shp_unnumbered+label-purchase-failed covered+effect-applied/invocation-outcome-unknown down+effect-applied/invocation-outcome-unknown dropped+failed-safe/provider-not-purchased dropped-bought+failed-safe/label-voided dropped-underinsured+failed-safe/label-uninsured hung+failed-safe/provider-not-purchased latest+effect-applied/invocation-outcome-unknown overdue+failed-safe/provider-not-purchased underinsured+failed-safe/label-uninsured unlabelled+failed-safe/provider-not-purchased unnumbered+failed-safe/label-uninsured unused:dropped-bought+effect-applied unused:dropped-underinsured+failed-safe/provider-refund-rejected unused:underinsured+effect-applied unused:unnumbered+reserved",
  "k-again=ran 2 2 1 | 2 0 0 0 | eps_unnumbered, eps_unnumbered/refund | unused:unnumbered+effect-applied",
  "d-voids=ran 11 9 8 nameless:postage-operation-authority-mismatch void-down:carrier-refused-503 | 11 0 1 2 | eps_asked/refund, eps_repaid/refund, eps_denied/refund, eps_never/refund, eps_unvoided/refund, eps_unvoided, eps_void-again/refund, eps_void-again, eps_void-down/refund, eps_void-down | shp_asked+label-voided shp_denied+label-voided shp_denied+label-refund-status-recorded shp_never+label-voided shp_never+label-refund-status-recorded shp_repaid+label-voided shp_repaid+label-refund-status-recorded shp_unvoided+label-voided shp_unvoided+label-refund-status-recorded shp_void-again+label-voided asked+effect-applied denied+effect-applied left+failed-safe/shipment-refuses-postage-operation never+effect-applied other+failed-safe/shipment-refuses-postage-operation repaid+effect-applied unvoided+effect-applied void-again+effect-applied void-down+ambiguous/invocation-outcome-unknown shp_nameless+quarantined",
  "e-answered=ran 11 9 6 gone:carrier-refused-418 stopped:invocation-outcome-unknown | 11 1 0 0 | eps_gone | shp_bought+label-attached shp_bought-moved+label-attached shp_taken+label-voided shp_taken-back+label-voided shp_taken-back+label-refund-status-recorded bought+effect-applied bought-moved+effect-applied gone+failed-safe/label-voided known+effect-applied stopped+ambiguous/invocation-outcome-unknown taken+effect-applied taken-back+effect-applied voided+effect-applied unused:gone+reserved",
  "l-unused=ran 20 18 12 outage:carrier-refused-500 cut-off:invocation-outcome-unknown | 20 1 0 5 | eps_returned, eps_submitted, eps_submitted/refund, eps_kept, eps_kept/refund, eps_kept, eps_outage, eps_surplus, eps_gone, eps_unsettled | renumbered+effect-applied replaced+effect-applied surplus+failed-safe/label-voided surplus-again+failed-safe/label-voided unused:cut-off+ambiguous/invocation-outcome-unknown unused:gone+effect-applied unused:kept+failed-safe/provider-refund-rejected unused:moved-off+failed-safe/postage-account-changed unused:moved-out+failed-safe/postage-account-changed unused:returned+effect-applied unused:submitted+effect-applied unused:surplus+failed-safe/provider-refund-rejected unused:told+effect-applied unused:unsettled+effect-applied/invocation-outcome-unknown unused:used+failed-safe/label-in-use",
  "l-again=ran 7 7 2 | 7 0 0 0 | eps_outage, eps_cut-off | unused:cut-off+effect-applied/invocation-outcome-unknown unused:outage+effect-applied",
  "m-lost=ran 19 17 11 unheard:carrier-unreachable unnamed:postage-operation-authority-mismatch | 19 1 1 4 | eps_asked-before, eps_contested-void, eps_denied-later, eps_denied-later, eps_denied-later/refund, eps_repaid-before, eps_told-first, eps_told-half, eps_told-replaced, eps_unasked, eps_unasked/refund, eps_unheard | shp_asked-before+label-voided shp_denied-later+label-voided shp_denied-later+label-refund-status-recorded shp_repaid-before+label-voided shp_repaid-before+label-refund-status-recorded shp_told-half+label-refund-status-recorded shp_told-replaced+label-refund-status-recorded shp_unasked+label-voided asked-before+effect-applied/invocation-outcome-unknown denied-later+effect-applied/invocation-outcome-unknown gone-told+failed-safe/postage-account-changed gone-void+failed-safe/postage-account-changed misnamed+failed-safe/shipment-refuses-postage-operation repaid-before+effect-applied/invocation-outcome-unknown sent-off+failed-safe/shipment-refuses-postage-operation told-first+effect-applied/invocation-outcome-unknown told-half+effect-applied/invocation-outcome-unknown told-replaced+effect-applied/invocation-outcome-unknown unasked+effect-applied/invocation-outcome-unknown shp_unnamed+quarantined",
  "m-again=ran 6 6 1 | 6 0 0 0 | eps_unheard, eps_unheard/refund | shp_unheard+label-voided unheard+effect-applied/invocation-outcome-unknown",
  "f-contradictions=ran 9 3 0 answerless:postage-operation-authority-mismatch odd:postage-operation-authority-mismatch unsaid:postage-operation-authority-mismatch stranger:postage-operation-authority-mismatch missing:postage-operation-authority-mismatch foreign:postage-operation-authority-mismatch | 9 0 6 0 |  | shp_answerless+quarantined shp_foreign+quarantined shp_missing+quarantined shp_odd+quarantined shp_stranger+quarantined shp_unsaid+quarantined",
  "f-none=ran 3 3 0 | 3 0 0 0 |  | ",
  "n-disputed=ran 8 8 5 | 8 0 0 2 | new inquired, eps_inquired/buy, new acquitted, eps_acquitted/buy, eps_given-back/refund | shp_acquitted+label-attached shp_given-back+label-voided shp_inquired+label-attached acquitted+effect-applied forfeit+failed-safe/payment-disputed frozen+failed-safe/payment-disputed given-back+effect-applied inquired+effect-applied",
  "g-raced=ran 8 6 3 slow:answer-unrecorded slow-uninsured:answer-unrecorded | 8 0 0 1 | new slow, eps_slow/buy, new slow-uninsured, eps_slow-uninsured/buy, new raced, eps_raced/buy, eps_raced, new after, eps_after/buy, new locked, eps_locked/buy | shp_after+label-attached shp_locked+label-attached after+effect-applied locked+effect-applied raced+failed-safe/label-voided slow+invoking slow-uninsured+invoking unused:raced+effect-applied",
  "g-later=ran 6 4 1 slow:invocation-outcome-unknown slow-uninsured:invocation-outcome-unknown | 6 0 0 0 | new later, eps_later/buy | shp_later+label-attached later+effect-applied slow+ambiguous/invocation-outcome-unknown slow-uninsured+ambiguous/invocation-outcome-unknown",
  "g-found=ran 4 3 0 shp_slow-uninsured.slow-uninsured:label-uninsured | 4 0 0 1 | key_slow-uninsured, eps_slow-uninsured, eps_slow-uninsured/refund | shp_slow-uninsured+label-purchase-failed slow-uninsured+failed-safe/label-uninsured unused:slow-uninsured+effect-applied",
  "h-real=ran 5 5 2 | 5 0 0 1 | new real, eps_real/buy | shp_real+label-attached mock+failed-safe/postage-account-changed real+effect-applied",
  "i-no-operations=database refused | failed | 0",
  "i-back=ran 4 4 1 | 4 0 0 0 | new last, eps_last/buy | shp_last+label-attached last+effect-applied",
  "j-native=ran 4 4 1",
  "j-incumbent-waits=not due",
  "j-incumbent=4 0 0 0",
  "j-native-waits=not due",
];
