import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import {
  pruneExpiredRealtimePatchesWithAdvisoryLock as pruneExpiredRealtimePatches,
  readRealtimePatches,
  realtimeOutboxSchemaSql,
  recordRealtimeProjectionPatch,
} from "@chase-sets/platform-runtime/realtime";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";

const admin = "realtime_outbox_cleanup_runner_parity";
const JOB = "discovery.realtime-outbox-cleanup";
const intervalMs = 60_000;
const SIDES = ["discovery", "control"] as const;
type Side = (typeof SIDES)[number];
type Runtime = "native" | "incumbent";
type Passwords = Readonly<Record<Side, string>>;
const database = (runtime: Runtime, side: Side) => `realtime_outbox_${runtime}_${side}`;
const role = (side: Side) => `realtime_outbox_${side}`;
const TABLES = [
  "realtime_projection_outbox",
  "realtime_projection_outbox_topics",
  "realtime_projection_topic_heads",
  "realtime_projection_outbox_retention",
] as const;

function configuration() {
  const url = process.env.REALTIME_OUTBOX_CLEANUP_RUNNER_URL,
    marker = process.env.REALTIME_OUTBOX_CLEANUP_RUNNER_MARKER,
    binary = process.env.REALTIME_OUTBOX_CLEANUP_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.REALTIME_OUTBOX_CLEANUP_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/realtime_outbox_cleanup_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/realtime_outbox_cleanup_runner_parity$/u.test(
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
    throw new Error("invalid realtime outbox cleanup runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}
type Configuration = NonNullable<ReturnType<typeof configuration>>;

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** One of a runtime's databases, as the fixture's superuser or as the worker's role. */
function urlOf(config: Configuration, runtime: Runtime, side: Side, password?: string) {
  const u = new URL(config.url);
  u.pathname = "/" + database(runtime, side);
  if (password) {
    u.username = role(side);
    u.password = password;
  }
  return u.href;
}

async function setup(raw: PgTransactionalPool, config: Configuration): Promise<Passwords> {
  expect(
    await all(
      raw,
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$3
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'realtime\\_outbox\\_%' AND rolname<>$1)
        AND NOT EXISTS (SELECT FROM pg_database WHERE datname LIKE 'realtime\\_outbox\\_%' AND datname<>$1) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [admin, "realtime-outbox-cleanup-runner-parity:" + config.marker, config.major],
    ),
  ).toEqual([{ fresh: true }]);
  const passwords = {
    discovery: randomBytes(32).toString("hex"),
    control: randomBytes(32).toString("hex"),
  };
  for (const side of SIDES) {
    await raw.query(`CREATE ROLE ${role(side)} LOGIN PASSWORD '${passwords[side]}'`);
    await raw.query("CREATE DATABASE " + database("native", side));
    await raw.query(
      `COMMENT ON DATABASE ${database("native", side)} IS 'realtime-outbox-cleanup-runner-parity:${config.marker}'`,
    );
  }
  const pools = createMultiContextTestPools({
    discovery: urlOf(config, "native", "discovery"),
    control: urlOf(config, "native", "control"),
  });
  try {
    await pools.discovery.query(realtimeOutboxSchemaSql);
    await pools.control.query(platformControlPlaneSchemaSql);
    await pools.discovery.query(
      `GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role("discovery")}`,
    );
    await pools.control.query(`GRANT SELECT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role("control")}`);
    await pools.control.query(
      `GRANT INSERT ON platform_control_leases,platform_control_lease_fencing_tokens,platform_scheduled_runners TO ${role("control")}`,
    );
  } finally {
    await closeMultiContextTestPools(pools);
  }
  await raw.query(`CREATE DATABASE ${database("incumbent", "discovery")} TEMPLATE ${database("native", "discovery")}`);
  return passwords;
}

const HOUR = 60 * 60 * 1_000;
/** Stores a patch as a projection does, one that expires `expiresInMs` from `at`. */
const store = (db: PgQueryable, at: number, key: string, topics: readonly string[], expiresInMs: number) =>
  recordRealtimeProjectionPatch(db, {
    sourceGlobalPosition: "1",
    projectionName: "items",
    patchKey: key,
    topics,
    patch: {
      kind: "projection.patch",
      context: "discovery",
      projection: "items",
      topics,
      changes: [{ op: "remove", entity: "item", id: key }],
    },
    recordedAt: new Date(at - HOUR).toISOString(),
    retentionMs: HOUR + expiresInMs,
  });

/** `count` expired patches, two for each topic, stored at once. */
const MANY = `WITH patches AS (
  INSERT INTO realtime_projection_outbox (source_global_position,projection_name,patch_key,topics,payload_json,payload_kind,
    payload_context,payload_projection,payload_bytes,recorded_at,expires_at)
  SELECT 2,'items',$2::text || ':' || n,'[]','{}','projection.patch','discovery','items',2,$1::timestamptz-interval '2 days',
    $1::timestamptz-interval '1 day'+n*interval '1 millisecond'
  FROM generate_series(1,$3::int) n ORDER BY n
  RETURNING outbox_id,patch_key
), named AS (
  SELECT outbox_id,$2::text || ':' || (split_part(patch_key,':',2)::int + 1) / 2 AS topic FROM patches
), topics AS (
  INSERT INTO realtime_projection_outbox_topics (topic,outbox_id) SELECT topic,outbox_id FROM named
)
INSERT INTO realtime_projection_topic_heads (topic,outbox_id,updated_at)
  SELECT topic,max(outbox_id),$1::timestamptz FROM named GROUP BY topic`;

/** Every row of the four tables, but when the watermark was last moved. */
const contents = (db: PgQueryable) =>
  Promise.all(
    TABLES.map(async (table) =>
      (
        await all(
          db,
          `SELECT ${table.endsWith("_retention") ? "(to_jsonb(t)-'updated_at')" : "to_jsonb(t)"}::text AS row FROM ${table} t ORDER BY 1`,
        )
      ).map(({ row }) => row),
    ),
  );
const patches = async (db: PgQueryable) =>
  (await all(db, "SELECT patch_key FROM realtime_projection_outbox ORDER BY outbox_id")).map(
    ({ patch_key }) => patch_key,
  );
const heads = async (db: PgQueryable) =>
  (
    await all(
      db,
      `SELECT h.topic || ' ' || o.patch_key AS head FROM realtime_projection_topic_heads h
        JOIN realtime_projection_outbox o USING (outbox_id) ORDER BY h.topic COLLATE "C"`,
    )
  ).map(({ head }) => head);
const schedule = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,COALESCE(last_completed_at>=last_started_at,false) AS completed FROM platform_scheduled_runners`,
  );

/** Runs `work` while another transaction has done `held` and not ended; it then commits. */
async function beside(
  pool: PgTransactionalPool,
  held: (db: PgQueryable) => Promise<unknown>,
  work: () => Promise<void>,
) {
  await withPgTransaction(pool, async (client) => {
    await held(client);
    await work();
  });
}
/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: Configuration,
  passwords: Passwords,
  work: (probe: () => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "realtime-outbox-cleanup-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urlFor = (side: Side) => {
        const u = new URL(urlOf(config, "native", side, passwords[side]));
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      };
      const urls = { discovery: urlFor("discovery"), control: urlFor("control") };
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
        if (!(await done)) throw new Error("realtime outbox cleanup runner exited without receipt");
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
  "deletes the same expired patches as the platform API's own cleanup, beside it and beside projections that store more",
  async () => {
    if (!config) throw new Error("missing realtime outbox cleanup fixture");
    const { admin: raw } = createMultiContextTestPools({ admin: config.url.href });
    let opened: Record<string, PgTransactionalPool> = {};
    try {
      const passwords = await setup(raw, config);
      const pools = createMultiContextTestPools({
        native: urlOf(config, "native", "discovery"),
        incumbent: urlOf(config, "incumbent", "discovery"),
        control: urlOf(config, "native", "control"),
      });
      opened = pools;
      const { native, incumbent, control } = pools;
      const both = async (work: (db: PgTransactionalPool) => Promise<unknown>) => {
        for (const db of [native, incumbent]) await work(db);
      };
      const due = () => control.query("UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 second'");
      const same = async () => expect(await contents(native)).toEqual(await contents(incumbent));
      const receipts: string[] = [];
      const at = Date.now();

      await both(async (db) => {
        await store(db, at, "old-a", ["item:a", "public:market"], -2 * HOUR);
        await store(db, at, "old-b", ["item:b", "public:market"], -HOUR);
        await store(db, at, "kept-b", ["item:b", "public:market"], HOUR);
        await store(db, at, "kept-c", ["item:c"], HOUR);
      });
      await same();

      await withProbe(config, passwords, async (probe) => {
        const pass = async (name: string) => receipts.push(`${name}=${await probe()}`);
        const cursorAt = async (outboxId: string) => {
          const stores = [{ contextName: "discovery", db: native }];
          const read = await readRealtimePatches(stores, ["public:market"], { discovery: outboxId }, 10, {
            pruneExpired: false,
          });
          return [read.expiredContexts, read.messages.map(({ outboxId: id }) => id)];
        };

        // Another worker holds the job's lease.
        await tryRunWithRenewedLease(
          createPostgresWorkerLeasePort(control),
          { leaseName: "job:" + JOB, ownerId: "elsewhere", ttlMs: 20_000, renewIntervalMs: 1_500 },
          () => pass("contended"),
        );
        expect(await schedule(control)).toEqual([]);

        // A reader is told that patches it has not seen are gone, and no other is.
        await pass("first");
        await pruneExpiredRealtimePatches(incumbent);
        await same();
        expect(await patches(native)).toEqual(["kept-b", "kept-c"]);
        expect(await heads(native)).toEqual(["item:b kept-b", "item:c kept-c", "public:market kept-b"]);
        expect(await cursorAt("1")).toEqual([["discovery"], []]);
        expect(await cursorAt("2")).toEqual([[], ["3"]]);
        expect(await schedule(control)).toEqual([{ runner_name: JOB, interval_ms: intervalMs, completed: true }]);
        await pass("again");

        await due();
        await pass("nothing");
        await same();

        // More than one transaction takes.
        await both((db) => db.query(MANY, [new Date(at).toISOString(), "many", 4_500]));
        await due();
        await pass("many");
        await pruneExpiredRealtimePatches(incumbent);
        await same();
        expect(await patches(native)).toEqual(["kept-b", "kept-c"]);

        // The platform API is cleaning up.
        await both(async (db) => {
          await store(db, at, "old-c", ["item:c", "item:d"], -HOUR);
          await store(db, at, "old-e", ["item:e"], -HOUR);
          await store(db, at, "old-f", ["item:f"], -HOUR);
        });
        await due();
        const ALL = ["kept-b", "kept-c", "old-c", "old-e", "old-f"];
        await beside(
          native,
          (db) => db.query("SELECT pg_advisory_xact_lock(8873012201)"),
          async () => void (await pass("locked")),
        );
        expect(await patches(native)).toEqual(ALL);

        // Someone holds a patch, or the head of one of its topics: only that patch waits.
        await due();
        await beside(
          native,
          async (db) => {
            await db.query("SELECT FROM realtime_projection_outbox WHERE patch_key='old-e' FOR UPDATE");
            await db.query("SELECT FROM realtime_projection_topic_heads WHERE topic='item:d' FOR UPDATE");
          },
          async () => void (await pass("held")),
        );
        expect(await patches(native)).toEqual(["kept-b", "kept-c", "old-c", "old-e"]);
        expect(await heads(native)).toEqual([
          "item:b kept-b",
          "item:c old-c",
          "item:d old-c",
          "item:e old-e",
          "public:market kept-b",
        ]);

        // A projection stores a patch on the topic of an expired one, and on that one's key.
        const appended = async (db: PgQueryable) => {
          await store(db, at, "new-d", ["item:d"], HOUR);
          await store(db, at, "old-e", ["item:e"], HOUR);
        };
        await due();
        await beside(native, appended, async () => void (await pass("stored")));
        await withPgTransaction(incumbent, appended);
        expect(await patches(native)).toEqual(["kept-b", "kept-c", "old-c", "old-e", "new-d"]);
        await due();
        await pass("released");
        await pruneExpiredRealtimePatches(incumbent);
        await same();
        expect(await patches(native)).toEqual(["kept-b", "kept-c", "old-e", "new-d"]);
        expect(await heads(native)).toEqual(["item:b kept-b", "item:d new-d", "item:e old-e", "public:market kept-b"]);

        // A run that fails is not recorded as completed.
        await both((db) => store(db, at, "late", ["item:g"], -HOUR));
        await native.query(`REVOKE DELETE ON realtime_projection_outbox FROM ${role("discovery")}`);
        await due();
        await pass("failing");
        expect(await schedule(control)).toEqual([{ runner_name: JOB, interval_ms: intervalMs, completed: false }]);
        expect(await patches(native)).toContain("late");
        await native.query(`GRANT DELETE ON realtime_projection_outbox TO ${role("discovery")}`);
        await due();
        await pass("recovered");
        await pruneExpiredRealtimePatches(incumbent);
        await same();

        // Both at once delete each patch once and leave none.
        await both((db) => db.query(MANY, [new Date(at).toISOString(), "beside", 9_000]));
        await due();
        let ended = false;
        const theirs = (async () => {
          let deleted = 0;
          while (!ended) deleted += await pruneExpiredRealtimePatches(native);
          return deleted;
        })();
        expect(await probe().finally(() => (ended = true))).toMatch(/^ran (\d) \1 \d$/u);
        expect(await theirs).toBeLessThanOrEqual(9_000);
        expect(await pruneExpiredRealtimePatches(incumbent)).toBe(9_000);
        await same();
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(opened);
      await closeMultiContextTestPools({ admin: raw });
    }
  },
  600_000,
);

const RECEIPTS: readonly string[] = [
  "contended=contended",
  "first=ran 1 1 1",
  "again=not due",
  "nothing=ran 1 1 0",
  "many=ran 3 3 3",
  "locked=ran 1 1 0",
  "held=ran 1 1 1",
  "stored=ran 1 1 0",
  "released=ran 1 1 1",
  "failing=pass refused",
  "recovered=ran 1 1 1",
];
