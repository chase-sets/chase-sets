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
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { sealSecretEnvelope } from "@chase-sets/platform-runtime/secret-envelope";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import type { ChannelOAuthTokenSet } from "../../credentials/domain/contracts";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { encodeEnvelopeAad } from "../../credentials/domain/codecs";
import { parseEbayOAuthConfiguration } from "../domain/configuration";
import { ebayCredentialMaintenancePolicy } from "../domain/credential-maintenance";
import { startEbayStandIn, type EbayReply } from "../tests/ebay-stand-in";

const name = "channels_ebay_credential_refresh_runner_parity";
const job = "channels.ebay-credential-refresh";
const maintenance = ebayCredentialMaintenancePolicy.defaultValue;
const intervalMs = maintenance.sweepSeconds * 1000;
const roles = ["ebay_refresh_target_writer", "ebay_refresh_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = ["ebay_refresh_native", "ebay_refresh_control", "incumbent_channels", "incumbent_control"] as const;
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
  const url = process.env.CHANNELS_EBAY_CREDENTIAL_REFRESH_RUNNER_URL,
    marker = process.env.CHANNELS_EBAY_CREDENTIAL_REFRESH_RUNNER_MARKER,
    binary = process.env.CHANNELS_EBAY_CREDENTIAL_REFRESH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_CREDENTIAL_REFRESH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_credential_refresh_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_credential_refresh_runner_parity$/u.test(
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
    throw new Error("invalid channels ebay credential refresh runner fixture");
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
          [name, "ebay-credential-refresh-runner-parity:" + marker, roles, major],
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
  const ours: Side = { db: pool("ebay_refresh_native"), control: pool("ebay_refresh_control") };
  const theirs: Side = { db: pool("incumbent_channels"), control: pool("incumbent_control") };
  for (const { db, control } of [ours, theirs]) {
    // Channels' whole deployed schema, its migrations included.
    await bootstrapContextDatabase(channels, db);
    await control.query(platformControlPlaneSchemaSql);
  }
  // The lock on a binding and that on the policies need UPDATE. Neither is written.
  await ours.db
    .query(`GRANT SELECT,UPDATE ON channels_connection_credentials,channels_ebay_seller_bindings,platform_policy_documents TO ebay_refresh_target_writer;
        GRANT SELECT ON channels_ebay_disconnect_records,platform_policy_document_history TO ebay_refresh_target_writer;
        GRANT SELECT,INSERT ON channel_health_observations,event_store_events TO ebay_refresh_target_writer;
        GRANT INSERT ON channels_ebay_credential_refresh_outcomes TO ebay_refresh_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channels_ebay_credential_refresh,channel_connection_health,channel_connection_attention,event_store_streams TO ebay_refresh_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_refresh_target_writer`);
  await ours.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_refresh_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_refresh_lease_writer`);
  return { ours, theirs, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Makes the native job's database an exact copy of the incumbent's. */
async function mirror(raw: PgTransactionalPool) {
  const [from, to] = ["incumbent_channels", "ebay_refresh_native"];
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

/** What a script has for one refresh. An object holds only what differs from what eBay usually gives. */
type Reply = EbayReply & Readonly<{ gives?: Readonly<Record<string, unknown>> | string }>;

const renewed = (token: string, gives: Readonly<Record<string, unknown>> = {}) =>
  JSON.stringify({
    access_token: "access-again-for-" + token,
    expires_in: 7200,
    token_type: "User Access Token",
    ...gives,
  });

/** eBay as these jobs know it: it gives new tokens for a refresh token. */
async function startEbay() {
  const ebay = await startEbayStandIn(({ url, body }) => {
    const form = new URLSearchParams(body);
    if (url.pathname !== "/identity/v1/oauth2/token" || form.get("grant_type") !== "refresh_token") return undefined;
    const token = form.get("refresh_token") ?? "";
    return [token, { gives: renewed(token) }];
  });
  return {
    ...ebay,
    /** Replies by the refresh token they are asked with, each list in the order they are asked for. */
    says: (script: Readonly<Record<string, readonly Reply[]>>) => {
      const whole = (token: string, { gives, ...reply }: Reply): EbayReply => ({
        ...reply,
        gives: typeof gives === "string" ? gives : renewed(token, gives),
      });
      ebay.says(
        Object.fromEntries(
          Object.entries(script).map(([token, replies]) => [token, replies.map((reply) => whole(token, reply))]),
        ),
      );
    },
  };
}
type Ebay = Awaited<ReturnType<typeof startEbay>>;

/** What the deployment lacks. */
type Without = Readonly<{ application?: false; keyring?: false }>;

function services({ db }: Side, without: Without = {}, environment: ChannelEnvironment = "sandbox") {
  const { id, secret, ruName } = application;
  return channels.createServices(createProjectionAwarePool(db), {
    channelSaleRecorder: async () => {
      throw new Error("Unexpected sale authoring");
    },
    ebayOAuthConfiguration:
      without.application === false ? null : parseEbayOAuthConfiguration(environment, id, secret, ruName, true),
    channelCredentialKeyring: without.keyring === false ? null : keyring,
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

/** One run of the incumbent's job, if it has one. */
async function incumbent(side: Side, without: Without = {}) {
  const runners = channels.workerJobFactories.createChannelsEbayCredentialRefreshRunners({
    services: { channels: services(side, without) },
    controlPlane: createPostgresPlatformControlPlane(side.control),
  });
  const [runner] = runners;
  if (!runner) return "no job";
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  try {
    return await leased(side.control, "job:" + job, "refresh-incumbent", async () => {
      const { processed } = await runner.runOnce({} as never);
      return `processed ${processed}`;
    });
  } catch {
    return "failed";
  }
}

// What a store or chance decides. Every other column of every table is compared, but for when a refresh is due and what
// a credential holds, which `custody` reads.
const decided: Readonly<Record<string, readonly string[]>> = {
  event_store_events: ["event_id", "global_position"],
  channels_connection_credentials: ["iv", "ciphertext", "tag"],
  channels_ebay_credential_refresh: ["due_at", "lease_id", "lease_until"],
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

/** For how many seconds a refresh token lasts that comes with a sign-in, and one that eBay gives in place of another. */
const lasting = { signIn: 47_304_000, replaced: 5000 } as const;
const another = (seller: string) => ({
  refresh_token: `refresh-${seller}-2`,
  refresh_token_expires_in: lasting.replaced,
});
/** When a refresh token ends: a while after the pass that brought it, if one did. */
function ending(until: string | null, passes: readonly Pass[]) {
  if (until === null) return null;
  for (const seconds of Object.values(lasting)) {
    const from = String(placed(new Date(Date.parse(until) - seconds * 1000).toISOString(), passes));
    if (!instant.test(from)) return `${seconds} s from ${from}`;
  }
  return until;
}
/** What each credential holds, as the incumbent opens it, and how its refresh stands. */
async function custody(side: Side, passes: readonly Pass[]) {
  const { ebayConnection } = services(side);
  const found = await all(
    side.db,
    `SELECT c.account_id AS account,c.connection_id AS connection,c.token_generation::int AS generation,r.due_at,
        concat_ws('.',r.token_generation,r.schedule_generation,r.attempt)||' '||r.last_outcome||CASE WHEN r.lease_id IS NULL THEN '' ELSE ', held' END AS stands,
        (SELECT max(o.observation->>'occurredAt') FROM channels_ebay_credential_refresh_outcomes o WHERE o.connection_id=c.connection_id) AS tried
      FROM channels_connection_credentials c LEFT JOIN channels_ebay_credential_refresh r USING (connection_id) ORDER BY 1,2`,
  );
  return Promise.all(
    found.map(async ({ account, connection, generation, stands, tried, due_at }) => {
      const tokens = await ebayConnection!
        .withCurrentCredential(
          { accountId: String(account), connectionId: String(connection) },
          Number(generation),
          async (_db, _envelope, tokens) => tokens,
        )
        .catch(() => null);
      const issued = Date.parse(tokens?.issuedAt ?? "");
      const seconds = (until: string | null) => (until === null ? null : (Date.parse(until) - issued) / 1000);
      const due = due_at instanceof Date ? due_at.getTime() : null;
      const wait = maintenance.retryBackoffSeconds.find(
        (wait) => due !== null && Math.abs(due - Date.parse(String(tried)) - wait * 1000) < 5000,
      );
      const when = () => {
        if (due === null) return "never";
        if (tokens && due === Date.parse(tokens.accessExpiresAt ?? "") - maintenance.refreshLeadSeconds * 1000)
          return "before they end";
        return wait ? `${wait} s after it failed` : new Date(due).toISOString();
      };
      const refresh = tokens?.refresh.kind === "present" ? tokens.refresh : null;
      return {
        seller: String(account).slice(4),
        generation,
        stands: stands === null ? "unscheduled" : String(stands),
        due: when(),
        access: tokens?.accessToken ?? "unreadable",
        lasts: seconds(tokens?.accessExpiresAt ?? null),
        issued: placed(tokens?.issuedAt, passes),
        refresh: refresh?.token ?? null,
        refreshLasts: ending(refresh?.expiresAt ?? null, passes),
      };
    }),
  );
}

/** When the job runs again: an interval or at most a minute after its last start, and whether that run completed. */
const schedule = async (db: PgQueryable) => {
  const found = await all(
    db,
    `SELECT CASE next_run_at-last_started_at WHEN interval_ms*interval '1 millisecond' THEN 'interval'
          WHEN interval '1 minute' THEN 'minute' ELSE 'other' END AS next,
        coalesce(last_completed_at>=last_started_at,false) AS completed FROM platform_scheduled_runners WHERE runner_name=$1`,
    [job],
  );
  return found.map((row) => `${String(row.next)} ${row.completed ? "completed" : "unfinished"}`).join();
};

type Probe = (without?: Without, interval?: number) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  ebay: Ebay,
  work: (probe: Probe, kill: () => void) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-credential-refresh-runner-"));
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
      const probe: Probe = async (without = {}, interval = intervalMs) => {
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
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            marker: config.marker,
            interval,
            owner: "refresh-native",
            base: ebay.base,
            ...(without.application === false
              ? {}
              : { client: application.id, secret: application.secret, ruName: application.ruName }),
            ...(without.keyring === false ? {} : { keyring: sealing }),
          }),
        );
        if (!(await done)) throw new Error("channels ebay credential refresh runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        // Ids and fixed codes only: a token or a subject of these sellers has a word that is neither.
        if (
          complained ||
          typeof receipt !== "string" ||
          !/^[\w :-]+$/u.test(receipt) ||
          /refresh-|access-|subject-/u.test(receipt)
        )
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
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

const config = configuration();
it.skipIf(!config)(
  "refreshes sellers' eBay credentials natively with the incumbent's requests, tokens, schedule, health, facts and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay credential refresh fixture");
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

      /** Each Connection by its seller, whom a receipt names it by. */
      const sellers = new Map<string, string>();
      const connectionOf = (seller: string) => [...sellers].filter(([, name]) => name === seller).at(-1)![0];
      type More = Readonly<{ refresh: string; lasts: number; environment: ChannelEnvironment }>;
      /** The seller signs in at eBay. Without a side, before either job runs. */
      const connect = async (
        seller: string,
        more: Partial<More> = {},
        side = theirs,
        connection: string | null = null,
      ) => {
        const { refresh = "refresh-" + seller, lasts = 7200, environment } = more;
        ebay.grants({
          subject: "subject-" + seller,
          refresh,
          accessSeconds: lasts,
          refreshSeconds: lasting.signIn,
        });
        const { ebayConnection } = services(side, {}, environment);
        const account = "acc_" + seller;
        const { authorizationUrl } = await ebayConnection!.start(account, false, connection);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection!.callback(account, state, "code", context(account));
        sellers.set(connectionId, seller);
      };
      /** Adds a fact to a Connection's own history, as its lifecycle does. */
      const tell = (side: Side, seller: string, kind: string, data: Record<string, unknown> = {}) => {
        const connectionId = connectionOf(seller);
        return createPostgresEventStore({ pool: side.db }).appendToStream({
          streamId: "channels.connection-" + connectionId,
          expectedVersion: "any",
          context: context("acc_" + seller),
          events: [{ eventType: "channels.connection." + kind, payload: { connectionId, ...data } }],
        });
      };
      const activate = (seller: string) =>
        tell(theirs, seller, "activated", {
          credentialReference: null,
          bindings: [{ storageLocationId: "loc_1", revision: 1 }],
        });
      /** Gives a seller these tokens, and no schedule, as from before there was one. */
      const unscheduled = async (seller: string, tokens: Partial<ChannelOAuthTokenSet> = {}) => {
        const target = { accountId: "acc_" + seller, connectionId: connectionOf(seller) };
        await services(theirs).ebayConnection!.withCurrentCredential(target, 1, async (db, envelope, before) => {
          const at = new Date().toISOString();
          await createChannelCredentialRuntime(keyring).supersede(db, envelope, { ...before, ...tokens }, at);
          await db.query("DELETE FROM channels_ebay_credential_refresh WHERE connection_id=$1", [target.connectionId]);
        });
      };
      /** What is sealed in this seller's credential no longer opens. */
      const spoil = (seller: string) =>
        theirs.db.query(
          "UPDATE channels_connection_credentials SET ciphertext=ciphertext||decode('00','hex') WHERE account_id=$1",
          ["acc_" + seller],
        );
      /** What is sealed in this seller's credential opens with its key, and holds no tokens. */
      const damage = async (seller: string) => {
        const { rows } = await theirs.db.query<{ row_id: string }>(
          "SELECT row_id FROM channels_connection_credentials WHERE account_id=$1",
          ["acc_" + seller],
        );
        const { row_id } = rows[0]!;
        const envelope = (await createChannelCredentialRuntime(keyring).readMetadata(theirs.db, row_id))!;
        const { iv, ciphertext, tag } = sealSecretEnvelope(
          keyring.keys.get(envelope.keyId)!,
          encodeEnvelopeAad(envelope),
          Buffer.from("no-tokens"),
        );
        await theirs.db.query("UPDATE channels_connection_credentials SET iv=$2,ciphertext=$3,tag=$4 WHERE row_id=$1", [
          row_id,
          iv,
          ciphertext,
          tag,
        ]);
      };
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
      /** New sellers, and no refresh of anyone else's to come. */
      const begin = async (...names: string[]) => {
        await theirs.db.query(
          "UPDATE channels_ebay_credential_refresh SET last_outcome='terminal',due_at=NULL,lease_id=NULL,lease_until=NULL",
        );
        for (const seller of names) await connect(seller);
      };
      /** The refreshes of these sellers are due, in this order. */
      const ripen = async (...names: string[]) => {
        const since = Date.now() - 3_600_000;
        for (const [at, seller] of names.entries())
          await onBoth(
            "UPDATE channels_ebay_credential_refresh SET due_at=$2,lease_id=NULL,lease_until=NULL WHERE account_id=$1 AND due_at IS NOT NULL",
            ["acc_" + seller, new Date(since + at * 1000)],
          );
      };
      /** Another worker began this attempt, and has had its time or has it still. */
      const claimed = (seller: string, attempt: number, until: number) =>
        onBoth(
          "UPDATE channels_ebay_credential_refresh SET attempt=$2,due_at=$3,lease_id='another',lease_until=$4 WHERE account_id=$1",
          ["acc_" + seller, attempt, new Date(Date.now() - 3_600_000), new Date(Date.now() + until)],
        );
      const lapse = () =>
        onBoth(
          "UPDATE channels_ebay_credential_refresh SET lease_until=now()-interval '1 second' WHERE lease_id IS NOT NULL",
        );

      const state = async (side: Side) => ({
        rows: await kept(side, passes.get(side)!),
        custody: await custody(side, passes.get(side)!),
      });
      const parity = async (tag: string) => {
        expect(await state(ours), tag).toEqual(await state(theirs));
        expect(
          await all(
            ours.db,
            `SELECT count(*)::int AS count FROM event_store_events WHERE stream_id LIKE 'channels.connection-%-chn\\_%'
                AND NOT (event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AND occurred_at=recorded_at)`,
          ),
          tag,
        ).toEqual([{ count: 0 }]);
      };
      /** How these sellers' refreshes stand: the generation, cycle and attempt, what came last and when another is due. */
      const stands = async (side: Side, ...names: string[]) => {
        const found = await custody(side, passes.get(side)!);
        return found
          .filter(({ seller }) => names.includes(seller))
          .map(
            ({ seller, stands, due }) =>
              `${seller} ${stands}, ${instant.test(due) ? (Date.parse(due) <= Date.now() ? "now" : "later") : due}`,
          )
          .join("; ");
      };
      /** The refresh token that a side has for each of these sellers. */
      const grantOf = async (side: Side, ...names: string[]) =>
        (await custody(side, []))
          .filter(({ seller }) => names.includes(seller))
          .map(({ refresh }) => String(refresh))
          .join(", ");
      const comeDue = async () => {
        for (const { control } of sides)
          await control.query(
            `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
              WHERE runner_name=$1 AND next_run_at>now()`,
            [job],
          );
      };
      const said: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        const named = receipt.join(" | ").replaceAll(/chn_\w+/gu, (id) => sellers.get(id) ?? id);
        said.push(tag + "=" + named);
        console.info(said.at(-1));
      };
      /** Whose tokens eBay was asked for, by the refresh token it was asked with. */
      const whose = (asked: ReturnType<Ebay["asked"]>) =>
        asked.length > 20
          ? asked.length + " sellers"
          : asked
              .map(
                ({ body }) =>
                  /^refresh-([\w-]+)/u.exec(new URLSearchParams(body).get("refresh_token") ?? "")?.[1] ?? "?",
              )
              .join(", ");

      await withProbe(config, passwords, ebay, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        let running: Side = ours;
        const disconnect = (seller: string) =>
          services(running).connections.disconnectChannelConnection(
            { accountId: "acc_" + seller, connectionId: connectionOf(seller) },
            context("acc_" + seller),
          );
        /** The native job and the incumbent's over the same sellers. */
        const apart = async (tag: string, without: Without = {}) => {
          await comeDue();
          running = ours;
          const ran = await timed(ours, () => probe(without));
          const asked = ebay.asked();
          running = theirs;
          const processed = await timed(theirs, () => incumbent(theirs, without));
          const askedToo = ebay.asked();
          note(
            tag,
            ran,
            await schedule(ours.control),
            whose(asked),
            processed,
            await schedule(theirs.control),
            whose(askedToo),
          );
          return [asked, askedToo] as const;
        };
        const both = async (tag: string, without: Without = {}) => {
          const [asked, askedToo] = await apart(tag, without);
          expect(askedToo, tag).toEqual(asked);
          await parity(tag);
          return asked;
        };
        const alone = async (tag: string) => {
          await comeDue();
          running = ours;
          const ran = await timed(ours, () => probe());
          note(tag, ran, await schedule(ours.control), whose(ebay.asked()));
        };
        const standing = async (tag: string, ...names: string[]) =>
          note(tag, await stands(ours, ...names), await stands(theirs, ...names));
        const grants = async (tag: string, seller: string) =>
          note(tag, await grantOf(ours, seller), await grantOf(theirs, seller));
        /** How the native job leaves these sellers, and the refresh tokens it has for them. */
        const left = async (tag: string, ...names: string[]) =>
          note(tag, await stands(ours, ...names), await grantOf(ours, ...names));

        // The job's one lease, and an interval claimed once. Nobody's credential is due yet.
        await connect("early");
        await copy();
        await leased(ours.control, "job:" + job, "another-worker", async () => note("a-contended", await probe()));
        await both("a-early");
        await standing("a-early-stands", "early");
        note("a-again", await probe());
        note("a-shorter", await probe({}, 1000));

        // eBay is asked once for each that is due, first the one that was due first. It may give the access token that it
        // gave before, and it may give a refresh token to use from then on.
        await begin("plain", "same", "rotated");
        await connect("odd", { refresh: "refresh-odd ~+&=%é/*-._'" });
        await activate("plain");
        await copy();
        await ripen("plain", "same", "rotated", "odd");
        ebay.says({
          "refresh-same": [{ gives: { access_token: "access-for-refresh-same" } }],
          "refresh-rotated": [{ gives: another("rotated") }],
        });
        const body = "grant_type=refresh_token&refresh_token=refresh-plain";
        expect((await both("b-refreshed"))[0]).toEqual({
          about: "POST /identity/v1/oauth2/token",
          headers: {
            authorization: "Basic " + Buffer.from(application.id + ":" + application.secret).toString("base64"),
            "content-type": "application/x-www-form-urlencoded",
            "content-length": String(body.length),
          },
          body,
        });
        await standing("b-stands", "plain", "same", "rotated", "odd");
        await ripen("rotated");
        await both("b-rotated");
        await standing("b-rotated-stands", "rotated");
        console.info("b: requests");

        // Any other answer is an attempt that got nothing.
        const answers: Readonly<Record<string, Reply>> = {
          refused: { status: 400, gives: JSON.stringify({ error: "invalid_grant" }) },
          failing: { status: 503 },
          cut: { hangsUp: true },
          moved: { status: 302, headers: { location: ebay.base + "/elsewhere" } },
          page: { gives: "<html></html>" },
          more: { gives: { scope: "all" } },
          typed: { gives: { token_type: "Application Access Token" } },
          lone: { gives: { refresh_token: "refresh-lone-2" } },
          long: { gives: { access_token: "a".repeat(16385) } },
          large: { gives: { access_token: "a".repeat(65536) } },
          half: { gives: { expires_in: 7200.5 } },
          list: { gives: JSON.stringify(["access", 7200, "User Access Token"]) },
        };
        await begin(...Object.keys(answers));
        await copy();
        await ripen(...Object.keys(answers));
        ebay.says(Object.fromEntries(Object.entries(answers).map(([seller, reply]) => ["refresh-" + seller, [reply]])));
        await both("c-answers");
        await standing("c-stands", "refused", "list");
        await begin("silent");
        await copy();
        await ripen("silent");
        ebay.says({ "refresh-silent": [{ first: () => new Promise(() => {}) }] });
        await both("c-silence");
        // Tokens that end too soon to be refreshed in time are kept.
        await begin("brief");
        await copy();
        await ripen("brief");
        ebay.says({ "refresh-brief": [{ gives: { ...another("brief"), expires_in: 2250 } }] });
        await alone("c-brief");
        await left("c-brief-left", "brief");
        console.info("c: answers");

        // Six attempts, each after a longer wait. A success ends the reason that health has, and the next failure opens another.
        await begin("worn", "mended");
        await activate("worn");
        await copy();
        const failing = [{ status: 500 }];
        for (const [tag, mended] of [
          ["d-first", failing],
          ["d-mended", []],
          ["d-relapsed", failing],
          ["d-mended-again", []],
        ] as const) {
          ebay.says({ "refresh-worn": failing, "refresh-mended": mended });
          await ripen("worn", "mended");
          await both(tag);
          await standing(tag + "-stands", "worn", "mended");
        }
        for (const attempt of [5, 6]) {
          await ripen("worn");
          await both("d-attempt-" + attempt);
        }
        await standing("d-stands", "worn");
        await ripen("worn");
        await both("d-exhausted");
        console.info("d: attempts");

        // The policy in force says what a failure means. With one that cannot be read eBay is not asked.
        const policy = (value: unknown, revision: number) =>
          onBoth(
            `WITH document AS (INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at,stream_version)
                VALUES ('pol_strict','channels.connection-health','channels','v1','active',$1::text::jsonb,'2026-12-02T00:00:00Z',NULL,'2026-12-02T00:00:00Z','2026-12-02T00:00:00Z'::timestamptz+$2*interval '1 second',$2)
                ON CONFLICT (document_id) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
                RETURNING document_id,policy_key,status,value,effective_from,effective_until,updated_at)
              INSERT INTO platform_policy_document_history (event_id,document_id,policy_key,event_type,actor_user_id,status,value,effective_from,effective_until,recorded_at)
              SELECT 'evt_policy_'||$2,document_id,policy_key,'platform-policy.document.revised','usr_operator',status,value,effective_from,effective_until,updated_at FROM document`,
            [JSON.stringify(value), revision],
          );
        await begin("strict");
        await activate("strict");
        await copy();
        await policy({ windowSeconds: 900, consecutiveFailureThreshold: 1, failureBudgetCount: 1 }, 1);
        await ripen("strict");
        ebay.says({ "refresh-strict": failing });
        await both("e-strict");
        await policy({ windowSeconds: 0 }, 2);
        await ripen("strict");
        ebay.says({ "refresh-strict": [{ gives: another("strict") }] });
        await alone("e-unreadable");
        await left("e-unreadable-left", "strict");
        for (const table of ["platform_policy_document_history", "platform_policy_documents"])
          await onBoth(`DELETE FROM ${table} WHERE document_id='pol_strict'`);
        console.info("e: policy");

        // A paused Connection is left until it resumes.
        await begin("paused");
        await activate("paused");
        await tell(theirs, "paused", "paused");
        await copy();
        await ripen("paused");
        ebay.says({});
        await apart("f-paused");
        await standing("f-paused-stands", "paused");
        await everywhere((side) => tell(side, "paused", "resumed"));
        await lapse();
        await both("f-resumed");
        // What eBay gave is kept although the seller paused meanwhile, and used once they resume.
        await begin("pausing");
        await activate("pausing");
        await copy();
        await ripen("pausing");
        ebay.says({
          "refresh-pausing": [{ first: () => tell(running, "pausing", "paused"), gives: another("pausing") }],
        });
        await alone("f-pausing");
        await left("f-pausing-left", "pausing");
        await timed(ours, () => tell(ours, "pausing", "resumed"));
        ebay.says({});
        await alone("f-pausing-resumed");
        await left("f-pausing-resumed-left", "pausing");
        // A seller who disconnected meanwhile has nothing left to keep it for, and one who signed in again has newer tokens.
        await begin("ending");
        await activate("ending");
        await copy();
        await ripen("ending");
        ebay.says({ "refresh-ending": [{ first: () => disconnect("ending"), gives: another("ending") }] });
        await both("f-ending");
        await standing("f-ending-stands", "ending");
        await begin("returning");
        await activate("returning");
        const returning = connectionOf("returning");
        await copy();
        await ripen("returning");
        const signsIn = () => connect("returning", { refresh: "refresh-returning-again" }, running, returning);
        ebay.says({ "refresh-returning": [{ first: signsIn, gives: another("returning") }] });
        await apart("f-returning");
        expect(await custody(ours, passes.get(ours)!)).toEqual(await custody(theirs, passes.get(theirs)!));
        await standing("f-returning-stands", "returning");
        await grants("f-returning-grants", "returning");
        console.info("f: what happens meanwhile");

        // An attempt whose worker never said what came of it is one that got nothing, and another follows after the wait.
        // One whose worker still has time is left to it.
        await begin("lapsed", "last", "live");
        await copy();
        await claimed("lapsed", 1, -2000);
        await claimed("last", 6, -1000);
        await claimed("live", 1, 50_000);
        ebay.says({});
        await alone("g-lapsed");
        await left("g-lapsed-left", "lapsed", "last", "live");

        // Without an application there is no job. A credential that does not open, or whose key is not here, uses no attempt.
        await begin("asked");
        await copy();
        await ripen("asked");
        await apart("h-no-application", { application: false });
        await apart("h-no-keyring", { keyring: false });
        await standing("h-no-keyring-stands", "asked");
        await begin("lost-key", "spoiled");
        await theirs.db.query(
          "UPDATE channels_connection_credentials SET key_id='lost' WHERE account_id='acc_lost-key'",
        );
        await spoil("spoiled");
        await copy();
        await ripen("lost-key", "spoiled");
        await apart("h-unopened");
        await standing("h-stands", "lost-key", "spoiled");
        // Nor does the claim that the incumbent keeps on it.
        await copy();
        await lapse();
        await alone("h-claimed");
        await standing("h-claimed-stands", "lost-key", "spoiled");
        // No key cures a damaged one. Its seller is asked to renew access and no other attempt is made, whichever it
        // was, and one whose Connection is paused waits for the seller.
        await begin("damaged", "damaged-last", "damaged-held", "damaged-resting", "whole");
        for (const seller of ["damaged", "damaged-last", "damaged-held", "damaged-resting"]) await damage(seller);
        await activate("damaged-resting");
        await tell(theirs, "damaged-resting", "paused");
        await copy();
        await ripen("damaged", "damaged-last", "damaged-resting", "whole");
        await onBoth("UPDATE channels_ebay_credential_refresh SET attempt=5 WHERE account_id='acc_damaged-last'");
        await claimed("damaged-held", 2, -1000);
        await apart("h-damaged");
        await standing("h-damaged-stands", "damaged", "damaged-last", "damaged-held", "damaged-resting", "whole");
        await everywhere((side) => tell(side, "damaged-resting", "resumed"));
        await lapse();
        await apart("h-damaged-resumed");
        await standing("h-damaged-resumed-stands", "damaged-resting");
        await both("h-damaged-again");
        // Renewed access is refreshed as any other.
        await connect("damaged-resting", {}, theirs, connectionOf("damaged-resting"));
        await copy();
        await ripen("damaged-resting");
        await both("h-damaged-renewed");
        await standing("h-damaged-renewed-stands", "damaged-resting");
        // A grant is only named to the environment that gave it.
        await begin();
        await connect("elsewhere", { environment: "production" });
        await copy();
        await ripen("elsewhere");
        await apart("h-elsewhere");
        await standing("h-elsewhere-stands", "elsewhere");
        console.info("h: custody");

        // Credentials from before there was a schedule are given one, and refreshed at once where that is due.
        const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
        const over = { issuedAt: inSeconds(-7200), accessExpiresAt: inSeconds(0) };
        const short = { issuedAt: inSeconds(0), accessExpiresAt: inSeconds(2250) };
        await begin("earlier", "overdue", "grantless", "short", "resting", "short-resting");
        await unscheduled("earlier");
        await unscheduled("overdue", over);
        await unscheduled("grantless", { ...over, refresh: { kind: "absent" } });
        await unscheduled("short", short);
        await unscheduled("resting");
        await unscheduled("short-resting", short);
        for (const seller of ["resting", "short-resting"]) {
          await activate(seller);
          await tell(theirs, seller, "paused");
        }
        await copy();
        await both("i-unscheduled");
        await standing("i-stands", "earlier", "overdue", "grantless", "short", "resting", "short-resting");
        // One that cannot be read keeps nobody else from theirs.
        await begin("unreadable", "behind");
        await unscheduled("unreadable");
        await spoil("unreadable");
        await copy();
        await ripen("behind");
        await apart("i-unreadable");
        await theirs.db.query("DELETE FROM channels_connection_credentials WHERE account_id='acc_unreadable'");
        // A damaged one is given a schedule that asks its seller to renew access, once the Connection is not paused.
        await begin("unmade", "unmade-resting");
        for (const seller of ["unmade", "unmade-resting"]) {
          await unscheduled(seller);
          await damage(seller);
        }
        await activate("unmade-resting");
        await tell(theirs, "unmade-resting", "paused");
        await copy();
        await both("i-damaged");
        await standing("i-damaged-stands", "unmade", "unmade-resting");
        await everywhere((side) => tell(side, "unmade-resting", "resumed"));
        await both("i-damaged-resumed");
        await standing("i-damaged-resumed-stands", "unmade-resting");
        await both("i-damaged-again");
        console.info("i: without a schedule");

        // A process that dies while it asks leaves the token it asked with, and its attempt unfinished for a minute.
        await begin("killed");
        await copy();
        await ripen("killed");
        await comeDue();
        ebay.says({ "refresh-killed": [{ first: async () => kill(), gives: another("killed") }] });
        await expect(timed(ours, () => probe())).rejects.toThrow("exited without receipt");
        expect(whose(ebay.asked())).toBe("killed");
        const freed = () => ours.control.query("UPDATE platform_control_leases SET expires_at=now()");
        await freed();
        ebay.says({});
        await left("j-killed", "killed");
        await alone("j-killed-held");
        await lapse();
        await alone("j-killed-lapsed");
        await left("j-killed-lapsed-left", "killed");
        await ripen("killed");
        await alone("j-killed-then");
        await left("j-killed-then-left", "killed");
        /** Something befalls the native job while eBay answers with another refresh token. */
        const befalls = async (seller: string, first: () => Promise<unknown>, ...behind: string[]) => {
          await begin(seller, ...behind);
          await copy();
          await ripen(seller, ...behind);
          ebay.says({ ["refresh-" + seller]: [{ first, gives: another(seller) }] });
          await alone("j-" + seller);
          await freed();
          ebay.says({});
          await left(`j-${seller}-left`, seller, ...behind);
        };
        const ends = (...names: string[]) =>
          pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=ANY($1::text[])", [
            names,
          ]);
        await befalls("cut-off", () => ends(roles[0]));
        await befalls("cut-off-twice", () => ends(...roles));
        await befalls("stolen", async () => {
          await ours.control.query(
            "UPDATE platform_control_leases SET owner_id='another',expires_at=now()+interval '1 minute' WHERE lease_name=$1",
            ["job:" + job],
          );
          // The pass renews its lease each second, and learns then that it is gone.
          await sleep(2500);
        });
        const locked = (ms: number) => async () => {
          const client = await ours.db.connect();
          await client.query("BEGIN");
          await client.query("LOCK TABLE channels_connection_credentials IN ACCESS EXCLUSIVE MODE");
          void sleep(ms).then(async () => {
            await client.query("ROLLBACK");
            client.release();
          });
        };
        await befalls("locked", locked(3000));
        await befalls("locked-longer", locked(8000));
        // Whoever is behind an answer that could not be stored is not asked for.
        await befalls("locked-out", locked(32_000), "not-asked");
        await lapse();
        await alone("j-locked-out-lapsed");
        await left("j-locked-out-lapsed-left", "locked-out", "not-asked");
        // Tokens are stored even where health cannot hear of them, and another refresh follows to tell it.
        const health = "UPDATE channel_connection_health SET policy_revision=$1 WHERE account_id='acc_unheard'";
        let sound: unknown;
        await befalls("unheard", async () => {
          const [row] = await all(
            ours.db,
            "SELECT policy_revision FROM channel_connection_health WHERE account_id='acc_unheard'",
          );
          sound = row!.policy_revision;
          await ours.db.query(health, ["broken"]);
        });
        await alone("j-unheard-still");
        await ours.db.query(health, [sound]);
        await alone("j-unheard-then");
        await left("j-unheard-then-left", "unheard");
        console.info("j: interruptions");

        // Both runtimes over one database ask for each seller once.
        const crowd = ["one", "two", "three", "four", "five", "six"];
        await begin(...crowd);
        await copy();
        await ripen(...crowd);
        await comeDue();
        ebay.says(Object.fromEntries(crowd.map((seller) => ["refresh-" + seller, [{ first: () => sleep(200) }]])));
        await timed(ours, () => Promise.all([probe(), incumbent({ ...ours, control: theirs.control })]));
        expect(whose(ebay.asked()).split(", ").sort()).toEqual([...crowd].sort());
        note("k-together", await stands(ours, ...crowd));

        // Both workers know the job during a handover, and one schedule.
        await begin("first");
        await copy();
        await ripen("first");
        await comeDue();
        ebay.says({});
        note(
          "l-incumbent",
          await timed(ours, () => incumbent(ours)),
          await schedule(ours.control),
          whose(ebay.asked()),
        );
        note("l-native-waits", await probe());
        await timed(theirs, () => incumbent(theirs));
        ebay.asked();
        await parity("l-incumbent");
        await begin("second");
        await copy();
        await ripen("second");
        await both("l-handback");

        // More sellers than a page holds.
        const many = Array.from({ length: 101 }, (_, n) => "many-" + String(n).padStart(3, "0"));
        await begin(...many);
        await theirs.db.query("DELETE FROM channels_ebay_credential_refresh WHERE account_id LIKE 'acc_many-%'");
        await copy();
        await apart("m-unscheduled");
        const scheduled = async ({ db }: Side) => {
          const sql =
            "SELECT count(*)::text AS count FROM channels_ebay_credential_refresh WHERE account_id LIKE 'acc_many-%'";
          return String((await all(db, sql))[0]!.count);
        };
        note("m-scheduled", await scheduled(ours), await scheduled(theirs));
        await copy();
        await ripen(...many);
        await apart("m-due");

        // A pass begins no seller that it might have no time to finish.
        await begin("slow", "slower", "slowest");
        await copy();
        await ripen("slow", "slower", "slowest");
        ebay.says(
          Object.fromEntries(["slow", "slower"].map((seller) => ["refresh-" + seller, [{ first: () => sleep(9000) }]])),
        );
        await alone("n-slow");
        await alone("n-then");
        await left("n-left", "slow", "slower", "slowest");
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

// What the native pass counted and whom it reports, when it is next due and whose tokens it asked eBay for; and what
// the incumbent recorded, when it is next due and whose it asked for. The others say how refreshes stand on each side.
const RECEIPTS = [
  "a-contended=contended",
  "a-early=ran 0 0 0 | interval completed |  | processed 0 | interval completed | ",
  "a-early-stands=early 1.1.0 never, before they end | early 1.1.0 never, before they end",
  "a-again=not due",
  "a-shorter=not due",
  "b-refreshed=ran 4 4 4 | interval completed | plain, same, rotated, odd | processed 4 | interval completed | plain, same, rotated, odd",
  "b-stands=odd 2.1.0 succeeded, before they end; plain 2.1.0 succeeded, before they end; rotated 2.1.0 succeeded, before they end; same 1.2.0 succeeded, before they end | odd 2.1.0 succeeded, before they end; plain 2.1.0 succeeded, before they end; rotated 2.1.0 succeeded, before they end; same 1.2.0 succeeded, before they end",
  "b-rotated=ran 1 1 1 | interval completed | rotated-2 | processed 1 | interval completed | rotated-2",
  "b-rotated-stands=rotated 3.1.0 succeeded, before they end | rotated 3.1.0 succeeded, before they end",
  "c-answers=ran 12 12 0 | interval completed | refused, failing, cut, moved, page, more, typed, lone, long, large, half, list | processed 12 | interval completed | refused, failing, cut, moved, page, more, typed, lone, long, large, half, list",
  "c-stands=list 1.1.1 retryable, 60 s after it failed; refused 1.1.1 retryable, 60 s after it failed | list 1.1.1 retryable, 60 s after it failed; refused 1.1.1 retryable, 60 s after it failed",
  "c-silence=ran 1 1 0 | interval completed | silent | processed 1 | interval completed | silent",
  "c-brief=ran 1 1 1 | interval completed | brief",
  "c-brief-left=brief 2.1.0 terminal, never | refresh-brief-2",
  "d-first=ran 2 2 0 | interval completed | worn, mended | processed 2 | interval completed | worn, mended",
  "d-first-stands=mended 1.1.1 retryable, 60 s after it failed; worn 1.1.1 retryable, 60 s after it failed | mended 1.1.1 retryable, 60 s after it failed; worn 1.1.1 retryable, 60 s after it failed",
  "d-mended=ran 2 2 1 | interval completed | worn, mended | processed 2 | interval completed | worn, mended",
  "d-mended-stands=mended 2.1.0 succeeded, before they end; worn 1.1.2 retryable, 300 s after it failed | mended 2.1.0 succeeded, before they end; worn 1.1.2 retryable, 300 s after it failed",
  "d-relapsed=ran 2 2 0 | interval completed | worn, mended | processed 2 | interval completed | worn, mended",
  "d-relapsed-stands=mended 2.1.1 retryable, 60 s after it failed; worn 1.1.3 retryable, 1800 s after it failed | mended 2.1.1 retryable, 60 s after it failed; worn 1.1.3 retryable, 1800 s after it failed",
  "d-mended-again=ran 2 2 1 | interval completed | worn, mended | processed 2 | interval completed | worn, mended",
  "d-mended-again-stands=mended 2.2.0 succeeded, before they end; worn 1.1.4 retryable, 7200 s after it failed | mended 2.2.0 succeeded, before they end; worn 1.1.4 retryable, 7200 s after it failed",
  "d-attempt-5=ran 1 1 0 | interval completed | worn | processed 1 | interval completed | worn",
  "d-attempt-6=ran 1 1 0 | interval completed | worn | processed 1 | interval completed | worn",
  "d-stands=worn 1.1.6 exhausted, never | worn 1.1.6 exhausted, never",
  "d-exhausted=ran 0 0 0 | interval completed |  | processed 0 | interval completed | ",
  "e-strict=ran 1 1 0 | interval completed | strict | processed 1 | interval completed | strict",
  "e-unreadable=ran 1 0 0 strict:record-refused | interval completed | ",
  "e-unreadable-left=strict 1.1.1 retryable, now | refresh-strict",
  "f-paused=ran 1 0 0 | interval completed |  | processed 0 | interval completed | ",
  "f-paused-stands=paused 1.1.0 never, now | paused 1.1.1 never, held, now",
  "f-resumed=ran 1 1 1 | interval completed | paused | processed 1 | interval completed | paused",
  "f-pausing=ran 1 1 1 | interval completed | pausing",
  "f-pausing-left=pausing 2.1.0 succeeded, now | refresh-pausing-2",
  "f-pausing-resumed=ran 1 1 1 | interval completed | pausing-2",
  "f-pausing-resumed-left=pausing 3.1.0 succeeded, before they end | refresh-pausing-2",
  "f-ending=ran 1 0 0 | interval completed | ending | processed 0 | interval completed | ending",
  "f-ending-stands= | ",
  "f-returning=ran 1 0 0 | interval completed | returning | processed 0 | interval completed | returning",
  "f-returning-stands=returning 2.1.0 never, before they end | returning 2.1.0 never, before they end",
  "f-returning-grants=refresh-returning-again | refresh-returning-again",
  "g-lapsed=ran 2 2 0 | interval completed | ",
  "g-lapsed-left=lapsed 1.1.1 retryable, 60 s after it failed; last 1.1.6 exhausted, never; live 1.1.1 never, held, now | refresh-lapsed, refresh-last, refresh-live",
  "h-no-application=not due | interval completed |  | no job | interval completed | ",
  "h-no-keyring=ran 1 0 0 asked:credential-unreadable | interval completed |  | failed | interval unfinished | ",
  "h-no-keyring-stands=asked 1.1.0 never, now | asked 1.1.1 never, held, now",
  "h-unopened=ran 2 0 0 lost-key:credential-unreadable spoiled:credential-unreadable | interval completed |  | failed | interval unfinished | ",
  "h-stands=lost-key 1.1.0 never, now; spoiled 1.1.0 never, now | lost-key 1.1.1 never, held, now; spoiled 1.1.1 never, held, now",
  "h-claimed=ran 2 0 0 lost-key:credential-unreadable spoiled:credential-unreadable | interval completed | ",
  "h-claimed-stands=lost-key 1.1.1 never, held, now; spoiled 1.1.1 never, held, now | lost-key 1.1.1 never, held, now; spoiled 1.1.1 never, held, now",
  "h-damaged=ran 5 1 1 damaged:credential-damaged damaged-last:credential-damaged damaged-held:credential-damaged | interval completed | whole | processed 4 | interval completed | whole",
  "h-damaged-stands=damaged 1.1.1 terminal, never; damaged-held 1.1.2 terminal, never; damaged-last 1.1.6 terminal, never; damaged-resting 1.1.0 never, now; whole 2.1.0 succeeded, before they end | damaged 1.1.1 terminal, never; damaged-held 1.1.2 terminal, never; damaged-last 1.1.6 terminal, never; damaged-resting 1.1.1 never, held, now; whole 2.1.0 succeeded, before they end",
  "h-damaged-resumed=ran 1 0 0 damaged-resting:credential-damaged | interval completed |  | processed 1 | interval completed | ",
  "h-damaged-resumed-stands=damaged-resting 1.1.1 terminal, never | damaged-resting 1.1.1 terminal, never",
  "h-damaged-again=ran 0 0 0 | interval completed |  | processed 0 | interval completed | ",
  "h-damaged-renewed=ran 1 1 1 | interval completed | damaged-resting | processed 1 | interval completed | damaged-resting",
  "h-damaged-renewed-stands=damaged-resting 3.1.0 succeeded, before they end | damaged-resting 3.1.0 succeeded, before they end",
  "h-elsewhere=ran 1 0 0 | interval completed |  | processed 0 | interval completed | ",
  "h-elsewhere-stands=elsewhere 1.1.0 never, now | elsewhere 1.1.1 never, held, now",
  "i-unscheduled=ran 2 2 1 | interval completed | overdue | processed 2 | interval completed | overdue",
  "i-stands=earlier 2.1.0 never, before they end; grantless 2.1.1 retryable, 60 s after it failed; overdue 3.1.0 succeeded, before they end; resting 2.1.0 never, before they end; short 2.1.0 terminal, never; short-resting unscheduled, never | earlier 2.1.0 never, before they end; grantless 2.1.1 retryable, 60 s after it failed; overdue 3.1.0 succeeded, before they end; resting 2.1.0 never, before they end; short 2.1.0 terminal, never; short-resting unscheduled, never",
  "i-unreadable=ran 1 1 1 unreadable:credential-unreadable | interval completed | behind | failed | interval unfinished | behind",
  "i-damaged=ran 0 0 0 unmade:credential-damaged | interval completed |  | processed 0 | interval completed | ",
  "i-damaged-stands=unmade 2.1.0 terminal, never; unmade-resting unscheduled, never | unmade 2.1.0 terminal, never; unmade-resting unscheduled, never",
  "i-damaged-resumed=ran 0 0 0 unmade-resting:credential-damaged | interval completed |  | processed 0 | interval completed | ",
  "i-damaged-resumed-stands=unmade-resting 2.1.0 terminal, never | unmade-resting 2.1.0 terminal, never",
  "i-damaged-again=ran 0 0 0 | interval completed |  | processed 0 | interval completed | ",
  "j-killed=killed 1.1.1 never, held, now | refresh-killed",
  "j-killed-held=ran 0 0 0 | interval completed | ",
  "j-killed-lapsed=ran 1 1 0 | interval completed | ",
  "j-killed-lapsed-left=killed 1.1.1 retryable, 60 s after it failed | refresh-killed",
  "j-killed-then=ran 1 1 1 | interval completed | killed",
  "j-killed-then-left=killed 2.1.0 succeeded, before they end | refresh-killed",
  "j-cut-off=ran 1 1 1 | interval completed | cut-off",
  "j-cut-off-left=cut-off 2.1.0 succeeded, before they end | refresh-cut-off-2",
  "j-cut-off-twice=lease lost | minute unfinished | cut-off-twice",
  "j-cut-off-twice-left=cut-off-twice 2.1.0 succeeded, before they end | refresh-cut-off-twice-2",
  "j-stolen=lease lost | minute unfinished | stolen",
  "j-stolen-left=stolen 2.1.0 succeeded, before they end | refresh-stolen-2",
  "j-locked=ran 1 1 1 | interval completed | locked",
  "j-locked-left=locked 2.1.0 succeeded, before they end | refresh-locked-2",
  "j-locked-longer=ran 1 1 1 | interval completed | locked-longer",
  "j-locked-longer-left=locked-longer 2.1.0 succeeded, before they end | refresh-locked-longer-2",
  "j-locked-out=ran 2 0 0 locked-out:answer-lost | minute unfinished | locked-out",
  "j-locked-out-left=locked-out 1.1.1 never, held, now; not-asked 1.1.0 never, now | refresh-locked-out, refresh-not-asked",
  "j-locked-out-lapsed=ran 2 2 1 | interval completed | not-asked",
  "j-locked-out-lapsed-left=locked-out 1.1.1 retryable, 60 s after it failed; not-asked 2.1.0 succeeded, before they end | refresh-locked-out, refresh-not-asked",
  "j-unheard=ran 1 1 1 | interval completed | unheard",
  "j-unheard-left=unheard 2.1.0 succeeded, now | refresh-unheard-2",
  "j-unheard-still=ran 1 0 0 unheard:record-refused | interval completed | ",
  "j-unheard-then=ran 1 1 1 | interval completed | unheard-2",
  "j-unheard-then-left=unheard 3.1.0 succeeded, before they end | refresh-unheard-2",
  "k-together=five 2.1.0 succeeded, before they end; four 2.1.0 succeeded, before they end; one 2.1.0 succeeded, before they end; six 2.1.0 succeeded, before they end; three 2.1.0 succeeded, before they end; two 2.1.0 succeeded, before they end",
  "l-incumbent=processed 1 | interval completed | first",
  "l-native-waits=not due",
  "l-handback=ran 1 1 1 | interval completed | second | processed 1 | interval completed | second",
  "m-unscheduled=ran 0 0 0 | interval completed |  | processed 0 | interval completed | ",
  "m-scheduled=101 | 101",
  "m-due=ran 101 101 101 | interval completed | 101 sellers | processed 100 | interval completed | 100 sellers",
  "n-slow=ran 3 2 2 | minute unfinished | slow, slower",
  "n-then=ran 1 1 1 | interval completed | slowest",
  "n-left=slow 2.1.0 succeeded, before they end; slower 2.1.0 succeeded, before they end; slowest 2.1.0 succeeded, before they end | refresh-slow, refresh-slower, refresh-slowest",
];
