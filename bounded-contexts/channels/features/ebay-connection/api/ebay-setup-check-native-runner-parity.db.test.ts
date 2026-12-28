import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { createChannelConnectionRuntime } from "../../connections/api/runtime";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import type { ChannelOAuthTokenSet } from "../../credentials/domain/contracts";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { parseEbayOAuthConfiguration } from "../domain/configuration";
import { policyTypes, type PolicyType } from "../domain/setup-material";
import {
  ebaySellerSetupReconciliationPolicy,
  type EbaySellerSetupReconciliationAdmission,
} from "../domain/setup-reconciliation";
import { createEbaySellerSetupReconciliationProjector } from "../read-model/setup-reconciliation-projection";
import { startEbayStandIn } from "../tests/ebay-stand-in";
import { choice, location, policy } from "../tests/setup-fixtures";

const name = "channels_ebay_setup_check_runner_parity";
const job = "channels.ebay-seller-setup-reconciliation";
/** How often the native job looks. The incumbent looks whenever its worker comes round to it. */
const intervalMs = 60_000;
const rules = ebaySellerSetupReconciliationPolicy.defaultValue;
const roles = ["ebay_setup_check_target_writer", "ebay_setup_check_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = [
  "ebay_setup_check_native",
  "ebay_setup_check_control",
  "incumbent_channels",
  "incumbent_control",
] as const;
// Made for this run and thrown away with it.
const application = { id: "throwaway-app", secret: randomBytes(24).toString("hex"), ruName: "throwaway-runame" };
const keyring = {
  activeKeyId: "sealed",
  keys: new Map([
    ["sealed", randomBytes(32)],
    [ebaySubjectRootKeyId, randomBytes(32)],
  ]),
};

function configuration() {
  const url = process.env.CHANNELS_EBAY_SETUP_CHECK_RUNNER_URL,
    marker = process.env.CHANNELS_EBAY_SETUP_CHECK_RUNNER_MARKER,
    binary = process.env.CHANNELS_EBAY_SETUP_CHECK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_SETUP_CHECK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_setup_check_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_setup_check_runner_parity$/u.test(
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
    throw new Error("invalid channels ebay setup check runner fixture");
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

/** One runtime's own copy of everything. */
type Side = Readonly<{ db: PgTransactionalPool; control: PgTransactionalPool }>;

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
          [name, "ebay-setup-check-runner-parity:" + marker, roles, major],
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
  const ours: Side = { db: pool("ebay_setup_check_native"), control: pool("ebay_setup_check_control") };
  const theirs: Side = { db: pool("incumbent_channels"), control: pool("incumbent_control") };
  for (const { db, control } of [ours, theirs]) {
    // Channels' whole deployed schema, its migrations included.
    await bootstrapContextDatabase(channels, db);
    await control.query(platformControlPlaneSchemaSql);
  }
  // The lock on a binding and that on the policies need UPDATE. Neither is written.
  await ours.db
    .query(`GRANT SELECT ON channels_connection_credentials,channels_ebay_disconnect_records,channels_ebay_seller_setup,platform_policy_document_history TO ebay_setup_check_target_writer;
        GRANT SELECT,UPDATE ON channels_ebay_seller_bindings,channels_ebay_setup_cycles,platform_policy_documents TO ebay_setup_check_target_writer;
        GRANT SELECT,INSERT ON channel_health_observations,event_store_events TO ebay_setup_check_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_connection_health,channel_connection_attention,event_store_streams TO ebay_setup_check_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_setup_check_target_writer`);
  await ours.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_setup_check_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_setup_check_lease_writer`);
  return { ours, theirs, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Makes the native job's database an exact copy of the incumbent's. */
async function mirror(raw: PgTransactionalPool) {
  const [from, to] = ["incumbent_channels", "ebay_setup_check_native"];
  await withPgTransaction(raw, async (db) => {
    // A copy needs no triggers, and no order among tables that refer to each other.
    await db.query("SET LOCAL session_replication_role = replica");
    const tables = await all(
      db,
      `SELECT c.relname AS name,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns
          FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
          WHERE c.relnamespace=$1::text::regnamespace AND c.relkind='r' GROUP BY c.relname`,
      [from],
    );
    await db.query("TRUNCATE " + tables.map(({ name }) => `${to}."${String(name)}"`).join(","));
    for (const { name, columns } of tables)
      await db.query(
        `INSERT INTO ${to}."${String(name)}" (${String(columns)}) OVERRIDING SYSTEM VALUE SELECT ${String(columns)} FROM ${from}."${String(name)}"`,
      );
    const sequences = await all(
      db,
      "SELECT relname AS name FROM pg_class WHERE relnamespace=$1::text::regnamespace AND relkind='S'",
      [from],
    );
    for (const { name } of sequences)
      await db.query(`SELECT setval('${to}."${String(name)}"',last_value,is_called) FROM ${from}."${String(name)}"`);
  });
}

/** What a seller has at eBay. */
type Shop = Readonly<Record<PolicyType, readonly unknown[]> & { locations: readonly ReturnType<typeof location>[] }>;
const shop: Shop = {
  fulfillment: [policy("fulfillment")],
  payment: [policy("payment")],
  return: [policy("return")],
  locations: [location()],
};
/** What a request is for: one of the lists, or one location by its key. */
type About = keyof Shop | "location";
const absent = { errors: [{ errorId: 25805, domain: "API_INVENTORY", category: "REQUEST" }] };

/** eBay as these jobs know it: it says what a seller has there. */
async function startEbay() {
  let has = shop;
  const ebay = await startEbayStandIn<About>(({ url }) => {
    const type = policyTypes.find((type) => url.pathname === `/sell/account/v1/${type}_policy`);
    if (type) {
      const { [type]: items } = has;
      return [type, { gives: { total: items.length, ...(items.length ? { [`${type}Policies`]: items } : {}) } }];
    }
    const key = /^\/sell\/inventory\/v1\/location\/(.+)$/u.exec(url.pathname)?.[1];
    if (key !== undefined) {
      const one = has.locations.find((item) => item.merchantLocationKey === decodeURIComponent(key));
      return ["location", one ? { gives: one } : { status: 404, gives: absent }];
    }
    if (url.pathname !== "/sell/inventory/v1/location") return undefined;
    const offset = Number(url.searchParams.get("offset"));
    const locations = has.locations.slice(offset, offset + 100);
    const total = has.locations.length;
    const more = offset + locations.length < total ? { next: "https://elsewhere.invalid/" } : {};
    return ["locations", { gives: { total, offset, limit: 100, locations, ...more } }];
  });
  return {
    ...ebay,
    has: (next: Shop) => {
      has = next;
    },
  };
}
type Ebay = Awaited<ReturnType<typeof startEbay>>;

/** What a deployment has: the Connection it has checked, and unless it lacks them an application and a keyring. */
type Host = Readonly<{
  admission: EbaySellerSetupReconciliationAdmission | null;
  application?: false;
  keyring?: false;
}>;

function services({ db }: Side, host: Host = { admission: null }, environment: ChannelEnvironment = "sandbox") {
  const { id, secret, ruName } = application;
  return channels.createServices(createProjectionAwarePool(db), {
    channelSaleRecorder: async () => {
      throw new Error("Unexpected sale authoring");
    },
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration(environment, id, secret, ruName, true),
    channelCredentialKeyring: host.keyring === false ? null : keyring,
    ...(host.admission ? { ebaySellerSetupReconciliationAdmission: host.admission } : {}),
  });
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

/** One run of the incumbent's job. */
async function incumbent(side: Side, host: Host) {
  const runners = channels.workerJobFactories.createChannelsEbaySellerSetupReconciliationRunners({
    services: { channels: services(side, host) },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  try {
    return await leased(side.control, "job:" + job, "setup-incumbent", async () => {
      const { processed } = await runners[0]!.runOnce({} as never);
      return `processed ${processed}`;
    });
  } catch {
    return "failed";
  }
}

// What a store or chance decides. Every other column of every table is compared, but for when a check is due and who has
// it, which `standing` reads.
const decided: Readonly<Record<string, readonly string[]>> = {
  event_store_events: ["event_id", "global_position"],
  channels_ebay_setup_cycles: ["due_at", "lease_id", "lease_until"],
};
/** A statement over each table of the schema, as one. */
async function eachTable(db: PgQueryable, sql: (table: string) => string) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(db, tables.map(({ name }) => sql(String(name))).join(" UNION ALL ") + " ORDER BY 1,2");
}
const rows = (db: PgQueryable) =>
  eachTable(db, (table) => {
    const left = (decided[table] ?? []).map((column) => `'${column}'`).join();
    return `SELECT '${table}' AS name,to_jsonb(t)-ARRAY[${left}]::text[] AS kept FROM "${table}" t`;
  });

/** When each pass of one side began and ended. */
type Pass = readonly [start: number, end: number];
const instant = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u;
/** A value in which each time that a pass wrote is the name of that pass. */
function placed(value: unknown, passes: readonly Pass[]): unknown {
  if (typeof value === "string" && instant.test(value)) {
    const at = Date.parse(value);
    const pass = passes.findIndex(([start, end]) => start <= at && at <= end);
    return pass < 0 ? value : "during pass " + pass;
  }
  if (Array.isArray(value)) return value.map((item) => placed(item, passes));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, placed(item, passes)]));
  return value;
}

/** Everything a side has, in one order. */
async function kept(side: Side, passes: readonly Pass[]) {
  const found = (await rows(side.db)).map((row) => placed(row, passes));
  return found
    .map((row) => [JSON.stringify(row), row] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, row]) => row);
}

const waits: readonly number[] = [...rules.retryBackoffSeconds, rules.cadenceSeconds];
/**
 * How each setup of a Connection stands: which one, which check of it and which attempt, the policy, what the last
 * attempt found, and when another is due.
 */
async function standing(side: Side, connectionId: string) {
  const found = await all(
    side.db,
    `SELECT concat_ws('.',setup_generation,schedule_generation,attempt) AS at,policy_revision,retired,
        eligibility->>'result' AS result,eligibility->>'observedAt' AS observed,due_at,lease_id IS NOT NULL AS held
      FROM channels_ebay_setup_cycles WHERE connection_id=$1 ORDER BY setup_generation`,
    [connectionId],
  );
  return found
    .map(({ at, policy_revision, retired, result, observed, due_at, held }) => {
      const revision = String(policy_revision);
      const due = due_at instanceof Date ? due_at.getTime() : null;
      const when = () => {
        if (retired) return "retired";
        if (due === null) return "never";
        // To the millisecond, as both reckon it from when they looked.
        const wait = (due - Date.parse(String(observed))) / 1000;
        if (waits.includes(wait)) return `again after ${wait} s`;
        return due <= Date.now() ? "due" : "due later";
      };
      return [
        String(at),
        ...(revision === "fallback" ? [] : ["by " + (JSON.parse(revision) as string[]).join(" ")]),
        result ?? "unseen",
        ...(held ? ["held"] : []),
        when(),
      ].join(" ");
    })
    .join("; ");
}

/** When the native job runs again: an interval or at most a minute after its last start, and whether that run completed. */
const schedule = async (db: PgQueryable) => {
  const found = await all(
    db,
    `SELECT next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS interval,
        coalesce(last_completed_at>=last_started_at,false) AS completed FROM platform_scheduled_runners WHERE runner_name=$1`,
    [job],
  );
  return found
    .map((row) => `${row.interval ? "interval" : "other"} ${row.completed ? "completed" : "unfinished"}`)
    .join();
};

type Probe = (host: Host, interval?: number) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  ebay: Ebay,
  work: (probe: Probe, kill: () => void) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-setup-check-runner-"));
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
      const sealing = JSON.stringify({
        activeKeyId: keyring.activeKeyId,
        keys: [...keyring.keys].map(([keyId, bytes]) => ({ keyId, keyBase64: bytes.toString("base64") })),
      });
      let running: ChildProcess | undefined;
      const probe: Probe = async (host, interval = intervalMs) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 90_000,
          windowsHide: true,
        });
        running = proc;
        let result = "";
        let complained = false;
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 1024) proc.kill();
        });
        proc.stderr.on("data", () => {
          complained = true;
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        const { admission } = host;
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            marker: config.marker,
            interval,
            owner: "setup-native",
            base: ebay.base,
            ...(admission && {
              admission: {
                environment: admission.environment,
                connection: admission.connectionId,
                account: admission.accountId,
              },
            }),
            ...(host.application === false
              ? {}
              : { client: application.id, secret: application.secret, ruName: application.ruName }),
            ...(host.keyring === false ? {} : { keyring: sealing }),
          }),
        );
        if (!(await done)) throw new Error("channels ebay setup check runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        // Counts and fixed codes only: nothing of a seller's.
        if (complained || typeof receipt !== "string" || !/^(?:[a-z ]+|ran \d+ \d+ \d+)$/u.test(receipt))
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      const nobody = { environment: "sandbox", connectionId: "chn_nobody", accountId: "acc_nobody" } as const;
      expect(await probe({ admission: nobody })).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe, () => running?.kill("SIGKILL"));
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Whoever connected the sellers before either job ran. */
const context = (account: string) =>
  ({
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: account },
  }) as unknown as EventStoreContext;

/** What a seller has at eBay with these locations. */
const stocked = (...keys: readonly string[]): Shop => ({
  ...shop,
  locations: [...new Set(keys)].map((key) => location(key)),
});
/** The same fields in another order. */
const turned = <T extends object>(item: T) => Object.fromEntries(Object.entries(item).reverse()) as T;

const config = configuration();
it.skipIf(!config)(
  "checks a seller's eBay setup natively with the incumbent's requests, findings, schedule, health, facts and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay setup check fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { ours, theirs, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [ours, theirs] as const;
      const passes = new Map<Side, Pass[]>(sides.map((side) => [side, []]));
      const timed = async <T>(side: Side, work: () => Promise<T>) => {
        const start = Date.now();
        try {
          return await work();
        } finally {
          passes.get(side)!.push([start, Date.now()]);
        }
      };
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

      /** Each seller's Connection. */
      const sellers = new Map<string, string>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      /** The seller signs in at eBay. */
      const connect = async (seller: string, environment: ChannelEnvironment) => {
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const { ebayConnection } = services(theirs, undefined, environment);
        const account = "acc_" + seller;
        const { authorizationUrl } = await ebayConnection!.start(account, false);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection!.callback(account, state, "code", context(account));
        sellers.set(seller, connectionId);
      };
      /** The seller chooses these locations of theirs, and their one policy of each kind. */
      const choose = (
        side: Side,
        seller: string,
        previous = 0,
        keys: readonly string[] = ["warehouse-1"],
        environment: ChannelEnvironment = "sandbox",
      ) =>
        ebay.aside(() =>
          services(side, undefined, environment).ebaySellerSetup!.select(
            targetOf(seller),
            {
              ...choice(previous),
              locationPairs: keys.map((merchantLocationKey, n) => ({
                storageLocationId: "storage-" + n,
                merchantLocationKey,
              })),
            },
            context("acc_" + seller),
          ),
        );
      /** Brings what a side reads up to what has happened to a seller. */
      const follow = async (side: Side, seller: string) => {
        const eventStore = createPostgresEventStore({ pool: side.db });
        const { connectionId } = targetOf(seller);
        const setups = createEbaySellerSetupReconciliationProjector(side.db);
        const [connections] = createChannelConnectionRuntime({ db: side.db, eventStore }).projectors;
        const chosen = await readCompleteStream(eventStore, { streamId: "channels.ebay-seller-setup-" + connectionId });
        const lifecycle = await readCompleteStream(eventStore, { streamId: "channels.connection-" + connectionId });
        for (const event of [...chosen, ...lifecycle])
          await setups.handlers[event.eventType]?.(toTransportEvent(event));
        for (const event of lifecycle) await connections!.handlers[event.eventType]?.(toTransportEvent(event));
      };
      /** Adds a fact to a Connection's own history, as its lifecycle does. */
      const tell = (side: Side, seller: string, kind: "paused" | "resumed") => {
        const { connectionId } = targetOf(seller);
        return createPostgresEventStore({ pool: side.db }).appendToStream({
          streamId: "channels.connection-" + connectionId,
          expectedVersion: "any",
          context: context("acc_" + seller),
          events: [{ eventType: "channels.connection." + kind, payload: { connectionId } }],
        });
      };
      const disconnect = (side: Side, seller: string) =>
        services(side).connections.disconnectChannelConnection(targetOf(seller), context("acc_" + seller));
      /** Gives a seller an access token that is theirs for so many seconds yet. */
      const supply = (side: Side, seller: string, accessToken: string, seconds: number) =>
        services(side).ebayConnection!.withCurrentCredential(targetOf(seller), 1, async (db, envelope, before) => {
          const now = Date.now();
          const tokens: ChannelOAuthTokenSet = {
            ...before,
            accessToken,
            issuedAt: new Date(now - 7_200_000).toISOString(),
            accessExpiresAt: new Date(now + seconds * 1000).toISOString(),
          };
          await createChannelCredentialRuntime(keyring).supersede(db, envelope, tokens, new Date(now).toISOString());
        });
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const { db } of sides) await db.query(sql, values);
      };
      /** Something that happens to each side between two passes. */
      const everywhere = async (work: (side: Side) => Promise<unknown>) => {
        for (const side of sides) await timed(side, () => work(side));
      };
      const copy = async () => {
        await mirror(pools.admin);
        passes.set(ours, [...passes.get(theirs)!]);
      };
      /** Whatever check of this seller's setup comes next is due. */
      const ripen = (seller: string) =>
        onBoth(
          "UPDATE channels_ebay_setup_cycles SET due_at=$2,lease_id=NULL,lease_until=NULL WHERE account_id=$1 AND due_at IS NOT NULL",
          ["acc_" + seller, new Date(Date.now() - 3_600_000)],
        );
      /** A seller who chose these locations, whose setup is due to be checked. */
      const begin = async (
        seller: string,
        keys: readonly string[] = ["warehouse-1"],
        has = stocked(...keys),
        environment: ChannelEnvironment = "sandbox",
      ) => {
        ebay.says({});
        ebay.has(has);
        await connect(seller, environment);
        await choose(theirs, seller, 0, keys, environment);
        await follow(theirs, seller);
        await copy();
        await ripen(seller);
      };
      /** Another worker began this attempt, and has had its time or has it still. */
      const claimed = (seller: string, attempt: number, until: number) =>
        onBoth(
          "UPDATE channels_ebay_setup_cycles SET attempt=$2,lease_id='00000000-0000-4000-8000-000000000001',lease_until=$3 WHERE account_id=$1",
          ["acc_" + seller, attempt, new Date(Date.now() + until)],
        );
      const lapse = () =>
        onBoth(
          "UPDATE channels_ebay_setup_cycles SET lease_until=now()-interval '1 second' WHERE lease_id IS NOT NULL",
        );
      /** The policy in force under this key. */
      const govern = async (among: readonly Side[], key: string, value: unknown, revision: number) => {
        for (const { db } of among)
          await db.query(
            `WITH document AS (INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at,stream_version)
                VALUES ('pol_'||$1::text,'channels.'||$1::text,'channels','v1','active',$2::text::jsonb,'2026-12-02T00:00:00Z',NULL,'2026-12-02T00:00:00Z','2026-12-02T00:00:00Z'::timestamptz+$3::int*interval '1 second',$3::int)
                ON CONFLICT (document_id) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,stream_version=excluded.stream_version
                RETURNING document_id,policy_key,status,value,effective_from,effective_until,updated_at)
              INSERT INTO platform_policy_document_history (event_id,document_id,policy_key,event_type,actor_user_id,status,value,effective_from,effective_until,recorded_at)
              SELECT 'evt_'||document_id||$3::int,document_id,policy_key,'platform-policy.document.revised','usr_operator',status,value,effective_from,effective_until,updated_at FROM document`,
            [key, JSON.stringify(value), revision],
          );
      };
      const ungoverned = async () => {
        for (const table of ["platform_policy_document_history", "platform_policy_documents"])
          await onBoth("DELETE FROM " + table);
      };

      const state = async (side: Side) => ({
        rows: await kept(side, passes.get(side)!),
        stands: await Promise.all([...sellers.values()].map((connection) => standing(side, connection))),
      });
      const parity = async (tag: string) => {
        expect(await state(ours), tag).toEqual(await state(theirs));
        expect(
          await all(
            ours.db,
            `SELECT count(*)::int AS count FROM event_store_events WHERE event_type='channels.ebay-seller-setup.eligibility-observed'
                AND NOT (event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AND occurred_at=(payload->>'observedAt')::timestamptz)`,
          ),
          tag,
        ).toEqual([{ count: 0 }]);
      };
      const comeDue = () =>
        ours.control.query(
          `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
            WHERE runner_name=$1 AND next_run_at>now()`,
          [job],
        );
      const said: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        said.push(tag + "=" + receipt.join(" | "));
        console.info(said.at(-1));
      };
      /** What eBay was asked for, in order. */
      const sought = (asked: ReturnType<Ebay["asked"]>) =>
        asked.length > 8
          ? asked.length + " requests"
          : asked
              .map(({ about }) =>
                about
                  .replace(/^GET \/sell\/(?:account|inventory)\/v1\//u, "")
                  .replace(/_policy\?marketplace_id=EBAY_US$/u, "")
                  .replace(/\?offset=(\d+)&limit=100$/u, "s from $1"),
              )
              .join(", ");

      await withProbe(config, passwords, ebay, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        const hostOf = (seller: string, more: Partial<Host> = {}): Host => ({
          admission: { environment: "sandbox", ...targetOf(seller) },
          ...more,
        });
        const standingOf = (side: Side, seller: string) => standing(side, targetOf(seller).connectionId);
        /** The native job and the incumbent's over the same seller. */
        const apart = async (tag: string, seller: string, more: Partial<Host> = {}) => {
          await comeDue();
          const host = hostOf(seller, more);
          const ran = await timed(ours, () => probe(host));
          const asked = ebay.asked();
          const processed = await timed(theirs, () => incumbent(theirs, host));
          const askedToo = ebay.asked();
          // The native job asks for nothing that the incumbent does not, and stops at the first answer it cannot use.
          expect(askedToo.slice(0, asked.length), tag).toEqual(asked);
          const stands = new Set([await standingOf(ours, seller), await standingOf(theirs, seller)]);
          note(tag, ran, await schedule(ours.control), sought(asked), processed, sought(askedToo), ...stands);
          return asked;
        };
        const both = async (...given: Parameters<typeof apart>) => {
          const asked = await apart(...given);
          await parity(given[0]);
          return asked;
        };
        const alone = async (tag: string, seller: string) => {
          await comeDue();
          const ran = await timed(ours, () => probe(hostOf(seller)));
          const asked = ebay.asked();
          note(tag, ran, await schedule(ours.control), sought(asked), await standingOf(ours, seller));
          return asked;
        };
        const later = (seller: string) =>
          onBoth("UPDATE channels_ebay_setup_cycles SET due_at=$2 WHERE account_id=$1", [
            "acc_" + seller,
            new Date(Date.now() + 3_600_000),
          ]);
        const renamed: Shop = { ...shop, payment: [policy("payment", "Another name")] };

        // The job's one lease, and an interval claimed once. The setup is not due for an hour.
        await begin("early");
        await later("early");
        await leased(ours.control, "job:" + job, "another-worker", async () =>
          note("a-contended", await probe(hostOf("early"))),
        );
        await both("a-early", "early");
        note("a-again", await probe(hostOf("early")));
        note("a-shorter", await probe(hostOf("early"), 1000));
        // Without an application or a Connection to check there is nothing to do, nor for one that is not as it is named.
        await ripen("early");
        const { accountId, connectionId } = targetOf("early");
        await both("a-no-application", "early", { application: false });
        await both("a-nobody", "early", { admission: null });
        await both("a-elsewhere", "early", { admission: { environment: "production", accountId, connectionId } });
        await both("a-another", "early", {
          admission: { environment: "sandbox", accountId: "acc_another", connectionId },
        });
        await both("a-unknown", "early", {
          admission: { environment: "sandbox", accountId, connectionId: "chn_unknown" },
        });
        console.info("a: when");

        // eBay is asked for each list once, as the seller whose setup it is.
        await begin("same");
        const languages = { "accept-language": "en-US", "content-language": "en-US" };
        const headers = { authorization: "Bearer access-for-refresh-same", ...languages };
        expect(await both("b-same", "same")).toEqual(
          [
            ...policyTypes.map((type) => `GET /sell/account/v1/${type}_policy?marketplace_id=EBAY_US`),
            "GET /sell/inventory/v1/location?offset=0&limit=100",
          ].map((about) => ({ about, headers, body: "" })),
        );
        // Whatever else a seller has there is no matter. What they chose has to be as it was.
        const looks: Readonly<Record<string, Shop>> = {
          more: {
            ...shop,
            fulfillment: [turned(policy("fulfillment"))],
            payment: [{ ...policy("payment"), paymentPolicyId: "payment-2" }, policy("payment")],
            locations: [turned(location()), location("another")],
          },
          paged: stocked(...Array.from({ length: 100 }, (_, n) => "other-" + n), "warehouse-1"),
          renamed,
          gone: { ...shop, return: [] },
          closed: { ...shop, locations: [{ ...location(), merchantLocationStatus: "DISABLED" }] },
          mended: shop,
        };
        for (const [tag, has] of Object.entries(looks)) {
          ebay.has(has);
          await ripen("same");
          await both("b-" + tag, "same");
        }
        // A location that is not listed is asked for by its key, once whatever it is chosen for. Only eBay's word that there
        // is none tells a deleted one from a list that changed.
        const odd = "b c/d?e&f=é'()*!~%";
        const unlisted = { gives: { total: 1, locations: [location()] } };
        const unsaid = { gives: { errors: [{ ...absent.errors[0], errorId: 25802 }] } };
        await begin("moved", ["warehouse-1", odd, odd]);
        for (const [tag, has, replies] of [
          ["deleted", stocked("warehouse-1"), {}],
          ["unlisted", stocked("warehouse-1", odd), { locations: [unlisted] }],
          ["unsaid", stocked("warehouse-1"), { location: [unsaid] }],
          ["unanswered", stocked("warehouse-1"), { location: [{ status: 503 }] }],
        ] as const) {
          ebay.has(has);
          ebay.says(replies);
          await ripen("moved");
          await both("b-" + tag, "moved");
        }
        await begin("dot", ["."]);
        ebay.has(stocked());
        await both("b-dot", "dot");
        // For a seller without locations eBay sends an empty list and no count.
        await begin("none", ["warehouse-1"]);
        ebay.has(stocked());
        ebay.says({ locations: [{ gives: { locations: [] } }] });
        await both("b-none", "none");
        // One location more than can be listed with the requests that a check may make, and as many as can.
        await begin("vast");
        const others = Array.from({ length: 4701 }, (_, n) => "other-" + n);
        ebay.has(stocked(...others));
        await both("b-vast", "vast");
        ebay.has(stocked(...others.slice(1)));
        await ripen("vast");
        await both("b-full", "vast");
        console.info("b: findings");

        // Any other answer is an attempt that came to nothing. After the fifth another check begins.
        const one = { total: 1, fulfillmentPolicies: shop.fulfillment };
        const next = "https://elsewhere.invalid/";
        const unusable: Readonly<Record<string, Parameters<Ebay["says"]>[0]>> = {
          failing: { fulfillment: [{ status: 500 }] },
          refused: { fulfillment: [{ status: 401 }] },
          missing: { payment: [{ status: 404 }] },
          elsewhere: { return: [{ status: 302, headers: { location: ebay.base + "/elsewhere" } }] },
          page: { locations: [{ gives: "<html></html>" }] },
          cut: { locations: [{ hangsUp: true }] },
          large: { fulfillment: [{ gives: { ...one, padding: "a".repeat(1_048_576) } }] },
          counted: { fulfillment: [{ gives: { ...one, total: 2 } }] },
          followed: { locations: [{ gives: { total: 1, locations: shop.locations, next } }] },
        };
        await begin("unusable");
        for (const [tag, replies] of Object.entries(unusable)) {
          ebay.says(replies);
          await ripen("unusable");
          await both("c-" + tag, "unusable");
        }
        // Nor does what changed count, unless eBay says all of it.
        ebay.has(renamed);
        ebay.says({ locations: [{ status: 503 }] });
        await ripen("unusable");
        await both("c-half", "unusable");
        await begin("silent");
        ebay.says({ return: [{ first: () => new Promise(() => {}) }] });
        await both("c-silent", "silent");
        // Half a character is text to the incumbent. The native job cannot read an answer that has one.
        const short = { ...policy("payment"), description: "Cut short \ud83d" };
        await begin("short", ["warehouse-1"], { ...shop, payment: [short] });
        await apart("c-short", "short");
        console.info("c: answers");

        // Both tell a seller the same.
        const told = async (side: Side, seller: string) => {
          const { connectionAttention, connectionHealth } = services(side);
          const open = await connectionAttention.listOpenAttention({ accountId: "acc_" + seller });
          const reasons = open.flatMap(({ health }) => health.map((reason) => reason.reasonCode));
          const { health } = await connectionHealth.readConnectionHealth(targetOf(seller));
          return `${health.state}, told of ${reasons.join() || "nothing"}`;
        };
        await begin("warned");
        for (const [n, has] of [renamed, shop].entries()) {
          ebay.has(has);
          await ripen("warned");
          await both("d-warned-" + n, "warned");
          expect(await told(ours, "warned")).toBe(await told(theirs, "warned"));
        }
        console.info("d: attention");

        // What a seller did not allow is not asked for, nor anything as a seller whose grant or choice cannot be read.
        const lacking: Readonly<Record<string, string>> = {
          incapable: `UPDATE channels_ebay_seller_bindings SET capabilities='["connection"]' WHERE account_id=$1`,
          unbound:
            "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL WHERE account_id=$1",
          "lost-key": "UPDATE channels_connection_credentials SET key_id='lost' WHERE account_id=$1",
          spoiled:
            "UPDATE channels_connection_credentials SET ciphertext=ciphertext||decode('00','hex') WHERE account_id=$1",
          unchosen: "DELETE FROM channels_ebay_seller_setup WHERE account_id=$1",
          mistaken:
            "UPDATE channels_ebay_seller_setup SET setup_generation=7,selection=jsonb_set(selection,'{setupGeneration}','7') WHERE account_id=$1",
          misread: "UPDATE channels_ebay_seller_setup SET selection=selection-'policies' WHERE account_id=$1",
        };
        for (const [seller, sql] of Object.entries(lacking)) {
          await begin(seller);
          await onBoth(sql, ["acc_" + seller]);
          await both("e-" + seller, seller);
        }
        await begin("expired");
        await supply(theirs, "expired", "access-that-ended", 0);
        await copy();
        await ripen("expired");
        await both("e-expired", "expired");
        await begin("keyless");
        await both("e-keyless", "keyless", { keyring: false });
        await begin("elsewhere", ["warehouse-1"], shop, "production");
        await both("e-elsewhere", "elsewhere");
        console.info("e: grants");

        // A paused Connection is checked all the same, though its health does not hear of it.
        await begin("paused");
        await everywhere((side) => tell(side, "paused", "paused"));
        ebay.has(renamed);
        await both("f-paused", "paused");
        await everywhere((side) => tell(side, "paused", "resumed"));
        await ripen("paused");
        await both("f-resumed", "paused");
        // One that ended is not, nor a setup that the seller replaced.
        await begin("ended");
        await disconnect(theirs, "ended");
        await copy();
        await both("f-ended", "ended");
        await everywhere((side) => follow(side, "ended"));
        await both("f-ended-since", "ended");
        await begin("replaced");
        ebay.has(stocked("warehouse-2"));
        await choose(theirs, "replaced", 1, ["warehouse-2"]);
        await copy();
        await both("f-replaced", "replaced");
        await everywhere((side) => follow(side, "replaced"));
        await ripen("replaced");
        await both("f-replaced-since", "replaced");
        console.info("f: lifecycle");

        // An attempt whose worker never said what came of it came to nothing, and eBay is not asked again for it. One whose
        // worker still has time is left to it. A sixth is never made.
        await begin("lapsed");
        await claimed("lapsed", 2, -2000);
        await both("g-lapsed", "lapsed");
        await begin("held");
        await claimed("held", 1, 50_000);
        await both("g-held", "held");
        await begin("worn");
        await onBoth("UPDATE channels_ebay_setup_cycles SET attempt=5 WHERE account_id='acc_worn'");
        await both("g-worn", "worn");
        console.info("g: claims");

        // Another policy makes it another check, due when the one before was, with its attempts counted on.
        const setupRules = "ebay-seller-setup-reconciliation";
        await begin("ruled");
        await later("ruled");
        await govern(sides, setupRules, rules, 1);
        await both("h-ahead", "ruled");
        await ripen("ruled");
        await both("h-ruled", "ruled");
        ebay.says({ fulfillment: [{ status: 500 }] });
        for (const revision of [2, 3]) {
          await govern(sides, setupRules, rules, revision);
          await ripen("ruled");
          await both("h-revised-" + revision, "ruled");
        }
        ebay.says({});
        await onBoth("UPDATE platform_policy_documents SET effective_until='2026-12-03T00:00:00Z'");
        await ripen("ruled");
        await both("h-over", "ruled");
        // Under one that cannot be told or read nothing is done.
        await onBoth("UPDATE platform_policy_documents SET effective_until=NULL,stream_version=0");
        await ripen("ruled");
        await both("h-unnumbered", "ruled");
        await govern(sides, setupRules, { ...rules, maxAttempts: 6 }, 4);
        await both("h-other-rules", "ruled");
        await ungoverned();
        // What was found stands even where health cannot judge it. The incumbent gives a Connection without health one that
        // nothing has judged. The native job leaves it without.
        await govern(
          sides,
          "connection-health",
          { windowSeconds: 900, consecutiveFailureThreshold: 1, failureBudgetCount: 1 },
          1,
        );
        await begin("strict");
        await govern(
          [theirs],
          "connection-health",
          { windowSeconds: 900, consecutiveFailureThreshold: 1, failureBudgetCount: 1 },
          2,
        );
        await copy();
        await ripen("strict");
        ebay.has(renamed);
        await both("h-strict", "strict");
        await govern(sides, "connection-health", { windowSeconds: 0 }, 3);
        await ripen("strict");
        await both("h-unjudged", "strict");
        await onBoth("DELETE FROM channel_connection_health WHERE account_id='acc_strict'");
        await ripen("strict");
        await apart("h-unheard", "strict");
        const healths = async ({ db }: Side) =>
          String(
            (
              await all(
                db,
                "SELECT count(*)::int AS count FROM channel_connection_health WHERE account_id='acc_strict'",
              )
            )[0]!.count,
          );
        note("h-unheard-healths", await healths(ours), await healths(theirs));
        await ungoverned();
        console.info("h: policies");

        // The native job looks again before each request, and records nothing about a setup that was replaced or under a
        // policy that was.
        const meanwhile = async (seller: string, first: () => Promise<unknown>) => {
          await begin(seller);
          ebay.says({ payment: [{ first }] });
          return alone("i-" + seller, seller);
        };
        await meanwhile("pausing", () => tell(ours, "pausing", "paused"));
        await meanwhile("choosing", () => choose(ours, "choosing", 1));
        await follow(ours, "choosing");
        note("i-choosing-since", await standingOf(ours, "choosing"));
        await meanwhile("ending", () => disconnect(ours, "ending"));
        await follow(ours, "ending");
        note("i-ending-since", await standingOf(ours, "ending"));
        await meanwhile("ruling", () => govern([ours], setupRules, rules, 1));
        await alone("i-ruling-held", "ruling");
        await lapse();
        await alone("i-ruling-lapsed", "ruling");
        await ungoverned();
        const renewing = await meanwhile("renewing", () => supply(ours, "renewing", "access-renewed", 7200));
        const [before, after] = ["Bearer access-for-refresh-renewing", "Bearer access-renewed"];
        expect(renewing.map(({ headers }) => headers.authorization)).toEqual([before, before, after, after]);
        await meanwhile("expiring", () => supply(ours, "expiring", "access-that-ended", 0));
        console.info("i: what happens meanwhile");

        // A process that dies while it asks leaves its attempt unfinished for a minute.
        const freed = () => ours.control.query("UPDATE platform_control_leases SET expires_at=now()");
        const killed = async (seller: string) => {
          await begin(seller);
          await comeDue();
          ebay.says({ payment: [{ first: async () => kill() }] });
          await expect(timed(ours, () => probe(hostOf(seller)))).rejects.toThrow("exited without receipt");
          await freed();
          note("j-" + seller, sought(ebay.asked()), await standingOf(ours, seller));
          ebay.says({});
        };
        await killed("killed");
        await alone("j-killed-held", "killed");
        await lapse();
        await alone("j-killed-lapsed", "killed");
        await ripen("killed");
        await alone("j-killed-then", "killed");
        /** Something befalls the native job while eBay answers. */
        const befalls = async (seller: string, about: About, first: () => Promise<unknown>) => {
          await begin(seller);
          ebay.says({ [about]: [{ first }] });
          await alone("j-" + seller, seller);
          await freed();
        };
        const ends =
          (...names: string[]) =>
          () =>
            pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=ANY($1::text[])", [
              names,
            ]);
        const steals = async () => {
          await ours.control.query(
            "UPDATE platform_control_leases SET owner_id='another',expires_at=now()+interval '1 minute' WHERE lease_name=$1",
            ["job:" + job],
          );
          // The pass renews its lease each second, and learns then that it is gone.
          await sleep(2500);
        };
        const locks = (ms: number) => async () => {
          const client = await ours.db.connect();
          await client.query("BEGIN");
          await client.query("LOCK TABLE channels_ebay_setup_cycles IN ACCESS EXCLUSIVE MODE");
          void sleep(ms).then(async () => {
            await client.query("ROLLBACK");
            client.release();
          });
        };
        await befalls("cut-off", "locations", ends(roles[0]));
        await befalls("cut-off-early", "payment", ends(roles[0]));
        await befalls("cut-off-twice", "locations", ends(...roles));
        await befalls("stolen", "locations", steals);
        await befalls("stolen-early", "payment", steals);
        await befalls("locked", "locations", locks(3000));
        await befalls("locked-longer", "locations", locks(8000));
        await befalls("locked-out", "locations", locks(32_000));
        await lapse();
        ebay.says({});
        await alone("j-locked-out-lapsed", "locked-out");
        console.info("j: interruptions");

        // Both runtimes over one database ask for a setup once.
        await begin("together");
        await comeDue();
        ebay.says({ fulfillment: [{ first: () => sleep(200) }] });
        const host = hostOf("together");
        await timed(ours, () => Promise.all([probe(host), incumbent({ ...ours, control: theirs.control }, host)]));
        note("k-together", sought(ebay.asked()), await standingOf(ours, "together"));

        // Each ends what the other began, and goes on from there.
        await killed("handed");
        await lapse();
        const handed = await timed(ours, () => incumbent(ours, hostOf("handed")));
        note("l-incumbent", handed, sought(ebay.asked()), await standingOf(ours, "handed"));
        await ripen("handed");
        await alone("l-native", "handed");
        await ripen("handed");
        const back = await timed(ours, () => incumbent(ours, hostOf("handed")));
        note("l-handback", back, sought(ebay.asked()), await standingOf(ours, "handed"));
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      await ebay.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native pass counted, when it is next due and what it asked eBay for; what the incumbent recorded and what it
// asked for; and how the seller's setups stand then, on each side where they differ. The others say what they are of.
const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-early=ran 0 0 0 | interval completed |  | processed 0 |  | 1.1.0 unseen due later",
  "a-again=not due",
  "a-shorter=not due",
  "a-no-application=not due | interval completed |  | processed 0 |  | 1.1.0 unseen due",
  "a-nobody=not due | interval completed |  | processed 0 |  | 1.1.0 unseen due",
  "a-elsewhere=not due | interval completed |  | processed 0 |  | 1.1.0 unseen due",
  "a-another=ran 0 0 0 | interval completed |  | processed 0 |  | 1.1.0 unseen due",
  "a-unknown=ran 0 0 0 | interval completed |  | processed 0 |  | 1.1.0 unseen due",
  "b-same=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "b-more=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.3.0 current again after 86400 s",
  "b-paged=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0, locations from 100 | processed 1 | fulfillment, payment, return, locations from 0, locations from 100 | 1.4.0 current again after 86400 s",
  "b-renamed=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.5.0 attention-required again after 86400 s",
  "b-gone=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.6.0 attention-required again after 86400 s",
  "b-closed=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.7.0 attention-required again after 86400 s",
  "b-mended=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.8.0 current again after 86400 s",
  "b-deleted=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | processed 1 | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | 1.2.0 attention-required again after 86400 s",
  "b-unlisted=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | processed 1 | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | 1.2.1 unknown again after 60 s",
  "b-unsaid=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | processed 1 | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | 1.2.2 unknown again after 300 s",
  "b-unanswered=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | processed 1 | fulfillment, payment, return, locations from 0, location/b%20c%2Fd%3Fe%26f%3D%C3%A9'()*!~%25 | 1.2.3 unknown again after 1800 s",
  "b-dot=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.1.1 unknown again after 60 s",
  "b-none=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0, location/warehouse-1 | processed 1 | fulfillment, payment, return, locations from 0, location/warehouse-1 | 1.2.0 attention-required again after 86400 s",
  "b-vast=ran 1 1 0 | interval completed | 50 requests | processed 1 | 50 requests | 1.1.1 unknown again after 60 s",
  "b-full=ran 1 1 0 | interval completed | 50 requests | processed 1 | 50 requests | 1.1.2 unknown again after 300 s",
  "c-failing=ran 1 1 0 | interval completed | fulfillment | processed 1 | fulfillment, payment, return, locations from 0 | 1.1.1 unknown again after 60 s",
  "c-refused=ran 1 1 0 | interval completed | fulfillment | processed 1 | fulfillment | 1.1.2 unknown again after 300 s",
  "c-missing=ran 1 1 0 | interval completed | fulfillment, payment | processed 1 | fulfillment, payment, return, locations from 0 | 1.1.3 unknown again after 1800 s",
  "c-elsewhere=ran 1 1 0 | interval completed | fulfillment, payment, return | processed 1 | fulfillment, payment, return, locations from 0 | 1.1.4 unknown again after 7200 s",
  "c-page=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.0 unknown again after 86400 s",
  "c-cut=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.1 unknown again after 60 s",
  "c-large=ran 1 1 0 | interval completed | fulfillment | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.2 unknown again after 300 s",
  "c-counted=ran 1 1 0 | interval completed | fulfillment | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.3 unknown again after 1800 s",
  "c-followed=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.4 unknown again after 7200 s",
  "c-half=ran 1 1 0 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.3.0 unknown again after 86400 s",
  "c-silent=ran 1 1 0 | interval completed | fulfillment, payment, return | processed 1 | fulfillment, payment, return | 1.1.1 unknown again after 60 s",
  "c-short=ran 1 1 0 | interval completed | fulfillment, payment | processed 1 | fulfillment, payment, return, locations from 0 | 1.1.1 unknown again after 60 s | 1.2.0 current again after 86400 s",
  "d-warned-0=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.0 attention-required again after 86400 s",
  "d-warned-1=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.3.0 current again after 86400 s",
  "e-incapable=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-unbound=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-lost-key=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-spoiled=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-unchosen=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-mistaken=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-misread=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-expired=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-keyless=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "e-elsewhere=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.1 unknown again after 60 s",
  "f-paused=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.0 attention-required again after 86400 s",
  "f-resumed=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.3.0 attention-required again after 86400 s",
  "f-ended=ran 0 0 0 | interval completed |  | processed 0 |  | 1.1.0 unseen due",
  "f-ended-since=ran 0 0 0 | interval completed |  | processed 0 |  | 1.1.0 unseen retired",
  "f-replaced=ran 0 0 0 | interval completed |  | processed 0 |  | 1.1.0 unseen due",
  "f-replaced-since=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.1.0 unseen retired; 2.2.0 current again after 86400 s",
  "g-lapsed=ran 1 1 0 | interval completed |  | processed 1 |  | 1.1.2 unknown again after 300 s",
  "g-held=ran 0 0 0 | interval completed |  | processed 0 |  | 1.1.1 unseen held due",
  "g-worn=item refused | interval unfinished |  | failed |  | 1.1.5 unseen due",
  "h-ahead=ran 0 0 0 | interval completed |  | processed 0 |  | 1.2.0 by pol_ebay-seller-setup-reconciliation 1 unseen due later",
  "h-ruled=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.3.0 by pol_ebay-seller-setup-reconciliation 1 current again after 86400 s",
  "h-revised-2=ran 1 1 0 | interval completed | fulfillment | processed 1 | fulfillment, payment, return, locations from 0 | 1.4.1 by pol_ebay-seller-setup-reconciliation 2 unknown again after 60 s",
  "h-revised-3=ran 1 1 0 | interval completed | fulfillment | processed 1 | fulfillment, payment, return, locations from 0 | 1.5.2 by pol_ebay-seller-setup-reconciliation 3 unknown again after 300 s",
  "h-over=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.7.0 current again after 86400 s",
  "h-unnumbered=item refused | interval unfinished |  | failed |  | 1.7.0 current due",
  "h-other-rules=item refused | interval unfinished |  | failed |  | 1.7.0 current due",
  "h-strict=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.2.0 attention-required again after 86400 s",
  "h-unjudged=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.3.0 attention-required again after 86400 s",
  "h-unheard=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | processed 1 | fulfillment, payment, return, locations from 0 | 1.4.0 attention-required again after 86400 s",
  "h-unheard-healths=0 | 1",
  "i-pausing=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "i-choosing=ran 1 0 0 | interval completed | fulfillment, payment | 1.1.1 unseen held due",
  "i-choosing-since=1.1.1 unseen retired; 2.1.0 unseen due later",
  "i-ending=ran 1 0 0 | interval completed | fulfillment, payment | 1.1.1 unseen held due",
  "i-ending-since=1.1.1 unseen retired",
  "i-ruling=ran 1 0 0 | interval completed | fulfillment, payment | 1.1.1 unseen held due",
  "i-ruling-held=ran 0 0 0 | interval completed |  | 1.2.1 by pol_ebay-seller-setup-reconciliation 1 unseen held due",
  "i-ruling-lapsed=ran 1 1 0 | interval completed |  | 1.2.1 by pol_ebay-seller-setup-reconciliation 1 unknown again after 60 s",
  "i-renewing=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "i-expiring=ran 1 1 0 | interval completed | fulfillment, payment | 1.1.1 unknown again after 60 s",
  "j-killed=fulfillment, payment | 1.1.1 unseen held due",
  "j-killed-held=ran 0 0 0 | interval completed |  | 1.1.1 unseen held due",
  "j-killed-lapsed=ran 1 1 0 | interval completed |  | 1.1.1 unknown again after 60 s",
  "j-killed-then=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "j-cut-off=drain unconfirmed | interval unfinished | fulfillment, payment, return, locations from 0 | 1.1.1 unseen held due",
  "j-cut-off-early=drain unconfirmed | interval unfinished | fulfillment, payment | 1.1.1 unseen held due",
  "j-cut-off-twice=drain unconfirmed | interval unfinished | fulfillment, payment, return, locations from 0 | 1.1.1 unseen held due",
  "j-stolen=lease lost | interval completed | fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "j-stolen-early=lease lost | interval unfinished | fulfillment, payment | 1.1.1 unseen held due",
  "j-locked=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "j-locked-longer=database refused | interval unfinished | fulfillment, payment, return, locations from 0 | 1.1.1 unseen held due",
  "j-locked-out=database refused | interval unfinished | fulfillment, payment, return, locations from 0 | 1.1.1 unseen held due",
  "j-locked-out-lapsed=ran 1 1 0 | interval completed |  | 1.1.1 unknown again after 60 s",
  "k-together=fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "j-handed=fulfillment, payment | 1.1.1 unseen held due",
  "l-incumbent=processed 1 |  | 1.1.1 unknown again after 60 s",
  "l-native=ran 1 1 1 | interval completed | fulfillment, payment, return, locations from 0 | 1.2.0 current again after 86400 s",
  "l-handback=processed 1 | fulfillment, payment, return, locations from 0 | 1.3.0 current again after 86400 s",
];
