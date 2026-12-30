import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ConfigurationConsumer } from "@chase-sets/event-core/configuration-epoch";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  initializeConfigurationConsumer,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres/schema";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as authModule } from "../../../index";
import { createAuthSessionClosureRecoveryRunners } from "../../../support/runtime-support/session-closure-jobs";
import { createAuthSessionEpochs, type AuthSessionTopology } from "./owner-epochs";

const name = "auth_session_closure_recovery_runner_parity";
const job = "auth.session-closure-recovery";
const intervalMs = 60_000;
const contexts = ["auth", "marketplace", "control"] as const;
type ContextName = (typeof contexts)[number];
type Side = Record<ContextName, PgTransactionalPool>;
const roles = contexts.map((context) => "session_closure_recovery_" + context);
/** The one store that can be asked to close a key. */
const MARKETPLACE: ConfigurationConsumer = { storeId: "marketplace", incarnation: "marketplace-1" };
/** What took its place reads nothing for it. */
const REPLACED: ConfigurationConsumer = { storeId: "marketplace", incarnation: "marketplace-0" };
const ELSEWHERE: ConfigurationConsumer = { storeId: "elsewhere", incarnation: "elsewhere-1" };
const context = {
  tenantId: "tnt_auth",
  audit: { performedByUserId: "usr_a", forAccountId: "acc_a" },
} as EventStoreContext;

function configuration() {
  const url = process.env.SESSION_CLOSURE_RECOVERY_RUNNER_URL,
    marker = process.env.SESSION_CLOSURE_RECOVERY_RUNNER_MARKER,
    binary = process.env.SESSION_CLOSURE_RECOVERY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SESSION_CLOSURE_RECOVERY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_session_closure_recovery_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_session_closure_recovery_runner_parity$/u.test(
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
    throw new Error("invalid session closure recovery runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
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

/** Each context of each side has a pool of its own, as the contexts of a worker have. */
const poolNames = ["admin", ...["native", "incumbent"].flatMap((of) => contexts.map((context) => `${of}_${context}`))];
type Pools = Readonly<Record<string, PgTransactionalPool>>;

async function setup(pools: Pools, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(pools.admin!, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "session-closure-recovery-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of poolNames.slice(1)) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      const schema = "native_" + contexts[i]!;
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const side = (of: string) =>
    Object.fromEntries(
      contexts.map((context) => [context, schemaPool(pools[`${of}_${context}`]!, `${of}_${context}`)]),
    ) as Side;
  const [native, inc] = [side("native"), side("incumbent")];
  for (const { auth, marketplace, control } of [native, inc]) {
    // Auth's whole deployed schema, its migrations included.
    await bootstrapContextDatabase(authModule, auth);
    await auth.query(
      "INSERT INTO event_configuration_store_identity (singleton,store_id,incarnation) VALUES (true,'auth','auth-1')",
    );
    // Of Marketplace the job needs the journals that every store keeps, and what the store calls itself.
    await marketplace.query(eventCorePostgresSchemaSql);
    await initializeConfigurationConsumer(marketplace, MARKETPLACE);
    await control.query(platformControlPlaneSchemaSql);
  }
  await native.auth
    .query(`GRANT SELECT ON event_store_events,event_configuration_store_identity TO session_closure_recovery_auth;
        GRANT SELECT,INSERT ON event_configuration_guard_history TO session_closure_recovery_auth;
        GRANT SELECT,INSERT,UPDATE ON event_configuration_journal_heads TO session_closure_recovery_auth`);
  await native.marketplace
    .query(`GRANT SELECT ON event_configuration_store_identity TO session_closure_recovery_marketplace;
        GRANT SELECT,INSERT ON event_configuration_guard_history TO session_closure_recovery_marketplace;
        GRANT SELECT,INSERT,UPDATE ON event_configuration_journal_heads TO session_closure_recovery_marketplace`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO session_closure_recovery_control;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO session_closure_recovery_control`);
  return { native, inc, passwords };
}

/** The contexts a host cannot reach. It loses `lose` once another is asked something like `cut` and answers. */
type Reach = Readonly<{ without: Set<ContextName>; cut?: RegExp; lose?: ContextName }>;

function within(pool: PgTransactionalPool, of: ContextName, { without, cut, lose }: Reach): PgTransactionalPool {
  const reach = () => {
    if (without.has(of)) throw new Error("fixture context out of reach");
  };
  const ask = async <Row>(db: PgQueryable, sql: string, values?: readonly unknown[]) => {
    if (sql !== "ROLLBACK") reach();
    const result = await db.query<Row>(sql, values);
    if (lose && lose !== of && cut?.test(sql)) without.add(lose);
    return result;
  };
  return {
    query: <Row>(sql: string, values?: readonly unknown[]) => ask<Row>(pool, sql, values),
    async connect() {
      reach();
      const client = await pool.connect();
      return {
        query: <Row>(sql: string, values?: readonly unknown[]) => ask<Row>(client, sql, values),
        release: (error?: unknown) => client.release(error),
      };
    },
  };
}

/** Auth's epochs with the stores a host can ask. */
function epochsOf(side: Side, reach: Reach = { without: new Set() }, consumers = [MARKETPLACE]) {
  const marketplace = within(side.marketplace, "marketplace", reach);
  const routes: AuthSessionTopology = consumers.map((identity) => ({ identity, pool: marketplace }));
  const auth = within(side.auth, "auth", reach);
  return { auth, epochs: createAuthSessionEpochs(auth, routes) };
}

/** A worker of the incumbent. What its passes remember is lost with it. */
function workerOf(side: Side, without: readonly ContextName[] = []) {
  const { auth, epochs } = epochsOf(side, { without: new Set(without) });
  const runners = createAuthSessionClosureRecoveryRunners({
    services: { auth: { db: auth, sessionEpochs: epochs } },
    controlPlane: createPostgresPlatformControlPlane(side.control),
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return async () => {
    try {
      const { processed } = await leased(side.control, "closure-incumbent", () => runners[0]!.runOnce({} as never));
      return "closed " + processed;
    } catch (error) {
      return error instanceof Error && error.message === "session_closure_recovery_pending" ? "pending" : "failed";
    }
  };
}

async function leased<T>(control: PgQueryable, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + job, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async <Row = Record<string, unknown>>(db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

const journals = [
  "event_configuration_store_identity",
  "event_configuration_journal_heads",
  "event_configuration_guard_history",
];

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

/** The journals of both stores as they are stored, how many rows every table has, and how the last run ended. */
async function rowsOf({ auth, marketplace, control }: Side) {
  const found: Record<string, unknown> = {};
  for (const [of, db] of Object.entries({ auth, marketplace })) {
    for (const table of journals) {
      const rows = await all<{ row: string }>(db, `SELECT to_jsonb(t)::text AS row FROM ${table} t`);
      found[`${of}.${table}`] = rows.map(({ row }) => row).sort();
    }
    found[of + " counts"] = await counts(db);
  }
  found.runner = await all(
    control,
    "SELECT runner_name,coalesce(last_completed_at>=last_started_at,false) AS completed FROM platform_scheduled_runners",
  );
  return found;
}

type ProbeInput = Readonly<{ without?: readonly ContextName[]; interval?: number; passes?: number }>;
type Pass = Readonly<{ receipt: Promise<string>; kill: () => void }>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "session-closure-recovery-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = contexts.map((context, i): [ContextName, string] => {
        const u = new URL(config.url);
        u.username = roles[i]!;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return [context, u.href];
      });
      let started = 0;
      const start = ({ without = [], passes = 1, interval = passes > 1 ? 1 : intervalMs }: ProbeInput = {}): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 8192) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            urls: Object.fromEntries(urls.filter(([context]) => !without.includes(context))),
            marker: config.marker,
            interval,
            passes,
            // As every host names itself: another worker, not the one before.
            owner: "closure-native-" + ++started,
          }),
        );
        const receipt = done.then((ended) => {
          if (!ended) throw new Error("session closure recovery runner exited without receipt");
          const receipt: unknown = JSON.parse(result);
          if (typeof receipt !== "string") throw new Error("invalid runner receipt");
          return receipt;
        });
        return { receipt, kill: () => proc.kill("SIGKILL") };
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await start().receipt).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const digestOf = (key: string) => createHash("sha256").update(key).digest("hex");
const keyOf = (id: string) => "session/" + id;
const streamOf = (id: string) => "auth.session-" + id;
const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, n) => prefix + String(n + 1).padStart(String(count).length, "0"));

/** How far a closure came before whoever ended the sign-in was cut off. */
type Stage = "closing" | "closed-there" | "receipt" | "blocked";
type SignIn = Readonly<{
  stage?: Stage;
  /** The event that ended it, if one did. */
  end?: "auth.session.revoked" | "auth.session.expired" | null;
  consumers?: readonly ConfigurationConsumer[];
}>;

const config = configuration();
it.skipIf(!config)(
  "closes natively what is left of sign-ins that have ended as the incumbent does, whatever cut that short, through refusals, pages, lost leases and handback",
  async () => {
    if (!config) throw new Error("missing session closure recovery fixture");
    const { href } = config.url;
    const pools: Pools = createMultiContextTestPools(Object.fromEntries(poolNames.map((of) => [of, href])));
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc];
      const change = async (of: ContextName, sql: string, values: unknown[] = []) => {
        for (const side of sides) await side[of].query(sql, values);
      };
      /** The sign-in that a digest in a receipt stands for. */
      const known = new Map<string, string>();

      /** A sign-in that ended, with a closure that did not. */
      const signIn = async (id: string, options: SignIn = {}) => {
        const { stage = "closing", end = "auth.session.revoked", consumers = [MARKETPLACE] } = options;
        known.set(digestOf(keyOf(id)), id);
        const events = ["auth.session.started", ...(end ? [end] : [])];
        for (const side of sides) {
          await createPostgresEventStore({ pool: side.auth }).appendToStream({
            streamId: streamOf(id),
            expectedVersion: 0,
            context,
            events: events.map((eventType) => ({ eventType, payload: {} })) as never,
          });
          const source = await epochsOf(side, undefined, [...consumers]).epochs.source();
          for (const consumer of consumers) await source.registerConsumer(keyOf(id), consumer);
          await source.beginClosure(keyOf(id));
          if (stage === "closing") continue;
          if (stage === "receipt") {
            expect((await source.driveClosure(keyOf(id))).pendingConsumers).toEqual([]);
            continue;
          }
          // Marketplace is not reached, or Auth is lost once Marketplace has stored that it closed the key.
          const reach: Reach =
            stage === "blocked"
              ? { without: new Set(["marketplace"]) }
              : { without: new Set(), cut: /^COMMIT/u, lose: "auth" };
          const driving = (await epochsOf(side, reach).epochs.source()).driveClosure(keyOf(id));
          if (stage === "blocked") expect((await driving).pendingConsumers).toHaveLength(1);
          else await expect(driving).rejects.toThrow("out of reach");
        }
      };
      /** Leaves nothing of a phase for the next. */
      const forget = async (phase: string) => {
        for (const of of ["auth", "marketplace"] as const)
          for (const table of ["event_configuration_journal_heads", "event_configuration_guard_history"])
            await change(of, `DELETE FROM ${table} WHERE key LIKE $1`, [keyOf(phase + "-%")]);
      };

      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      /** A native receipt with the names of the sign-ins it failed at. */
      const named = (receipt: string) =>
        receipt
          .split("; ")
          .map((pass) => {
            const [ran, ...failed] = pass.split(/ (?=[0-9a-f]{64}:)/u);
            const codes = new Map<string, string[]>();
            for (const [digest, code] of failed.map((one) => one.split(":") as [string, string]))
              codes.set(code, [...(codes.get(code) ?? []), known.get(digest) ?? "unknown"]);
            return [ran, ...[...codes].sort().map(([code, ids]) => `${code}: ${ids.sort().join(" ")}`)].join(", ");
          })
          .join("; ");
      /** How the keys of a phase stand. */
      const reached = async (phase: string) => {
        const rows = await all<{ kind: string; count: number }>(
          native.auth,
          `SELECT record->>'kind' AS kind,count(*)::int AS count FROM event_configuration_journal_heads
            JOIN event_configuration_guard_history USING (role,key,sequence)
            WHERE role='source' AND key LIKE $1 GROUP BY 1 ORDER BY 1`,
          [keyOf(phase + "-%")],
        );
        return rows.map(({ kind, count }) => `${kind} ${count}`).join(", ");
      };
      const parity = async (tag: string) => expect(await rowsOf(native), tag).toEqual(await rowsOf(inc));
      const scheduled = () => change("control", "UPDATE platform_scheduled_runners SET next_run_at=now()");
      const ts = async (run = workerOf(inc)) => {
        await scheduled();
        return run();
      };

      await withProbe(config, passwords, async (start) => {
        const probe = (input?: ProbeInput) => start(input).receipt;
        /** The native job and the incumbent's over the same closures, each in one process. */
        const both = async (tag: string, { without = [] as ContextName[], passes = 1 } = {}) => {
          await scheduled();
          const ran = named(await probe({ without, passes }));
          const run = workerOf(inc, without);
          const closed: string[] = [];
          for (let pass = 0; pass < passes; pass += 1) closed.push(await ts(run));
          note(tag, ran, closed.join("; "), await reached(tag[0]!));
          await parity(tag);
        };

        // One worker runs the job at a time, and at most once in its interval.
        note("a-contended", await leased(native.control, "another-worker", () => probe()));
        await both("a-nothing");
        note("a-again", await probe(), await probe());
        for (const stage of ["closing", "closed-there", "receipt", "blocked"] as const) {
          await signIn("a-" + stage, { stage });
          await signIn("a-expired-" + stage, { stage, end: "auth.session.expired" });
        }
        await signIn("a-unread", { consumers: [] });
        // Whoever changes a sign-in that goes on finishes that closure.
        await signIn("a-active", { end: null });
        await both("a-stages");
        await both("a-none");
        for (const side of sides) {
          const source = await epochsOf(side).epochs.source();
          for (const id of ["a-closing", "a-closed-there", "a-receipt", "a-blocked"])
            expect(await source.status(keyOf(id))).toMatchObject({ status: "OPEN", epoch: 1 });
          expect(await source.status(keyOf("a-active"))).toMatchObject({ status: "PENDING", epoch: 0 });
        }
        await forget("a");
        console.info("a: schedule and stages");

        // Each of these keeps its key from being closed, and no other.
        await signIn("b-damaged");
        await signIn("b-elsewhere", { consumers: [ELSEWHERE] });
        await signIn("b-good");
        await signIn("b-guard", { stage: "closed-there" });
        await signIn("b-replaced", { consumers: [REPLACED] });
        await signIn("b-startless");
        const tamper = (of: ContextName, id: string) =>
          change(of, "UPDATE event_configuration_guard_history SET digest=repeat('0',64) WHERE key=$1 AND sequence=1", [
            keyOf(id),
          ]);
        await tamper("auth", "b-damaged");
        await tamper("marketplace", "b-guard");
        await change(
          "auth",
          "UPDATE event_store_events SET event_type='auth.session.account-switched' WHERE stream_id=$1 AND stream_version=1",
          [streamOf("b-startless")],
        );
        await both("b-refused");
        await both("b-again");
        await forget("b");
        console.info("b: refusals");

        // A pass ends at the fifth failure, and the next one of the same process goes on from there.
        for (const id of numbered("c-stuck-", 7)) await signIn(id, { consumers: [ELSEWHERE] });
        await signIn("c-well");
        await both("c-passes", { passes: 3 });
        await signIn("c-z");
        await both("c-another-process");
        await both("c-goes-on", { passes: 2 });
        await forget("c");
        console.info("c: failures and the next pass");

        // More keys than a page, none of which has anything left to close.
        await change(
          "auth",
          `WITH keys AS (SELECT 'session/d-'||lpad(n::text,4,'0') AS key FROM generate_series(1,2100) n),
              kept AS (INSERT INTO event_configuration_guard_history (role,key,sequence,record,digest)
                SELECT 'source',key,1,'{"kind":"APPLIED"}',repeat('0',64) FROM keys)
            INSERT INTO event_configuration_journal_heads (role,key,sequence,digest) SELECT 'source',key,1,repeat('0',64) FROM keys`,
        );
        await signIn("d-1000-first");
        await signIn("d-last");
        await both("d-pages");
        await forget("d");
        console.info("d: pages");

        // What Marketplace cannot be asked waits until it can.
        await signIn("e-closing");
        await signIn("e-receipt", { stage: "receipt" });
        await both("e-out-of-reach", { without: ["marketplace"] });
        await both("e-still", { without: ["marketplace"] });
        await both("e-back");
        await forget("e");
        console.info("e: Marketplace out of reach");

        /** Does `work` while a transaction keeps what `sql` locks. */
        const holding = async <T>(pool: PgTransactionalPool, sql: string, work: () => Promise<T>) => {
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            await client.query(sql);
            return await work();
          } finally {
            await client.query("ROLLBACK");
            client.release();
          }
        };
        const keyLock = (id: string) =>
          `SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:${keyOf(id)}',0))`;
        /** Waits until so many sessions of the native job, and of the fixture, wait for a lock. */
        const waiting = (count: number, others = 0) =>
          vi.waitFor(
            async () => {
              const rows = await all(
                pools.admin!,
                `SELECT count(*) FILTER (WHERE usename LIKE 'session_closure_recovery_%')::int AS native,count(*) FILTER (WHERE usename=current_user)::int AS others
                  FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`,
              );
              expect(rows).toEqual([{ native: count, others }]);
            },
            { timeout: 4_000, interval: 25 },
          );
        // The heads are written last in each store, so a pass that waits there has a transaction to lose.
        const heads = "LOCK TABLE event_configuration_journal_heads IN SHARE MODE";
        /** What came of a native pass that waited in Marketplace for `meanwhile`. */
        const heldUp = async (meanwhile: (pass: Pass) => Promise<unknown>) => {
          await scheduled();
          const { receipt } = await holding(native.marketplace, heads, async () => {
            const pass = start();
            const receipt = pass.receipt.catch(() => "killed");
            await waiting(1);
            await meanwhile(pass);
            return { receipt };
          });
          return receipt;
        };

        // Whoever ended the sign-in goes on with it while the job does, and it is closed once.
        await signIn("f-together");
        let other: Promise<boolean> | undefined;
        const raced = await heldUp(async () => {
          other = epochsOf(native).epochs.closeEndedSession(keyOf("f-together"));
          await waiting(1, 1);
          note("f-second", await start().receipt);
        });
        expect(await other).toBe(true);
        expect(raced).toMatch(/^ran 1 1 [01]$/u);
        note("f-together", await ts(), await reached("f"));
        await parity("f-together");

        // Killed, or without its lease, in the middle of a transaction: that one is undone.
        const cutOff = async (id: string, end: (pass: Pass) => Promise<unknown>) => {
          await signIn(id);
          const ended = await heldUp(end);
          await vi.waitFor(async () => {
            const left = "SELECT 1 FROM pg_stat_activity WHERE usename LIKE 'session_closure_recovery_%'";
            expect(await all(pools.admin!, left)).toEqual([]);
          });
          await native.control.query("DELETE FROM platform_control_leases");
          expect(
            await all(native.marketplace, "SELECT 1 FROM event_configuration_guard_history WHERE key=$1", [keyOf(id)]),
          ).toEqual([]);
          note(id, ended, await reached("f"));
          await both(id + "-after");
        };
        await cutOff("f-killed", async (pass) => pass.kill());
        await cutOff("f-stolen", async () => {
          await native.control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        });
        // One that somebody holds for longer than the job waits is left for a later pass, and the others are not.
        for (const id of ["f-u-free", "f-u-held", "f-u-other"]) await signIn(id);
        await scheduled();
        note("f-held", named(await holding(native.auth, keyLock("f-u-held"), () => probe())), await reached("f"));
        await scheduled();
        note("f-released", named(await probe()), await ts(), await reached("f"));
        await parity("f-released");
        await forget("f");
        console.info("f: concurrency, crash and lost lease");

        // Either finishes what the other began, on the same rows.
        await signIn("g-1");
        await ts(workerOf(native, ["marketplace"]));
        await ts(workerOf(inc, ["marketplace"]));
        await parity("g-incumbent-began");
        await both("g-native-ended");
        await signIn("g-2");
        await both("g-native-began", { without: ["marketplace"] });
        await scheduled();
        note("g-incumbent-ended", await workerOf(native)(), await ts(), await reached("g"));
        await parity("g-incumbent-ended");
        console.info("g: handover and handback");

        expect(await all(native.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// How many keys the native job was to close, how many are closed and how many it closed itself, and which it failed
// at by why; what the incumbent made of the same ones; and how the phase's keys stand, on both.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-nothing=ran 0 0 0 | closed 0 | ",
  "a-again=ran 0 0 0 | not due",
  "a-stages=ran 9 9 9 | closed 9 | APPLIED 9, CLOSING 1",
  "a-none=ran 0 0 0 | closed 0 | APPLIED 9, CLOSING 1",
  "b-refused=ran 6 1 1, closure-pending: b-elsewhere b-guard b-replaced, record-refused: b-damaged b-startless | pending | APPLIED 1, BLOCKED 3, CLOSING 2",
  "b-again=ran 5 0 0, closure-pending: b-elsewhere b-guard b-replaced, record-refused: b-damaged b-startless | pending | APPLIED 1, BLOCKED 3, CLOSING 2",
  "c-passes=ran 5 0 0, closure-pending: c-stuck-1 c-stuck-2 c-stuck-3 c-stuck-4 c-stuck-5; ran 3 1 1, closure-pending: c-stuck-6 c-stuck-7; ran 5 0 0, closure-pending: c-stuck-1 c-stuck-2 c-stuck-3 c-stuck-4 c-stuck-5 | pending; pending; pending | APPLIED 1, BLOCKED 7",
  "c-another-process=ran 5 0 0, closure-pending: c-stuck-1 c-stuck-2 c-stuck-3 c-stuck-4 c-stuck-5 | pending | APPLIED 1, BLOCKED 7, CLOSING 1",
  "c-goes-on=ran 5 0 0, closure-pending: c-stuck-1 c-stuck-2 c-stuck-3 c-stuck-4 c-stuck-5; ran 3 1 1, closure-pending: c-stuck-6 c-stuck-7 | pending; pending | APPLIED 2, BLOCKED 7",
  "d-pages=ran 2 2 2 | closed 2 | APPLIED 2102",
  "e-out-of-reach=ran 2 1 1, closure-pending: e-closing | pending | APPLIED 1, BLOCKED 1",
  "e-still=ran 1 0 0, closure-pending: e-closing | pending | APPLIED 1, BLOCKED 1",
  "e-back=ran 1 1 1 | closed 1 | APPLIED 2",
  "f-second=contended",
  "f-together=closed 1 | APPLIED 1",
  "f-killed=killed | APPLIED 1, CLOSING 1",
  "f-killed-after=ran 1 1 1 | closed 1 | APPLIED 2",
  "f-stolen=lease lost | APPLIED 2, CLOSING 1",
  "f-stolen-after=ran 1 1 1 | closed 1 | APPLIED 3",
  "f-held=ran 3 2 2, record-unavailable: f-u-held | APPLIED 5, CLOSING 1",
  "f-released=ran 1 1 1 | closed 3 | APPLIED 6",
  "g-native-ended=ran 1 1 1 | closed 1 | APPLIED 1",
  "g-native-began=ran 1 0 0, closure-pending: g-2 | pending | APPLIED 1, BLOCKED 1",
  "g-incumbent-ended=closed 1 | closed 1 | APPLIED 2",
];
