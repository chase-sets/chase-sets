import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
  createFulfillmentChannelLabelPurchaseReconciliationRunners,
  createFulfillmentPostageLabelVoidReconciliationRunners,
  type FulfillmentServices,
} from "@chase-sets/fulfillment/server";
import { module as identityModule } from "@chase-sets/identity";
import { createIdentityAccountCreatedAtReader } from "@chase-sets/identity/server";
import { module as paymentsModule } from "@chase-sets/payments";
import { createPaymentsPrepaidSpendWait } from "@chase-sets/payments/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlementModule } from "@chase-sets/settlement";
import { createSettlementChannelLabelFunding, type PrepaidSpendWaitPort } from "@chase-sets/settlement/server";

const name = "fulfillment_postage_operation_runner_parity";
const job = "fulfillment.postage-label-void-reconciliation";
const purchasesJob = "fulfillment.channel-label-purchase-reconciliation";
/** The two jobs by what the example calls them. */
type Job = "voids" | "purchases";
const intervalMs = 5 * 60 * 1000;
const key = "EZTK_label_void_fixture";
/** Whose labels the account buys: real ones are paid from a wallet, test ones cost nothing. */
type Mode = "test" | "production";
const roles = [
  "postage_operation_target_writer",
  "postage_operation_lease_writer",
  "postage_operation_wallet_writer",
  "postage_operation_payments_reader",
  "postage_operation_identity_reader",
] as const;
/** Each role's own schema, then the incumbent's three. */
const schemas = [
  "postage_operation_native",
  "postage_operation_control",
  "postage_operation_settlement",
  "postage_operation_payments",
  "postage_operation_identity",
  "postage_operation_incumbent",
  "incumbent_control",
  "incumbent_settlement",
] as const;
/** What a purchase held before either job looked at it was held while nothing waited. */
const noSpendWait: PrepaidSpendWaitPort = {
  spendableAt: async ({ fundings }) => new Map(fundings.map(({ fundingId, capturedAt }) => [fundingId, capturedAt])),
};
/** Whoever moved the wallets before either job ran. */
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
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
    throw new Error("invalid label void runner fixture");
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
  const [native, control, wallets, payments, identity, inc, otherControl, otherWallets] = schemas.map(pool) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // The contexts' whole deployed schemas, their migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(fulfillmentModule, target);
  for (const target of [wallets, otherWallets]) await bootstrapContextDatabase(settlementModule, target);
  // Both runtimes ask the same two when money added by card can be spent.
  await bootstrapContextDatabase(paymentsModule, payments);
  await bootstrapContextDatabase(identityModule, identity);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The purchases also read what their seller confirmed, and reserve the void of a label they give back.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON fulfillment_postage_label_operations TO postage_operation_target_writer;
        GRANT SELECT ON event_store_events,fulfillment_channel_fulfillment_record_tenant_resolutions TO postage_operation_target_writer`);
  // A refund the carrier decided becomes an event of its own, and what it does to its shipment.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON fulfillment_postage_provider_events,event_store_streams TO postage_operation_target_writer;
        GRANT SELECT,UPDATE ON fulfillment_shipment_tenant_resolutions TO postage_operation_target_writer;
        GRANT SELECT ON fulfillment_shipment_pages TO postage_operation_target_writer;
        GRANT INSERT ON event_store_events TO postage_operation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO postage_operation_target_writer`);
  await wallets.query(`GRANT SELECT,INSERT ON event_store_events TO postage_operation_wallet_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO postage_operation_wallet_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO postage_operation_wallet_writer`);
  await payments.query(
    "GRANT SELECT ON platform_policy_documents,payments_wallet_funding_creation_reservations TO postage_operation_payments_reader",
  );
  await identity.query("GRANT SELECT ON event_store_events TO postage_operation_identity_reader");
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO postage_operation_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO postage_operation_lease_writer`);
  return { native, control, wallets, payments, identity, inc, otherControl, otherWallets, passwords };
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

const refund = (id: string, status: string | null): Reply => ({ body: { id: "shp_" + id, refund_status: status } });
/** What the carrier says when it refuses, which may repeat an address. */
const refusal = { error: { message: "2 Market St" } };
/** The refund is not asked for yet, and is taken. */
const refunds = (id: string): Script => ({
  [`GET shp_${id}`]: [refund(id, null)],
  [`POST shp_${id}/refund`]: [refund(id, "submitted")],
});
const refunded = (id: string): Script => ({ [`GET shp_${id}`]: [refund(id, "refunded")] });

/** One runtime's own copy of everything. */
type Side = Readonly<{
  db: PgTransactionalPool;
  control: PgTransactionalPool;
  wallets: PgTransactionalPool;
  services: (mode: Mode) => FulfillmentServices;
}>;

function side(
  db: PgTransactionalPool,
  control: PgTransactionalPool,
  wallets: PgTransactionalPool,
  { payments, identity }: Pick<Awaited<ReturnType<typeof setup>>, "payments" | "identity">,
  easypost: EasyPost,
): Side {
  const spendWait = createPaymentsPrepaidSpendWait(payments, createIdentityAccountCreatedAtReader(identity));
  const services = (mode: Mode) =>
    fulfillmentModule.createServices(createProjectionAwarePool(db), {
      postageLabelProvider: createEasyPostPostageLabelProvider({ apiKey: key, apiBaseUrl: easypost.base, mode }),
      channelLabelFunding: createSettlementChannelLabelFunding(wallets, spendWait),
    }) as FulfillmentServices;
  return { db, control, wallets, services };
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

/** One pass of the worker's own scheduled runner: what it counts and which purchases it names, or that it failed. */
async function incumbent(mode: Mode, { control, services }: Side, which: Job = "voids") {
  let said = "not due";
  let checked = "";
  const named: string[] = [];
  const [name, create] =
    which === "voids"
      ? [job, createFulfillmentPostageLabelVoidReconciliationRunners]
      : [purchasesJob, createFulfillmentChannelLabelPurchaseReconciliationRunners];
  const runners = create({
    services: { fulfillment: services(mode) },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_: string, { type, result }: { type: string; result: Readonly<Record<string, unknown>> }) => {
        const counted = Object.values(result).join(" ");
        // The second half of the job, which says nothing here while it finds no refund to ask about.
        if (type === job) checked = result.checked ? " + " + counted : "";
        else said = counted;
      },
      warn: (_: string, { operationId, problem, detail }: Record<string, string>) =>
        void named.push([operationId, problem, detail].filter(Boolean).join(":").replace("pop_", "")),
      error: () => {},
    },
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name, kind: "job", leaseName: undefined },
  ]);
  try {
    await leased(control, "job:" + name, "label-void-incumbent", () => runners[0]!.runOnce({} as never));
    return [said + checked, ...named.sort()].join(" ");
  } catch (error) {
    console.info("incumbent failed: " + (error instanceof Error ? error.name : "unknown"));
    return "failed";
  }
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the wallet facts the job recorded but their ids, positions and times, which must be the store's own and recent.
const facts = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(e)-ARRAY['event_id','global_position','occurred_at','recorded_at','payload'] AS kept,
        payload-ARRAY['postedAt','recoveredAt','releasedAt'] AS payload,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        occurred_at=recorded_at AS one_time,recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent,
        at ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND at::timestamptz BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS timed
        FROM event_store_events e,LATERAL (SELECT COALESCE(payload->>'postedAt',payload->>'recoveredAt',payload->>'releasedAt') AS at) t
        WHERE tenant_id<>'tnt_test' ORDER BY stream_id,stream_version`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_fact FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
/** An operation's ID, or what it is for when the job reserved it and so named it itself. */
const named = "CASE WHEN operation_id ~ '^pop_[0-9a-f-]{36}$' THEN target_key ELSE operation_id END";
// Every column of the operations but their times and claims, of which only whether they are there and new can agree.
const operations = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(o)-ARRAY['operation_id','provider_result_json','created_at','updated_at','completed_at','claim_token','claim_expires_at'] AS kept,
        ${named} AS id,provider_result_json-ARRAY['purchasedAt','voidedAt'] AS result,provider_result_json->>'purchasedAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' AS timed,
        provider_result_json->>'voidedAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' AND (provider_result_json->>'voidedAt')::timestamptz>now()-interval '10 minutes' AS voided,
        created_at>now()-interval '10 minutes' AS made,
        claim_token IS NULL AS free,claim_expires_at IS NULL AS unclaimed,completed_at IS NULL AS open,
        completed_at>now()-interval '10 minutes' AS completed,updated_at>now()-interval '10 minutes' AS moved
        FROM fulfillment_postage_label_operations o ORDER BY id`,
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
// Each decision a look found, and what its shipment made of it, but for ids and times, which must be the store's own and recent.
const decisions = (db: PgQueryable) =>
  all(
    db,
    `SELECT substr(split_part(provider_event_id,':',2),5) AS id,to_jsonb(e)-ARRAY['provider_event_id','payload_hash','event_json','claim_token','claim_expires_at','occurred_at','received_at','processed_at'] AS kept,
        event_json-ARRAY['providerEventId','occurredAt'] AS told,event_json->>'providerEventId'=provider_event_id AS same_id,
        split_part(provider_event_id,':',3)||':'||split_part(provider_event_id,':',4)||':'||split_part(provider_event_id,':',5)=event_json->>'occurredAt' AS same_time,
        (event_json->>'occurredAt')::timestamptz=occurred_at AS occurred,claim_token IS NULL AS free,
        payload_hash=encode(sha256(convert_to('{"eventKind":"refund-status","occurredAt":'||(event_json->'occurredAt')::text||',"payload":{},"providerMode":"test","providerName":"easypost","providerObjectReference":'||(event_json->'providerObjectReference')::text||',"schemaVersion":1,"status":'||(event_json->'status')::text||',"statusDetail":null,"trackingIdentifier":null}','UTF8')),'hex') AS hashed
        FROM fulfillment_postage_provider_events e WHERE provider_event_id LIKE 'refund-check:%' ORDER BY 1`,
  );
const shipmentFacts = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,event_type,tenant_id,performed_by_user_id,for_account_id,payload-ARRAY['voidedAt','resolvedAt'] AS payload
        FROM event_store_events WHERE stream_id LIKE 'fulfillment.shipment-%' ORDER BY 1,2`,
  );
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
  work: (probe: (mode: Mode, interval?: number, wallets?: boolean, which?: Job) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "postage-operation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, settlement, payments, identity] = roles.map((role, i) => {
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
      const probe = async (mode: Mode, interval = intervalMs, wallets = true, which: Job = "voids") => {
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
            job: which,
            target,
            control,
            ...(wallets ? { settlement, payments, identity } : {}),
            marker: config.marker,
            interval,
            key,
            mode,
            base: easypost.base,
          }),
        );
        if (!(await done)) throw new Error("label void runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || !/^[a-z0-9 :._-]+$/u.test(receipt))
          throw new Error("invalid runner receipt");
        return receipt.replaceAll(/[vp]op_/gu, "");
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
  "follows channel label voids and finishes channel label purchases natively with the incumbent's operations, wallet facts, requests to EasyPost and handback",
  async () => {
    if (!config) throw new Error("missing label void fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const easypost = await startEasyPost();
    try {
      const made = await setup(pools.admin, config.marker, config.major);
      const { native, control, wallets, inc, otherControl, otherWallets, passwords } = made;
      const ours = side(native, control, wallets, made, easypost);
      const theirs = side(inc, otherControl, otherWallets, made, easypost);
      const sides = [ours, theirs] as const;

      const batch = "cpb_1";
      /** A row as the seller's own request leaves it. */
      const operation = async (
        row: Readonly<Record<string, unknown>>,
        minutes: number,
        claimed?: number,
        made = 2 * 24 * 60,
      ) => {
        const values = {
          idempotency_key: row.operation_key,
          key_digest: row.operation_key,
          request_hash: row.operation_key,
          subject_kind: "channel-fulfillment-record",
          tenant_id: "tnt_test",
          provider_name: "easypost",
          provider_invoked: true,
          ...row,
        };
        const names = Object.keys(values);
        for (const { db } of sides)
          await db.query(
            `INSERT INTO fulfillment_postage_label_operations (${names.join(",")},created_at,updated_at,completed_at,claim_token,claim_expires_at)
              VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")},now()-$${names.length + 4}*interval '1 minute',now()-$${names.length + 1}*interval '1 minute',
                CASE WHEN $${names.length + 2}::boolean THEN now()-interval '1 day' END,
                CASE WHEN $${names.length + 3}::int IS NOT NULL THEN 'another-claim' END,now()+$${names.length + 3}::int*interval '1 minute')`,
            [...Object.values(values), minutes, row.status === "effect-applied", claimed ?? null, made],
          );
      };
      type Label = Readonly<{
        mode?: Mode;
        /** How long ago the void was last touched, and how it stands. */
        minutes?: number;
        status?: "reserved" | "provider-succeeded";
        /** For how many minutes from now somebody else has it. */
        claimed?: number;
        /** The orders it was combined with, by how their holds stand. */
        combined?: readonly string[];
        request?: Readonly<Record<string, unknown>>;
      }>;
      /** A bought label, and its void. */
      const voids = async (id: string, label: Label = {}) => {
        const { mode = "test", minutes = 60, status = "reserved", claimed, combined = [], request } = label;
        const seller = { seller_account_id: "acc_" + id, provider_mode: mode };
        const purchase = { ...seller, operation_kind: "purchase-usps-label" };
        await operation(
          {
            ...purchase,
            operation_key: "pop_" + id,
            operation_id: "pop_" + id,
            subject_id: "cfr_" + id,
            target_key: "label",
            request_json: { batch },
            provider_shipment_id: "shp_" + id,
            ...(status === "reserved"
              ? { status: "effect-applied" }
              : { status: "failed-safe", closed_reason: "label-voided" }),
          },
          1_500,
        );
        for (const [i, standing] of combined.entries())
          await operation(
            {
              ...purchase,
              operation_key: `pop_${id}_${i}`,
              operation_id: `pop_${id}_${i}`,
              subject_id: `cfr_${id}_${i}`,
              target_key: "label",
              request_json: { batch: standing === "elsewhere" ? "cpb_2" : batch, combinedInto: "cfr_" + id },
              status: standing === "elsewhere" ? "reserved" : standing,
            },
            1_500,
          );
        await operation(
          {
            ...seller,
            operation_kind: "void-label",
            operation_key: "vop_" + id,
            operation_id: "vop_" + id,
            subject_id: "cfr_" + id,
            target_key: "void:pop_" + id,
            status,
            provider_invoked: status !== "reserved",
            request_json: {
              batch,
              purchaseOperationId: "pop_" + id,
              providerShipmentId: "shp_" + id,
              recordIds: ["cfr_" + id, ...combined.map((_, i) => `cfr_${id}_${i}`)],
              orderReferences: ["#" + id, ...combined.map((_, i) => `#${id}-${i}`)],
              requestedBy: { tenantId: "tnt_seller", userId: "usr_seller" },
              ...request,
            },
          },
          minutes,
          claimed,
        );
      };
      /** Voids nobody touched for a while. */
      const age = async (minutes: number, ...ids: string[]) => {
        for (const [i, id] of ids.entries())
          for (const { db } of sides)
            await db.query(
              "UPDATE fulfillment_postage_label_operations SET updated_at=now()-$2*interval '1 minute' WHERE operation_id=$1",
              ["vop_" + id, minutes - i],
            );
      };

      const at = "2026-06-01T00:00:00.000Z";
      type WalletFact = Readonly<{ eventType: string; payload: Readonly<Record<string, string | null>> }>;
      /** Money the seller added by card. */
      const added = (id: string, requestedAmount: string, capturedAt = at): WalletFact => ({
        eventType: "settlement.wallet.prepaid-funded.v1",
        payload: {
          accountId: "acc_" + id,
          fundingId: "wfp_" + id,
          ledgerEntryId: "led_wallet_funding_wfp_" + id,
          requestedAmount,
          feeAmount: "0.50",
          grossAmount: requestedAmount.replace(".00", ".50"),
          currencyCode: "usd",
          capturedAt,
        },
      });
      const entry = (id: string, ledgerEntryId: string, direction: "credit" | "debit", amount: string): WalletFact => ({
        eventType: "settlement.wallet.ledger-entry-posted",
        payload: {
          accountId: "acc_" + id,
          ledgerEntryId,
          kind: "platform-purchase",
          direction,
          amount,
          currencyCode: "usd",
          fundsStatus: "available",
          orderId: null,
          paymentId: null,
          payoutId: null,
          description: null,
          postedAt: at,
        },
      });
      const wallet = async (id: string, ...events: WalletFact[]) => {
        const opened = {
          eventType: "settlement.wallet.opened",
          payload: { accountId: "acc_" + id, currencyCode: "usd", openedAt: at },
        };
        for (const { wallets } of sides)
          await createPostgresEventStore({ pool: wallets }).appendToStream({
            streamId: "settlement.wallet-acc_" + id,
            expectedVersion: 0,
            context,
            events: [opened, ...events],
          });
      };
      const funds = (id: string) => entry(id, "led_funds", "credit", "10.00");
      const charge = (id: string) => entry(id, "led_channel_label_pop_" + id, "debit", "4.63");
      /** A label paid as the seller's own request pays it: its price is held, then charged. */
      const pays = async (id: string, ...more: WalletFact[]) => {
        await wallet(id, funds(id), ...more);
        for (const { wallets } of sides) {
          const funding = createSettlementChannelLabelFunding(wallets, noSpendWait);
          const purchase = {
            context,
            sellerAccountId: "acc_" + id,
            operationId: "pop_" + id,
            orderReferences: ["#" + id],
            amountCents: 463,
            currency: "USD",
          };
          expect(await funding.reserve(purchase)).toBe("held");
          await funding.settle(purchase, {
            providerMode: "production",
            postageAmountCents: 463,
            postageCurrency: "USD",
          });
        }
      };

      /** What the carrier shows for a shipment whose label it sold. */
      const sold = (id: string, more: Readonly<Record<string, unknown>> = {}): Reply => ({
        body: {
          id: "shp_" + id,
          mode: "production",
          postage_label: { id: "pl_" + id, label_pdf_url: `https://labels.example.test/${id}.pdf` },
          selected_rate: { carrier: "USPS", service: "GroundAdvantage", rate: "4.63", currency: "USD" },
          tracking_code: "94" + id,
          ...more,
        },
      });
      const label = (id: string, more: Readonly<Record<string, unknown>> = {}) => ({
        providerName: "easypost",
        providerMode: "production",
        providerShipmentId: "shp_" + id,
        providerLabelId: "pl_" + id,
        postageAmountCents: 463,
        postageCurrency: "USD",
        purchasedAt: "2026-06-02T00:00:00.000Z",
        ...more,
      });
      type Purchase = Readonly<{
        mode?: Mode;
        /** How long ago it was last touched and made. */
        minutes?: number;
        made?: number;
        claimed?: number;
        /** A return label's, which has no confirmation. */
        returns?: true;
        /** What its row has beyond that. */
        row?: Readonly<Record<string, unknown>>;
        request?: Readonly<Record<string, unknown>>;
        /** The package as it was confirmed, and what the events that confirm it say beyond that. */
        parcel?: Readonly<Record<string, unknown>>;
        confirmed?: "whole" | "parts" | "another" | "never" | "elsewhere" | "half";
        /** How many minutes ago it was confirmed. */
        since?: number;
        /** Whether its price is still held, which it is unless this says no. */
        held?: false;
        /** Its request charged it, and stopped before it could close it. */
        charged?: true;
        /** What else the wallet has. */
        more?: readonly WalletFact[];
      }>;
      const digest = (text: string) => createHash("sha256").update(text).digest("hex");
      /** A purchase no request finished, as its seller confirmed it. */
      const purchase = async (id: string, status: string, of: Purchase = {}) => {
        const { mode = "production", minutes = 60, made = 120, claimed, returns, confirmed = "whole", since = 60 } = of;
        const parcel = {
          recordId: "cfr_" + id,
          externalOrderReference: "#" + id,
          version: 1,
          tenantId: "tnt_test",
          mailpiece: "parcel",
          service: "GroundAdvantage",
          amountCents: 463,
          currency: "USD",
          ...of.parcel,
        };
        const seller = "acc_" + id;
        await operation(
          {
            operation_kind: returns ? "purchase-return-label" : "purchase-usps-label",
            seller_account_id: seller,
            provider_mode: mode,
            operation_key: "pop_" + id,
            operation_id: "pop_" + id,
            subject_id: "cfr_" + id,
            target_key: "label",
            key_digest: digest(`channel-postage-package/v1\ncpb_${id}\ncfr_${id}`),
            request_json: returns
              ? { ...parcel, requestedBy: { tenantId: "tnt_seller", userId: "usr_seller" }, ...of.request }
              : { batch: "cpb_" + id, serviceLevel: "GroundAdvantage", ...of.request },
            provider_shipment_id: "shp_" + id,
            status,
            ...of.row,
          },
          minutes,
          claimed,
          made,
        );
        await wallet(id, funds(id), ...(of.more ?? []));
        for (const { db, wallets } of sides) {
          await db.query(
            `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions VALUES ($1,'tnt_test',$2,'resolved','fixture',now())`,
            ["cfr_" + id, seller],
          );
          const orderReferences = ["#" + id];
          const hold = { context, sellerAccountId: seller, operationId: "pop_" + id, orderReferences };
          const funding = createSettlementChannelLabelFunding(wallets, noSpendWait);
          const price = { amountCents: 463, currency: "USD" };
          if (of.held !== false) await funding.reserve({ ...hold, ...price });
          if (of.charged)
            await funding.settle(
              { ...hold, ...price },
              { providerMode: "production", postageAmountCents: 463, postageCurrency: "USD" },
            );
          if (returns || confirmed === "never") continue;
          const type = "fulfillment.channel-postage-batch.confirmed";
          const head = { batch: "cpb_" + id, recordIds: ["cfr_" + id], separate: [], preferences: {} };
          const other = { ...parcel, recordId: "cfr_other", externalOrderReference: "#other" };
          const events =
            confirmed === "another"
              ? [
                  {
                    eventType: type + "-another",
                    payload: { ...head, another: { reason: "second-box" }, packages: [parcel] },
                  },
                ]
              : confirmed === "parts" || confirmed === "half"
                ? [
                    { eventType: type + "-in-parts", payload: { ...head, parts: 3, packages: [other] } },
                    ...[2, 1].slice(confirmed === "half" ? 1 : 0).map((part) => ({
                      eventType: type + "-part",
                      payload: {
                        batch: head.batch,
                        part,
                        recordIds: [],
                        separate: [],
                        packages: part === 2 ? [parcel] : [],
                      },
                    })),
                  ]
                : [{ eventType: type, payload: { ...head, packages: [other, parcel] } }];
          await createPostgresEventStore({ pool: db }).appendToStream({
            streamId: "fulfillment.channel-postage-batch-cpb_" + id,
            expectedVersion: 0,
            context: {
              tenantId: "tnt_seller",
              audit: {
                performedByUserId: "usr_seller",
                forAccountId: confirmed === "elsewhere" ? "acc_other" : seller,
              },
            } as unknown as EventStoreContext,
            events: events as never,
          });
          await db.query("UPDATE event_store_events SET occurred_at=now()-$2*interval '1 minute' WHERE stream_id=$1", [
            "fulfillment.channel-postage-batch-cpb_" + id,
            since,
          ]);
        }
      };
      /** Purchases nobody touched for a while. */
      const rest = async (minutes: number, ...ids: string[]) => {
        for (const [i, id] of ids.entries())
          for (const { db } of sides)
            await db.query(
              "UPDATE fulfillment_postage_label_operations SET updated_at=now()-$2*interval '1 minute' WHERE operation_id=$1",
              ["pop_" + id, minutes - i],
            );
      };

      async function parity() {
        const kept = await facts(wallets);
        expect(kept).toEqual(await facts(otherWallets));
        for (const fact of kept)
          expect(fact).toMatchObject({ minted: true, one_time: true, recent: true, timed: true });
        expect(await heads(wallets)).toEqual(await heads(otherWallets));
        expect(await operations(native)).toEqual(await operations(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await counts(wallets)).toEqual(await counts(otherWallets));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      /** What the native job moved since the last look: each operation's status, then the wallet facts. */
      const standing = new Map<string, string>();
      const seen = new Set<string>();
      const news = async () => {
        const moved: string[] = [];
        for (const { id, stands } of await all(
          native,
          `SELECT ${named} AS id,status||COALESCE('/'||closed_reason,'') AS stands FROM fulfillment_postage_label_operations ORDER BY 1`,
        )) {
          const [name, now] = [String(id), String(stands)];
          if (standing.has(name) ? standing.get(name) !== now : name.startsWith("void:")) moved.push(name + "+" + now);
          standing.set(name, now);
        }
        for (const { id, stream_id, event_type } of await all(
          wallets,
          "SELECT event_id AS id,stream_id,event_type FROM event_store_events WHERE tenant_id<>'tnt_test' ORDER BY global_position",
        )) {
          if (seen.has(String(id))) continue;
          seen.add(String(id));
          const [account, what] = [String(stream_id).replace("settlement.wallet-", ""), String(event_type)];
          moved.push(account + "+" + what.replace("settlement.wallet.", ""));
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
        // The native job and the incumbent's over the same voids. The incumbent follows four at once, so only
        // which requests they send can agree, not their order.
        const both = async (tag: string, mode: Mode, which: Job = "voids") => {
          await news();
          running = ours;
          const ran = await probe(mode, intervalMs, true, which);
          const asked = easypost.asked();
          running = theirs;
          const counted = await incumbent(mode, theirs, which);
          expect(easypost.asked().sort(), tag).toEqual([...asked].sort());
          note(tag, ran, counted, asked.join(", "), await news());
          await parity();
        };
        const again = async (tag: string, mode: Mode, which?: Job) => {
          await comeDue();
          await both(tag, mode, which);
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe("test")));
        await both("a-empty", "test");
        await both("a-again", "test");
        note("a-shorter", await probe("test", 60_000));
        await parity();
        console.info("a: schedule");

        // Test labels, by what the carrier says and how each void stands.
        await voids("plain", { minutes: 90, combined: ["reserved", "effect-applied", "failed-safe", "elsewhere"] });
        await voids("known", { minutes: 89 });
        await voids("refused", { minutes: 88, combined: ["reserved"] });
        await voids("cannot", { minutes: 87 });
        await voids("twice", { minutes: 86 });
        await voids("down", { minutes: 85 });
        await voids("hung", { minutes: 84 });
        await voids("silent", { minutes: 83 });
        await voids("held", { minutes: 82, claimed: 5 });
        await voids("lapsed", { minutes: 81, claimed: -5 });
        await voids("answered", { minutes: 400, status: "provider-succeeded" });
        await voids("undecided", { minutes: 300, status: "provider-succeeded" });
        await voids("recent", { minutes: 4 });
        await voids("real", { mode: "production", minutes: 3 });
        // A shipment's own void is another job's.
        const own = { subject_kind: "shipment", subject_id: "shp_own", seller_account_id: "acc_own" };
        await operation(
          {
            ...own,
            operation_key: "vop_own",
            operation_id: "vop_own",
            operation_kind: "void-label",
            target_key: "void",
            provider_mode: "test",
            status: "reserved",
            request_json: {},
          },
          60,
        );
        const none = (id: string) => refund(id, null);
        easypost.says({
          ...refunds("plain"),
          ...refunded("known"),
          "GET shp_refused": [refund("refused", "rejected")],
          "GET shp_cannot": [none("cannot"), none("cannot")],
          "POST shp_cannot/refund": [{ status: 422, body: refusal }],
          "GET shp_twice": [none("twice"), refund("twice", "submitted")],
          "POST shp_twice/refund": [{ status: 422, body: refusal }],
          "GET shp_down": [{ status: 500, body: refusal }],
          "GET shp_hung": [{ hangsUp: true }],
          "GET shp_silent": [none("silent")],
          "POST shp_silent/refund": [none("silent")],
          "GET shp_lapsed": [refund("lapsed", "submitted")],
          "GET shp_answered": [refund("answered", "submitted")],
        });
        await both("b-not-yet", "test");
        await again("b-voids", "test");
        // One that failed is looked at again after five minutes.
        await again("b-none", "test");
        await age(60, "down", "hung", "silent");
        easypost.says({ ...refunds("down"), ...refunds("hung"), "GET shp_silent": [refund("silent", "submitted")] });
        await again("b-retried", "test");
        console.info("b: test labels");

        // Real labels, whose postage goes back once the carrier has refunded it.
        const real = { mode: "production" } as const;
        await age(90, "real");
        await pays("real");
        await voids("asked", { ...real, minutes: 80, combined: ["effect-applied"] });
        await pays("asked");
        await voids("late", { ...real, minutes: 400, status: "provider-succeeded" });
        await pays("late");
        await voids("still", { ...real, minutes: 399, status: "provider-succeeded" });
        await pays("still");
        await voids("denied", { ...real, minutes: 398, status: "provider-succeeded" });
        await pays("denied");
        // One it refuses can still be used, unless the seller agreed to lose its postage.
        await voids("kept", { ...real, minutes: 75, combined: ["effect-applied"] });
        await pays("kept");
        await voids("lost", {
          ...real,
          minutes: 74,
          combined: ["reserved"],
          request: { withoutRefund: true },
        });
        await pays("lost");
        await voids("free", { ...real, minutes: 79 });
        await wallet("free", funds("free"));
        await voids("walletless", { ...real, minutes: 78 });
        await voids("returned", { ...real, minutes: 77 });
        await wallet(
          "returned",
          funds("returned"),
          charge("returned"),
          entry("returned", "led_channel_label_refund_pop_returned", "credit", "4.63"),
        );
        await voids("debt", { ...real, minutes: 76 });
        await wallet("debt", charge("debt"), {
          eventType: "settlement.wallet.negative-balance-entered",
          payload: { accountId: "acc_debt", balanceAmount: "-4.63", enteredAt: at },
        });
        easypost.says({
          ...refunded("real"),
          ...refunds("asked"),
          ...refunded("late"),
          "GET shp_still": [refund("still", "submitted")],
          "GET shp_denied": [refund("denied", "rejected")],
          "GET shp_kept": [refund("kept", "rejected")],
          "GET shp_lost": [refund("lost", "rejected")],
          ...refunded("free"),
          ...refunded("walletless"),
          ...refunded("returned"),
          ...refunded("debt"),
        });
        await again("c-real", "production");
        await again("c-none", "production");
        await age(400, "asked", "still");
        easypost.says({ ...refunded("asked"), ...refunded("still") });
        await again("c-refunded", "production");
        // A label uses money the seller added by card first, and its refund gives that part back to it.
        await voids("topped", real);
        await pays("topped", added("topped", "3.00"));
        easypost.says(refunded("topped"));
        await again("c-topped", "production");
        const prepaidPortions = [{ fundingId: "wfp_topped", amount: "3.00" }];
        const returned = { ledgerEntryId: "led_channel_label_refund_pop_topped", amount: "4.63", prepaidPortions };
        expect((await facts(wallets)).map(({ payload }) => payload)).toContainEqual(expect.objectContaining(returned));
        console.info("c: real labels");

        // The wallets cannot be read: the label is given up all the same, and its postage follows later.
        await voids("unpaid", real);
        await pays("unpaid");
        easypost.says(refunded("unpaid"));
        for (const { wallets } of sides) await wallets.query("ALTER TABLE event_store_events RENAME TO gone");
        const unpaid = async (tag: string, named: boolean) => {
          await comeDue();
          const ran = await probe("production", intervalMs, named);
          const asked = easypost.asked().join(", ");
          note(tag, ran, await incumbent("production", theirs), asked);
          expect(easypost.asked().join(", ")).toBe(asked);
          expect(await operations(native)).toEqual(await operations(inc));
        };
        await unpaid("d-no-wallets", true);
        // Nor by a host that did not name them.
        await age(400, "unpaid");
        await unpaid("d-unnamed", false);
        for (const { wallets } of sides) await wallets.query("ALTER TABLE gone RENAME TO event_store_events");
        await parity();
        await age(400, "unpaid");
        await again("d-paid", "production");
        console.info("d: wallets");

        // A claim that lapsed while the carrier answered records nothing, and the next pass reads the same answer.
        await voids("slow");
        const slow = {
          ...refund("slow", "submitted"),
          first: async () => {
            await running.db.query(
              "UPDATE fulfillment_postage_label_operations SET claim_expires_at=now()-interval '1 minute' WHERE operation_id='vop_slow'",
            );
          },
        };
        easypost.says({ "GET shp_slow": [slow] });
        await again("e-lapsed", "test");
        await age(60, "slow");
        easypost.says({ "GET shp_slow": [refund("slow", "submitted")] });
        await again("e-again", "test");
        console.info("e: a lapsed claim");

        // Where they differ, only the native job is asked: an answer it cannot make out asks for no refund, and
        // a request it cannot make out asks nothing.
        await voids("odd");
        await voids("blank", { minutes: 59, request: { recordIds: [] } });
        easypost.says({ "GET shp_odd": [{ body: "<html>" }], ...refunds("blank") });
        await comeDue();
        note("f-unreadable", await probe("test"), easypost.asked().join(", "));
        for (const { db } of sides)
          await db.query(
            `UPDATE fulfillment_postage_label_operations SET request_json=jsonb_set(request_json,'{recordIds}','["cfr_blank"]'),lifecycle_generation=1
              WHERE operation_id='vop_blank'`,
          );
        await inc.query(
          "UPDATE fulfillment_postage_label_operations SET lifecycle_generation=1 WHERE operation_id='vop_odd'",
        );
        await otherControl.query("UPDATE platform_scheduled_runners SET last_completed_at=now()");
        await age(60, "odd", "blank");
        easypost.says({ ...refunds("odd"), ...refunds("blank") });
        await again("f-readable", "test");
        console.info("f: what the incumbent takes otherwise");

        // Neither job gets far without the operations, and nothing is asked.
        await voids("last");
        easypost.says(refunds("last"));
        const table = "fulfillment_postage_label_operations";
        for (const { db } of sides) await db.query(`ALTER TABLE ${table} RENAME TO gone`);
        await comeDue();
        note("g-no-operations", await probe("test"), await incumbent("test", theirs), easypost.asked().length);
        for (const { db } of sides) await db.query(`ALTER TABLE gone RENAME TO ${table}`);
        await again("g-back", "test");
        console.info("g: refused reads");

        // Both workers know the job during a handover, and one runs each interval.
        await voids("first");
        easypost.says(refunds("first"));
        await comeDue();
        note("h-native", await probe("test"));
        note("h-incumbent-waits", await incumbent("test", ours));
        easypost.asked();
        await incumbent("test", theirs);
        await parity();
        await voids("second");
        easypost.says(refunds("second"));
        await comeDue();
        note("h-incumbent", await incumbent("test", ours));
        note("h-native-waits", await probe("test"));
        easypost.asked();
        await incumbent("test", theirs);
        await parity();
        console.info("h: handover and handback");

        // A shipment's label whose refund the carrier took and never decided, as far as anybody told us.
        const minute = (at: number) => `2026-06-01T00:0${at}:00.000Z`;
        const party = {
          name: "Name",
          line1: "1 Main",
          city: "Austin",
          state: "TX",
          postalCode: "78701",
          country: "US",
        };
        type Accepted = Readonly<{ mode?: Mode; kind?: string; bound?: boolean; tenant?: null; refund?: null }>;
        const accepted = async (id: string, days: number, more: Accepted = {}) => {
          const mode = more.mode ?? "test";
          for (const { db, services } of sides) {
            for (const command of [
              {
                type: "CreateShipment",
                shipmentId: "shp_" + id,
                orderId: "ord_" + id,
                buyerAccountId: "acc_buyer",
                sellerAccountId: "acc_seller",
                shippingOption: "standard",
                shippingDestinationSnapshot: party,
                shippingOriginSnapshot: party,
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
                createdAt: minute(1),
              },
              { type: "StartShipmentPacking", startedAt: minute(2) },
              { type: "ConfirmShipmentPackingLine", lineId: "spl_" + id, confirmedAt: minute(3) },
              { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: minute(4) },
              {
                type: "AttachShipmentLabel",
                shippingMethod: "standard",
                carrierName: "USPS",
                labelReference: "pl_" + id,
                trackingIdentifier: "track_" + id,
                postageProviderLabelId: "pl_" + id,
                postageProviderShipmentId: "shp_" + id,
                postageAmountCents: 463,
                postageCurrency: "USD",
                attachedAt: minute(5),
              },
              {
                type: "VoidShipmentLabel",
                postageProviderLabelId: "pl_" + id,
                refundStatus: "submitted",
                refundReference: "shp_" + id,
                voidedAt: minute(6),
              },
            ])
              await services("test").shipments.commandHandler({
                streamId: "fulfillment.shipment-shp_" + id,
                context,
                command: command as never,
              });
            if (more.bound !== false)
              await db.query(
                `INSERT INTO fulfillment_shipment_tenant_resolutions (shipment_id,tenant_id,seller_account_id,status,reason_code,resolved_at)
                  VALUES ($1,'tnt_test','acc_seller','resolved','authoritative-history',now()-interval '1 day')`,
                ["shp_" + id],
              );
          }
          await operation(
            {
              operation_key: "vop_" + id,
              operation_id: "vop_" + id,
              operation_kind: more.kind ?? "void-label",
              target_key: "void_" + id,
              provider_idempotency_key: "vop_" + id,
              subject_kind: "shipment",
              subject_id: "shp_" + id,
              seller_account_id: more.tenant === null ? null : "acc_seller",
              ...(more.tenant === null ? { tenant_id: null } : {}),
              provider_mode: mode,
              status: "effect-applied",
              request_json: JSON.stringify({
                providerShipmentId: "shp_" + id,
                providerLabelId: "pl_" + id,
                trackingIdentifier: "track_" + id,
              }),
              provider_result_json:
                more.refund === null
                  ? null
                  : JSON.stringify({ refundStatus: "submitted", refundReference: "shp_" + id }),
            },
            days * 24 * 60,
            undefined,
            days * 24 * 60,
          );
          await aged(id, days);
        };
        /** As if it had been accepted this many days ago, and last asked about a day ago. */
        const aged = async (id: string, days: number) => {
          for (const { db } of sides)
            await db.query(
              `UPDATE fulfillment_postage_label_operations SET completed_at=now()-$2*interval '1 day',
                  claim_expires_at=CASE WHEN claim_token IS NOT NULL THEN now()-interval '1 second' END WHERE operation_id=$1`,
              ["vop_" + id, days],
            );
        };
        const looks = async (tag: string) => {
          await again(tag, "test");
          const found = await decisions(native);
          expect(found).toEqual(await decisions(inc));
          for (const one of found)
            expect(one).toMatchObject({ same_id: true, same_time: true, occurred: true, hashed: true });
          expect(await shipmentFacts(native)).toEqual(await shipmentFacts(inc));
        };
        easypost.asked();
        await accepted("young", 2);
        await accepted("gone", 40);
        await accepted("gone2", 39, { kind: "orphan-label-void", refund: null });
        await accepted("nobody", 38, { tenant: null });
        await accepted("denied2", 37);
        await accepted("old", 36);
        await accepted("nothing2", 35);
        await accepted("else", 34, { mode: "production" });
        await accepted("else2", 20, { mode: "production" });
        await accepted("slow3", 5);
        await accepted("early", 4);
        // The carrier's own message comes while the look for it is under way.
        const webhook = async () => {
          const event = {
            providerEventId: "evt_early",
            providerName: "easypost",
            providerMode: "test",
            eventKind: "refund-status",
            providerObjectReference: "shp_early",
            providerShipmentId: "shp_early",
            trackingIdentifier: "track_early",
            status: "refunded",
            occurredAt: minute(9),
            payload: {},
          };
          const { shipments } = fulfillmentModule.createServices(createProjectionAwarePool(running.db), {
            postageWebhookGateway: { processPostageProviderWebhook: async () => event },
          } as never) as FulfillmentServices;
          expect((await shipments.processPostageProviderWebhook({} as never, context)).processingResult).toBe(
            "refund-refunded",
          );
        };
        easypost.says({
          ...refunded("gone"),
          ...refunded("gone2"),
          ...refunded("nobody"),
          "GET shp_denied2": [refund("denied2", "rejected")],
          "GET shp_old": [refund("old", "submitted")],
          "GET shp_nothing2": [refund("nothing2", null)],
          "GET shp_slow3": [refund("slow3", "submitted")],
          "GET shp_early": [{ ...refund("early", "refunded"), first: webhook }],
        });
        await looks("u-looked");
        await looks("u-once-a-day");
        for (const id of ["gone", "nobody", "denied2", "early"]) await aged(id, 41);
        await looks("u-decided");

        // A decision that no shipment can take, and a carrier that does not answer three times.
        await accepted("unbound", 50, { bound: false, tenant: null });
        for (const [i, id] of ["down1", "down2", "after"].entries()) await accepted(id, 49 - i);
        easypost.says({
          ...refunded("unbound"),
          "GET shp_down1": [{ status: 500, body: refusal }],
          "GET shp_down2": [{ body: "<html>" }],
          ...refunded("after"),
        });
        await looks("u-failed");
        await looks("u-after");

        // No more than twenty are asked about in one pass.
        for (let i = 10; i < 31; i++) await accepted("many" + i, 10);
        easypost.says(
          Object.fromEntries(
            Array.from({ length: 21 }, (_, i) => ["GET shp_many" + (i + 10), [refund("many" + (i + 10), "submitted")]]),
          ),
        );
        await looks("u-twenty");
        await looks("u-last");
        console.info("u: refunds the carrier never told us about");

        // Purchases whose label is stored are charged once, with what their hold reserved.
        const finishes = (tag: string, mode: Mode = "production") => again(tag, mode, "purchases");
        const bought = "provider-succeeded";
        const gone = { closed_reason: "rate-changed" };
        const labelled = (id: string, more?: Record<string, unknown>) => ({
          row: { provider_result_json: label(id, more) },
        });
        easypost.asked();
        await both("p-empty", "production", "purchases");
        await purchase("paid", bought, { ...labelled("paid"), minutes: 90 });
        await purchase("unheld", bought, { ...labelled("unheld"), minutes: 89, held: false });
        await purchase("priced", bought, { ...labelled("priced", { postageAmountCents: null }), minutes: 88 });
        await purchase("parts", bought, { ...labelled("parts"), minutes: 87, confirmed: "parts" });
        // One was charged before its purchase could be closed, and one is held from money added by card too.
        await purchase("charged", bought, { ...labelled("charged"), minutes: 87, charged: true });
        await purchase("added", bought, { ...labelled("added"), minutes: 86, more: [added("added", "3.00")] });
        const others = [{ recordId: "cfr_more", externalOrderReference: "#more", version: 1 }];
        await purchase("packed", bought, { ...labelled("packed"), minutes: 86, parcel: { others } });
        await purchase("returned2", bought, { ...labelled("returned2"), minutes: 85, returns: true });
        await purchase("taken", bought, { ...labelled("taken"), minutes: 84, claimed: 5 });
        await purchase("early", bought, { ...labelled("early"), minutes: 4 });
        await purchase("tested", bought, { ...labelled("tested", { providerMode: "test" }), mode: "test" });
        await purchase("mixed", bought, { ...labelled("mixed", { providerMode: "test" }), minutes: 83 });
        await purchase("ended", bought, { ...labelled("ended", { providerMode: "test" }), mode: "test", held: false });
        // Those it cannot finish go behind the others.
        await purchase("blank2", bought, { minutes: 80 });
        await purchase("never", bought, { ...labelled("never"), minutes: 79, confirmed: "never" });
        await purchase("else", bought, { ...labelled("else"), minutes: 78, confirmed: "elsewhere" });
        await purchase("half", bought, { ...labelled("half"), minutes: 77, confirmed: "half" });
        await purchase("misnamed", bought, {
          minutes: 76,
          row: { provider_result_json: label("misnamed"), key_digest: digest("another") },
        });
        await purchase("foreign", bought, { ...labelled("foreign", { postageCurrency: "CAD" }), minutes: 75 });
        await finishes("p-bought");
        await finishes("p-none");
        await finishes("p-tests", "test");
        console.info("p: bought labels");

        // Of the others the carrier is asked once, on the shipment each was buying.
        await purchase("found", "ambiguous", { minutes: 90 });
        await purchase("letter", "ambiguous", { minutes: 89, parcel: { mailpiece: "letter" } });
        await purchase("lapsed2", "invoking", { minutes: 88, claimed: -6 });
        await purchase("asking", "invoking", { minutes: 87, claimed: -4 });
        await purchase("back", "ambiguous", { minutes: 86 });
        await purchase("nothing", "ambiguous", { minutes: 85 });
        await purchase("deciding", "ambiguous", { minutes: 84 });
        await purchase("lost2", "ambiguous", { minutes: 400, made: 3000 });
        await purchase("stuck", "ambiguous", { minutes: 399, made: 3000 });
        await purchase("refusing", "ambiguous", { minutes: 83 });
        await purchase("nameless", "ambiguous", { minutes: 82, row: { provider_shipment_id: null } });
        await purchase("broken", "ambiguous", { minutes: 81 });
        await purchase("insured", "ambiguous", { minutes: 80, request: { insuranceAmount: "150.00" } });
        await purchase("uninsured", "ambiguous", { minutes: 79, request: { insuranceAmount: "50.00" } });
        await purchase("paidback", "ambiguous", { minutes: 78, request: { insuranceAmount: "50.00" } });
        await purchase("sentback", "ambiguous", { minutes: 77, returns: true });
        const unsold = (id: string): Reply => ({ body: { id: "shp_" + id, mode: "production", postage_label: null } });
        easypost.says({
          "GET shp_found": [sold("found", { tracker: { public_url: "https://track.easypost.com/abc" } })],
          "GET shp_letter": [sold("letter")],
          "GET shp_lapsed2": [sold("lapsed2", { tracking_code: "" })],
          "GET shp_back": [sold("back", { refund_status: "refunded" })],
          "GET shp_nothing": [unsold("nothing")],
          "GET shp_deciding": [sold("deciding", { refund_status: "submitted" })],
          "GET shp_lost2": [unsold("lost2")],
          "GET shp_stuck": [sold("stuck", { refund_status: "submitted" })],
          "GET shp_refusing": [sold("refusing", { refund_status: "rejected" })],
          "GET shp_broken": [{ status: 500, body: refusal }],
          "GET shp_insured": [sold("insured", { insurance: "150.00" })],
          "GET shp_uninsured": [sold("uninsured"), refund("uninsured", null)],
          "POST shp_uninsured/refund": [refund("uninsured", "submitted")],
          "GET shp_paidback": [sold("paidback", { refund_status: "refunded" })],
          "GET shp_sentback": [sold("sentback")],
        });
        await finishes("q-asked");
        await rest(60, "nothing", "deciding", "broken");
        easypost.says({
          "GET shp_nothing": [sold("nothing")],
          "GET shp_deciding": [sold("deciding", { refund_status: "refunded" })],
          "GET shp_broken": [sold("nobody")],
        });
        await finishes("q-later");
        // The other job follows the void of the label that was given back.
        for (const { db } of sides)
          await db.query(
            "UPDATE fulfillment_postage_label_operations SET updated_at=now()-interval '7 hours' WHERE target_key='void:pop_uninsured'",
          );
        easypost.says(refunded("uninsured"));
        await again("q-voided", "production");
        console.info("q: labels of unknown purchases");

        // One that began to close only finishes closing, and one nobody started closes once it is too old.
        await purchase("closing", "reserved", { row: gone, minutes: 90 });
        await purchase("unpaid2", "reserved", { row: gone, minutes: 89, held: false });
        const second = { confirmed: "another", request: { another: { reason: "second-box" } } } as const;
        await purchase("another", "reserved", { ...second, minutes: 88 });
        await purchase("newer", "reserved", { ...second, minutes: 87, since: 5 });
        await purchase("unasked", "reserved", { minutes: 86 });
        await purchase("dropped", "reserved", { minutes: 85, returns: true });
        await purchase("young", "reserved", { minutes: 10, made: 12, returns: true });
        await finishes("r-closed");
        console.info("r: purchases that buy nothing");

        // Without the wallets nothing is charged or closed, and the next pass finishes it.
        await purchase("owing", bought, { ...labelled("owing"), minutes: 90 });
        await purchase("freed", "reserved", { row: gone, minutes: 89 });
        // A label that is given back is asked back all the same.
        await purchase("unsure", "ambiguous", { minutes: 91, request: { insuranceAmount: "50.00" } });
        easypost.says({
          "GET shp_unsure": [sold("unsure"), refund("unsure", null)],
          "POST shp_unsure/refund": [refund("unsure", "submitted")],
        });
        for (const { wallets } of sides) await wallets.query("ALTER TABLE event_store_events RENAME TO gone");
        await comeDue();
        const unpaidFor = await probe("production", intervalMs, true, "purchases");
        const asked = easypost.asked().join(", ");
        note("s-no-wallets", unpaidFor, await incumbent("production", theirs, "purchases"), asked);
        expect(easypost.asked().join(", ")).toBe(asked);
        for (const { wallets } of sides) await wallets.query("ALTER TABLE gone RENAME TO event_store_events");
        await parity();
        await rest(60, "owing", "freed", "unsure");
        await finishes("s-paid");

        // A claim that lapsed while the carrier answered records nothing.
        await purchase("slow2", "ambiguous");
        const lapses = async () => {
          await running.db.query(
            "UPDATE fulfillment_postage_label_operations SET claim_expires_at=now()-interval '1 minute' WHERE operation_id='pop_slow2'",
          );
        };
        easypost.says({ "GET shp_slow2": [{ ...sold("slow2"), first: lapses }] });
        await finishes("s-lapsed");
        await rest(60, "slow2");
        easypost.says({ "GET shp_slow2": [sold("slow2")] });
        await finishes("s-again");
        console.info("s: wallets and claims");

        // Both workers know this job too during a handover.
        await purchase("last2", bought, labelled("last2"));
        await comeDue();
        note("t-incumbent", await incumbent("production", ours, "purchases"));
        note("t-native-waits", await probe("production", intervalMs, true, "purchases"));
        await incumbent("production", theirs, "purchases");
        await parity();
        await purchase("last3", bought, labelled("last3"));
        await comeDue();
        note("t-native", await probe("production", intervalMs, true, "purchases"));
        note("t-incumbent-waits", await incumbent("production", ours, "purchases"));
        await incumbent("production", theirs, "purchases");
        await parity();
        console.info("t: handover and handback of the purchases");

        // Money added by card waits before a label can use it. What a hold set aside is spent as it was;
        // the rest, or all of it once the hold is gone, comes from earnings before it comes from what waits.
        const today = new Date().toISOString();
        await purchase("waiting", bought, {
          ...labelled("waiting"),
          minutes: 91,
          held: false,
          more: [added("waiting", "50.00", today)],
        });
        await purchase("waited", bought, {
          ...labelled("waited"),
          minutes: 90,
          held: false,
          more: [added("waited", "3.00")],
        });
        await purchase("dearer", bought, {
          ...labelled("dearer", { postageAmountCents: 600 }),
          minutes: 89,
          more: [added("dearer", "50.00", today)],
        });
        await finishes("u-waits");
        const charged = async (id: string) => {
          const { rows } = await wallets.query<{ amount: string; portions: unknown }>(
            `SELECT payload->>'amount' AS amount,payload->'prepaidPortions' AS portions FROM event_store_events
              WHERE stream_id=$1 AND payload->>'ledgerEntryId'=$2`,
            ["settlement.wallet-acc_" + id, "led_channel_label_pop_" + id],
          );
          return rows[0];
        };
        expect((await charged("waiting"))?.portions ?? []).toEqual([]);
        expect(await charged("waited")).toEqual({
          amount: "4.63",
          portions: [{ fundingId: "wfp_waited", amount: "3.00" }],
        });
        expect(await charged("dearer")).toEqual({
          amount: "6.00",
          portions: [{ fundingId: "wfp_dearer", amount: "4.63" }],
        });
        console.info("u: added money that waits");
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

// What the native job read as due, was done with and closed, and why it could not settle each other void; what the
// incumbent read and could not settle and, after a plus, how many refunds of shipments' labels it looked at, settled,
// left waiting and failed with; what each asked EasyPost; and what the native one changed.
const RECEIPTS = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | 0 0 |  | ",
  "a-again=not due | not due |  | ",
  "a-shorter=not due",
  "b-not-yet=not due | not due |  | ",
  "b-voids=ran 11 8 7 down:carrier-refused-500 hung:carrier-unreachable silent:carrier-unreadable | 11 3 | GET shp_answered, GET shp_plain, POST shp_plain/refund, GET shp_known, GET shp_refused, GET shp_cannot, POST shp_cannot/refund, GET shp_cannot, GET shp_twice, POST shp_twice/refund, GET shp_twice, GET shp_down, GET shp_hung, GET shp_silent, POST shp_silent/refund, GET shp_lapsed | pop_cannot+failed-safe/label-voided pop_known+failed-safe/label-voided pop_lapsed+failed-safe/label-voided pop_plain+failed-safe/label-voided pop_plain_0+failed-safe/label-voided pop_plain_1+failed-safe/label-voided pop_refused+failed-safe/label-voided pop_refused_0+failed-safe/label-voided pop_twice+failed-safe/label-voided vop_answered+effect-applied vop_cannot+failed-safe/provider-refund-rejected vop_known+effect-applied vop_lapsed+effect-applied vop_plain+effect-applied vop_refused+failed-safe/provider-refund-rejected vop_twice+effect-applied",
  "b-none=ran 1 1 0 | 1 0 |  | ",
  "b-retried=ran 4 4 3 | 4 0 | GET shp_down, POST shp_down/refund, GET shp_hung, POST shp_hung/refund, GET shp_silent | pop_down+failed-safe/label-voided pop_hung+failed-safe/label-voided pop_silent+failed-safe/label-voided vop_down+effect-applied vop_hung+effect-applied vop_silent+effect-applied",
  "c-real=ran 11 11 9 | 11 0 | GET shp_late, GET shp_still, GET shp_denied, GET shp_real, GET shp_asked, POST shp_asked/refund, GET shp_free, GET shp_walletless, GET shp_returned, GET shp_debt, GET shp_kept, GET shp_lost | pop_asked+failed-safe/label-voided pop_asked_0+failed-safe/label-voided pop_debt+failed-safe/label-voided pop_free+failed-safe/label-voided pop_lost+failed-safe/label-voided pop_lost_0+failed-safe/label-voided pop_real+failed-safe/label-voided pop_returned+failed-safe/label-voided pop_walletless+failed-safe/label-voided vop_asked+provider-succeeded vop_debt+effect-applied vop_denied+failed-safe/provider-refund-rejected vop_free+effect-applied vop_kept+failed-safe/provider-refund-rejected vop_late+effect-applied vop_lost+failed-safe/provider-refund-rejected vop_real+effect-applied vop_returned+effect-applied vop_walletless+effect-applied acc_late+ledger-entry-posted acc_real+ledger-entry-posted acc_debt+ledger-entry-posted acc_debt+negative-balance-recovered",
  "c-none=ran 0 0 0 | 0 0 |  | ",
  "c-refunded=ran 2 2 2 | 2 0 | GET shp_asked, GET shp_still | vop_asked+effect-applied vop_still+effect-applied acc_asked+ledger-entry-posted acc_still+ledger-entry-posted",
  "c-topped=ran 1 1 1 | 1 0 | GET shp_topped | pop_topped+failed-safe/label-voided vop_topped+effect-applied acc_topped+ledger-entry-posted",
  "d-no-wallets=ran 1 0 0 unpaid:wallet-unavailable | 1 1 | GET shp_unpaid",
  "d-unnamed=ran 1 0 0 unpaid:wallet-unavailable | 1 1 | GET shp_unpaid",
  "d-paid=ran 1 1 1 | 1 0 | GET shp_unpaid | vop_unpaid+effect-applied acc_unpaid+ledger-entry-posted",
  "e-lapsed=ran 2 2 0 | 2 0 | GET shp_slow | ",
  "e-again=ran 2 2 1 | 2 0 | GET shp_slow | pop_slow+failed-safe/label-voided vop_slow+effect-applied",
  "f-unreadable=ran 3 1 0 odd:carrier-unreadable blank:request-unreadable | GET shp_odd",
  "f-readable=ran 3 3 2 | 3 0 | GET shp_odd, POST shp_odd/refund, GET shp_blank, POST shp_blank/refund | pop_blank+failed-safe/label-voided pop_odd+failed-safe/label-voided vop_blank+effect-applied vop_odd+effect-applied",
  "g-no-operations=database refused | failed | 0",
  "g-back=ran 2 2 1 | 2 0 | GET shp_last, POST shp_last/refund | pop_last+failed-safe/label-voided vop_last+effect-applied",
  "h-native=ran 2 2 1",
  "h-incumbent-waits=not due",
  "h-incumbent=2 0",
  "h-native-waits=not due",
  "u-looked=ran 11 8 5 old:undecided nothing2:no-refund-at-carrier else:other-postage-account | 1 0 + 10 5 5 0 vop_else:other-postage-account vop_nothing2:no-refund-at-carrier vop_old:undecided | GET shp_gone, GET shp_gone2, GET shp_nobody, GET shp_denied2, GET shp_old, GET shp_nothing2, GET shp_slow3, GET shp_early | vop_denied2+failed-safe/provider-refund-rejected",
  "u-once-a-day=ran 1 1 0 | 1 0 |  | ",
  "u-decided=ran 1 1 0 | 1 0 |  | ",
  "u-failed=ran 4 1 0 unbound:unmatched down1:carrier-refused-500 down2:carrier-unreadable | 1 0 + 3 0 0 3 vop_down1:failed:postage_provider_error vop_down2:failed:postage_provider_error vop_unbound:not-applied:unmatched | GET shp_unbound, GET shp_down1, GET shp_down2 | ",
  "u-after=ran 2 2 1 | 1 0 + 1 1 0 0 | GET shp_after | ",
  "u-twenty=ran 21 21 0 | 1 0 + 20 0 20 0 | GET shp_many10, GET shp_many11, GET shp_many12, GET shp_many13, GET shp_many14, GET shp_many15, GET shp_many16, GET shp_many17, GET shp_many18, GET shp_many19, GET shp_many20, GET shp_many21, GET shp_many22, GET shp_many23, GET shp_many24, GET shp_many25, GET shp_many26, GET shp_many27, GET shp_many28, GET shp_many29 | ",
  "u-last=ran 2 2 0 | 1 0 + 1 0 1 0 | GET shp_many30 | ",
  "p-empty=ran 0 0 0 | 0 0 0 0 |  | ",
  "p-bought=ran 16 10 9 unheld:charged-after-hold-ended blank2:label-not-recorded never:confirmation-unreadable else:confirmation-unreadable half:confirmation-incomplete misnamed:confirmation-unreadable foreign:wallet-refused | 16 9 1 6 blank2:label-not-recorded else:confirmation-unreadable foreign:error:SettlementDomainError half:error:IncompletePostageConfirmationError misnamed:confirmation-unreadable never:confirmation-unreadable unheld:charged-after-hold-ended |  | pop_added+effect-applied pop_charged+effect-applied pop_mixed+effect-applied pop_packed+effect-applied pop_paid+effect-applied pop_parts+effect-applied pop_priced+effect-applied pop_returned2+effect-applied pop_unheld+effect-applied acc_paid+spend-hold-released acc_paid+ledger-entry-posted acc_returned2+spend-hold-released acc_returned2+ledger-entry-posted acc_unheld+ledger-entry-posted acc_priced+spend-hold-released acc_priced+ledger-entry-posted acc_parts+spend-hold-released acc_parts+ledger-entry-posted acc_added+spend-hold-released acc_added+ledger-entry-posted acc_packed+spend-hold-released acc_packed+ledger-entry-posted acc_mixed+spend-hold-released",
  "p-none=ran 1 1 0 | 1 0 1 0 |  | ",
  "p-tests=ran 2 2 2 | 2 2 0 0 |  | pop_ended+effect-applied pop_tested+effect-applied",
  "q-asked=ran 16 14 9 cfr_uninsured.uninsured:label-uninsured lost2:outcome-unknown stuck:refund-undecided back:label-refunded paidback:label-refunded nameless:carrier-not-askable broken:carrier-refused-500 | 16 9 5 2 back:label-refunded broken:error:postage_provider_error lost2:outcome-unknown nameless:carrier-not-askable paidback:label-refunded stuck:refund-undecided | GET shp_lost2, GET shp_sentback, GET shp_stuck, GET shp_found, GET shp_letter, GET shp_lapsed2, GET shp_back, GET shp_nothing, GET shp_deciding, GET shp_refusing, GET shp_broken, GET shp_insured, GET shp_uninsured, GET shp_uninsured, POST shp_uninsured/refund, GET shp_paidback | pop_back+failed-safe/label-refunded-at-provider pop_found+effect-applied pop_insured+effect-applied pop_lapsed2+effect-applied/invocation-outcome-unknown pop_letter+effect-applied pop_paidback+failed-safe/label-refunded-at-provider pop_refusing+effect-applied pop_sentback+effect-applied pop_uninsured+failed-safe/label-uninsured void:pop_uninsured+provider-succeeded acc_sentback+spend-hold-released acc_sentback+ledger-entry-posted acc_found+spend-hold-released acc_found+ledger-entry-posted acc_letter+spend-hold-released acc_letter+ledger-entry-posted acc_lapsed2+spend-hold-released acc_lapsed2+ledger-entry-posted acc_back+spend-hold-released acc_refusing+spend-hold-released acc_refusing+ledger-entry-posted acc_insured+spend-hold-released acc_insured+ledger-entry-posted acc_uninsured+spend-hold-released acc_paidback+spend-hold-released",
  "q-later=ran 4 3 2 deciding:label-refunded broken:shipment-mismatch | 4 2 1 1 broken:error:postage_provider_error deciding:label-refunded | GET shp_nothing, GET shp_deciding, GET shp_broken | pop_deciding+failed-safe/label-refunded-at-provider pop_nothing+effect-applied acc_nothing+spend-hold-released acc_nothing+ledger-entry-posted acc_deciding+spend-hold-released",
  "q-voided=ran 1 1 1 | 1 0 | GET shp_uninsured | void:pop_uninsured+effect-applied",
  "r-closed=ran 6 6 4 | 6 4 2 0 |  | pop_another+failed-safe/review-expired pop_closing+failed-safe/rate-changed pop_dropped+failed-safe/review-expired pop_unpaid2+failed-safe/rate-changed acc_closing+spend-hold-released acc_dropped+spend-hold-released acc_another+spend-hold-released",
  "s-no-wallets=ran 4 2 0 cfr_unsure.unsure:label-uninsured owing:wallet-unavailable freed:close-unfinished | 4 0 1 3 freed:close-unfinished owing:error:Error unsure:close-unfinished | GET shp_unsure, GET shp_unsure, POST shp_unsure/refund",
  "s-paid=ran 4 4 3 | 4 3 1 0 |  | pop_freed+failed-safe/rate-changed pop_owing+effect-applied pop_unsure+failed-safe/label-uninsured acc_owing+spend-hold-released acc_owing+ledger-entry-posted acc_freed+spend-hold-released acc_unsure+spend-hold-released",
  "s-lapsed=ran 2 2 0 | 2 0 2 0 | GET shp_slow2 | ",
  "s-again=ran 2 2 1 | 2 1 1 0 | GET shp_slow2 | pop_slow2+effect-applied acc_slow2+spend-hold-released acc_slow2+ledger-entry-posted",
  "t-incumbent=2 1 1 0",
  "t-native-waits=not due",
  "t-native=ran 2 2 1",
  "t-incumbent-waits=not due",
  "u-waits=ran 4 4 3 waiting:charged-after-hold-ended waited:charged-after-hold-ended | 4 3 1 0 waited:charged-after-hold-ended waiting:charged-after-hold-ended |  | pop_dearer+effect-applied pop_waited+effect-applied pop_waiting+effect-applied acc_waiting+ledger-entry-posted acc_waited+ledger-entry-posted acc_dearer+spend-hold-released acc_dearer+ledger-entry-posted",
];
