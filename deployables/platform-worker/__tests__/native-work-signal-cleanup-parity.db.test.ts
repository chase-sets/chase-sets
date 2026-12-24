import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import {
  createWorkSignalCleanupRunner,
  WORK_SIGNAL_CLEANUP_RUNNER_NAME,
} from "@chase-sets/platform-runtime/projection-wake-scheduler";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";

const admin = "work_signal_cleanup_runner_parity";
const intervalMs = 60_000;
type Runtime = "native" | "incumbent";
const RUNTIMES = ["native", "incumbent"] as const;
const database = (runtime: Runtime) => `work_signals_${runtime}_control`;
const ROLE = "work_signals_control";
const TABLES = [
  "platform_projection_wake_intents",
  "platform_projection_checkpoint_readiness",
  "platform_projection_checkpoint_waiters",
] as const;

function configuration() {
  const url = process.env.WORK_SIGNAL_CLEANUP_RUNNER_URL,
    marker = process.env.WORK_SIGNAL_CLEANUP_RUNNER_MARKER,
    binary = process.env.WORK_SIGNAL_CLEANUP_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.WORK_SIGNAL_CLEANUP_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/work_signal_cleanup_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/work_signal_cleanup_runner_parity$/u.test(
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
    throw new Error("invalid work signal cleanup runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}
type Configuration = NonNullable<ReturnType<typeof configuration>>;
type Pools = Readonly<Record<Runtime, PgTransactionalPool>>;

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** A runtime's control plane, as the fixture's superuser or as the worker's role. */
function urlOf(config: Configuration, runtime: Runtime, password?: string) {
  const u = new URL(config.url);
  u.pathname = "/" + database(runtime);
  if (password) {
    u.username = ROLE;
    u.password = password;
  }
  return u.href;
}

const INTENTS = `INSERT INTO platform_projection_wake_intents
  (wake_intent_id,coalescing_key,source_context_name,target_context_name,projection_name,checkpoint_key,required_position,
   priority_lane,origin,state,claim_owner_id,claimed_required_position,claimed_until,next_eligible_at,created_at,updated_at,expires_at)`;
const READINESS = `INSERT INTO platform_projection_checkpoint_readiness
  (checkpoint_key,source_context_name,target_context_name,projection_name,ready_position,recorded_at,expires_at)`;
const WAITERS = `INSERT INTO platform_projection_checkpoint_waiters
  (waiter_id,checkpoint_key,source_context_name,target_context_name,projection_name,required_position,origin,created_at,expires_at,satisfied_at)`;

/** Intents in `state` by name, each due a moment after the one before it. */
const intents = (names: string, state: string, age: string) =>
  `${INTENTS} SELECT name,name,'identity','auth','p','c',1,'hot','relay','${state}',NULL,NULL,NULL,at,at,at,
    at-interval '${age}'+n*interval '1 millisecond' FROM (SELECT $1::timestamptz AS at,name,n FROM ${names} WITH ORDINALITY AS listed(name,n)) seeded`;

/** Every state, claim and expiry; readiness and waiters on both sides of each limit. */
async function seed(db: PgQueryable, at: string) {
  await db.query(
    `${INTENTS} SELECT id,id,'identity','auth','p','c',1,'hot','relay',state,'owner',1,at+claimed::interval,at,at,at,
        at+expires::interval+n*interval '1 millisecond'
      FROM (SELECT $1::timestamptz AS at,concat_ws(':',state,expires,COALESCE(claimed,'none')) AS id,state,expires,claimed,
          row_number() OVER (ORDER BY state,expires,claimed) AS n
        FROM unnest(ARRAY['queued','claimed','completed','failed','expired']) state,
          unnest(ARRAY['-2 hours','-1 minute','1 hour']) expires, unnest(ARRAY[NULL,'-10 minutes','30 minutes']) claimed) seeded`,
    [at],
  );
  await db.query(
    `${READINESS} SELECT 'c:' || expires,'identity','auth','p',1,$1::timestamptz,$1::timestamptz+expires::interval
      FROM unnest(ARRAY['-2 hours','-1 minute','1 hour']) expires`,
    [at],
  );
  await db.query(
    `${WAITERS} SELECT concat_ws(':',expires,COALESCE(satisfied,'none')),'c','identity','auth','p',1,'api-wait',$1::timestamptz,
        $1::timestamptz+expires::interval,$1::timestamptz+satisfied::interval
      FROM unnest(ARRAY['-2 hours','-1 minute','1 hour']) expires, unnest(ARRAY[NULL,'-10 minutes','30 minutes']) satisfied`,
    [at],
  );
}

async function setup(raw: PgTransactionalPool, config: Configuration) {
  const password = randomBytes(32).toString("hex");
  expect(
    await all(
      raw,
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$3
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'work\\_signals\\_%')
        AND NOT EXISTS (SELECT FROM pg_database WHERE datname LIKE 'work\\_signals\\_%') AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [admin, "work-signal-cleanup-runner-parity:" + config.marker, config.major],
    ),
  ).toEqual([{ fresh: true }]);
  await raw.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${password}'`);
  await raw.query("CREATE DATABASE " + database("native"));
  const pools = createMultiContextTestPools({ control: urlOf(config, "native") });
  try {
    await pools.control.query(platformControlPlaneSchemaSql);
    await seed(pools.control, new Date().toISOString());
    await pools.control.query(`GRANT SELECT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
    await pools.control.query(
      `GRANT INSERT ON platform_control_leases,platform_control_lease_fencing_tokens,platform_scheduled_runners TO ${ROLE}`,
    );
  } finally {
    await closeMultiContextTestPools(pools);
  }
  // The incumbent starts from the same rows.
  await raw.query(`CREATE DATABASE ${database("incumbent")} TEMPLATE ${database("native")}`);
  await raw.query(`COMMENT ON DATABASE ${database("native")} IS 'work-signal-cleanup-runner-parity:${config.marker}'`);
  return password;
}

/** One pass of the worker's own runner over a runtime's control plane, under the worker's role and the job's lease. */
async function incumbent(config: Configuration, password: string, runtime: Runtime) {
  const pools = createMultiContextTestPools({ control: urlOf(config, runtime, password) });
  try {
    let cleaned = "";
    const runner = createWorkSignalCleanupRunner({
      controlPlane: createPostgresPlatformControlPlane(pools.control),
      workSignalStore: createPostgresWorkSignalStore(pools.control),
      intervalMs,
      observer: {
        workSignalCleanupCompleted: ({ result }) => {
          const { reclaimedOrphanTransactions: ended, reclaimedPinnedWakeIntents: freed } = result;
          cleaned = ` expired ${result.expiredWakeIntents} ended ${ended} freed ${freed} pinned ${result.remainingPinnedWakeIntents}`;
        },
      },
    });
    const result = await tryRunWithRenewedLease(
      createPostgresWorkerLeasePort(pools.control),
      {
        leaseName: "job:" + WORK_SIGNAL_CLEANUP_RUNNER_NAME,
        ownerId: "work-signals-incumbent",
        ttlMs: 20_000,
        renewIntervalMs: 1_500,
      },
      () =>
        runner.runOnce().then(
          ({ processed }) => `processed ${processed}`,
          () => "threw",
        ),
    );
    if (!result.acquired) throw new Error("incumbent could not acquire the job's lease");
    return result.result + cleaned;
  } finally {
    await closeMultiContextTestPools(pools);
  }
}

/** Every row of the three tables, but when an intent expired. */
const contents = async (db: PgQueryable) =>
  Promise.all(
    TABLES.map((table) =>
      all(
        db,
        `SELECT (to_jsonb(t)-'updated_at')::text AS row FROM ${table} t ORDER BY (to_jsonb(t)-'updated_at')::text COLLATE "C"`,
      ),
    ),
  );
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        COALESCE(last_completed_at>=last_started_at,false) AS completed,last_started_at>now()-interval '5 minutes' AS recent
        FROM platform_scheduled_runners ORDER BY runner_name COLLATE "C"`,
  );
const states = async (db: PgQueryable, pattern: string) =>
  (
    await all(
      db,
      `SELECT wake_intent_id || ' ' || state AS held FROM platform_projection_wake_intents
        WHERE wake_intent_id ~ $1 ORDER BY wake_intent_id COLLATE "C"`,
      [pattern],
    )
  ).map(({ held }) => held);

/** A transaction that holds the rows of the named intents and then sits idle. */
async function holding(pool: PgTransactionalPool, names: readonly string[]) {
  const client = await pool.connect();
  let ended = false;
  (client as unknown as NodeJS.EventEmitter).on("error", () => (ended = true));
  await client.query("SET idle_in_transaction_session_timeout=0");
  await client.query("BEGIN");
  await client.query(
    "SELECT wake_intent_id FROM platform_projection_wake_intents WHERE wake_intent_id=ANY($1::text[]) FOR UPDATE",
    [names],
  );
  return {
    alive: () =>
      client.query("SELECT 1").then(
        () => !ended,
        () => false,
      ),
    release: async () => {
      await client.query("ROLLBACK").catch(() => undefined);
      (client as unknown as { release: (error?: Error) => void }).release(new Error("done"));
    },
  };
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: Configuration,
  password: string,
  work: (probe: () => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "work-signal-cleanup-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const u = new URL(urlOf(config, "native", password));
      u.hostname = "localhost";
      u.port = String(proxy.port);
      u.search = new URLSearchParams({
        sslmode: "verify-full",
        uselibpqcompat: "true",
        sslrootcert: fixtureCaPath(dir),
      }).toString();
      // Neither this database nor its role exists, so a pass that opened its target would fail.
      const catalog = new URL(u);
      catalog.pathname = "/work_signals_native_catalog";
      catalog.username = "work_signals_catalog";
      const urls = { catalog: catalog.href, control: u.href };
      const probe = async () => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 2_048) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ urls, marker: config.marker, interval: intervalMs }));
        if (!(await done)) throw new Error("work signal cleanup runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string") throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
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
  "clears the same intents, readiness, waiters and orphaned locks from the control plane natively, with the incumbent's lease, claim, failures and handback",
  async () => {
    if (!config) throw new Error("missing work signal cleanup fixture");
    const { admin: raw } = createMultiContextTestPools({ admin: config.url.href });
    const opened: Record<string, PgTransactionalPool>[] = [];
    try {
      const password = await setup(raw, config);
      const open = (as?: string) => {
        const pools = createMultiContextTestPools({
          native: urlOf(config, "native", as),
          incumbent: urlOf(config, "incumbent", as),
        });
        opened.push(pools);
        return pools as Pools;
      };
      const pools = open();
      const worker = open(password);
      const both = async (sql: string, values: readonly unknown[] = []) => {
        for (const runtime of RUNTIMES) await pools[runtime].query(sql, values);
      };
      const due = () => both("UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 second'");
      const at = () => [new Date().toISOString()];
      const same = async () => {
        expect(await contents(pools.native)).toEqual(await contents(pools.incumbent));
        expect(await schedules(pools.native)).toEqual(await schedules(pools.incumbent));
      };
      const receipts: string[] = [];
      await same();

      await withProbe(config, password, async (probe) => {
        const pass = async (name: string) => {
          receipts.push(`${name}=${await probe()} | ${await incumbent(config, password, "incumbent")}`);
        };
        // Another worker holds the job's lease.
        await tryRunWithRenewedLease(
          createPostgresWorkerLeasePort(pools.native),
          {
            leaseName: "job:" + WORK_SIGNAL_CLEANUP_RUNNER_NAME,
            ownerId: "elsewhere",
            ttlMs: 20_000,
            renewIntervalMs: 1_500,
          },
          async () => receipts.push("contended=" + (await probe())),
        );
        expect(await schedules(pools.native)).toEqual([]);

        // Each table has something to delete and something to keep.
        await pass("first");
        await same();
        const [intentsLeft, readinessLeft, waitersLeft] = await contents(pools.native);
        // Those still in time, and overdue claims still held or without an end.
        expect(await states(pools.native, "^[a-z]+:-")).toEqual([
          "claimed:-1 minute:30 minutes claimed",
          "claimed:-1 minute:none claimed",
          "claimed:-2 hours:30 minutes claimed",
          "claimed:-2 hours:none claimed",
        ]);
        expect([intentsLeft!.length, readinessLeft!.length, waitersLeft!.length]).toEqual([19, 1, 2]);

        // Neither runs again before its minute, on its own claim or the other's.
        receipts.push(`again=${await probe()} | ${await incumbent(config, password, "native")}`);
        await due();
        await pass("rest");
        await same();

        // More than one statement takes: the oldest go first.
        const many = "(SELECT 'many:' || lpad(i::text,3,'0') AS name FROM generate_series(1,505) i ORDER BY i)";
        const listed = `ROWS FROM (unnest(ARRAY${many}))`;
        const now = at();
        await both(intents(listed, "queued", "1 hour"), now);
        await both(
          `${WAITERS} SELECT name,'c','identity','auth','p',1,'relay',$1::timestamptz,$1::timestamptz-interval '1 hour'+n*interval '1 millisecond',NULL
            FROM ${listed} WITH ORDINALITY AS listed(name,n)`,
          now,
        );
        await due();
        await pass("full");
        await same();
        expect(await states(pools.native, "^many:")).toEqual(
          ["501", "502", "503", "504", "505"].map((n) => `many:${n} queued`),
        );
        await due();
        await pass("remainder");
        await same();
        expect(await states(pools.native, "^many:")).toEqual([]);

        // Transactions that hold overdue intents: one of the worker's role has
        // sat idle for over a minute, another only just began, and a third is
        // another role's.
        const held = ["pin:other", "pin:orphan-a", "pin:orphan-b", "pin:recent"];
        await both(intents(`unnest(ARRAY['${held.join("','")}'])`, "queued", "1 hour"), at());
        const orphans = [],
          others = [];
        for (const runtime of RUNTIMES) {
          orphans.push(await holding(worker[runtime], ["pin:orphan-a", "pin:orphan-b"]));
          others.push(await holding(pools[runtime], ["pin:other"]));
        }
        await sleep(61_000);
        for (const runtime of RUNTIMES) others.push(await holding(worker[runtime], ["pin:recent"]));
        await due();
        await pass("pinned");
        await same();
        expect(await states(pools.native, "^pin:")).toEqual(["pin:other queued", "pin:recent queued"]);
        expect(await Promise.all(orphans.map((session) => session.alive()))).toEqual([false, false]);
        expect(await Promise.all(others.map((session) => session.alive()))).toEqual([true, true, true, true]);
        for (const session of [...orphans, ...others]) await session.release();
        await due();
        await pass("released");
        await same();
        expect(await states(pools.native, "^pin:")).toEqual([]);

        // A task that fails leaves the run uncompleted.
        await both(
          `${READINESS} VALUES ('late','identity','auth','p',1,$1::timestamptz,$1::timestamptz-interval '1 minute')`,
          at(),
        );
        await both(`REVOKE DELETE ON platform_projection_checkpoint_readiness FROM ${ROLE}`);
        await due();
        await pass("failing");
        await same();
        await both(`GRANT DELETE ON platform_projection_checkpoint_readiness TO ${ROLE}`);

        // The native pass expires and deletes intents together or not at all.
        await both(intents("unnest(ARRAY['late'])", "queued", "1 hour"), at());
        await both(`REVOKE DELETE ON platform_projection_wake_intents FROM ${ROLE}`);
        await due();
        await pass("undeleted");
        expect(await states(pools.native, "^late$")).toEqual(["late queued"]);
        expect(await states(pools.incumbent, "^late$")).toEqual(["late expired"]);
        await both(`GRANT DELETE ON platform_projection_wake_intents TO ${ROLE}`);
        await due();
        await pass("recovered");
        await same();
        expect(await states(pools.native, "^late$")).toEqual([]);
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      for (const pools of opened) await closeMultiContextTestPools(pools);
      await closeMultiContextTestPools({ admin: raw });
    }
  },
  600_000,
);

const RECEIPTS: readonly string[] = [
  "contended=contended",
  "first=ran 3 3 3 | processed 49 expired 14 ended 0 freed 0 pinned 0",
  "again=not due | processed 0",
  "rest=ran 3 3 0 | processed 0 expired 0 ended 0 freed 0 pinned 0",
  "full=ran 3 1 0 platform-control.checkpoint-waiters.batch-full platform-control.wake-intents.batch-full | processed 1500 expired 500 ended 0 freed 0 pinned 0",
  "remainder=ran 3 3 2 | processed 15 expired 5 ended 0 freed 0 pinned 0",
  "pinned=ran 3 2 0 platform-control.wake-intents.pinned | processed 4 expired 2 ended 1 freed 2 pinned 2",
  "released=ran 3 3 1 | processed 4 expired 2 ended 0 freed 0 pinned 0",
  "failing=ran 3 2 0 platform-control.checkpoint-readiness | threw",
  "undeleted=ran 3 2 1 platform-control.wake-intents | threw",
  "recovered=ran 3 3 1 | processed 2 expired 0 ended 0 freed 0 pinned 0",
];
