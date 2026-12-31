import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import type { BcRetentionSweep } from "@chase-sets/bounded-context-module";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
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
  collectRetentionSweepTargets,
  createRetentionSweepRunner,
  RETENTION_SWEEP_RUNNER_NAME,
  type RetentionSweepFailedEvent,
} from "@chase-sets/platform-runtime/retention-sweep";
import type { WorkerHostRuntime } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { workerContextRegistry } from "../src/context-registry";

const admin = "retention_sweeps_runner_parity";
const intervalMs = 3_600_000;
const contexts = [...workerContextRegistry.map(({ contextName }) => contextName as string), "control"];
type Runtime = "native" | "incumbent";
type Pools = Readonly<Record<string, PgTransactionalPool>>;
const named = (context: string) => context.replaceAll("-", "_");
const database = (runtime: Runtime, context: string) => `retention_sweeps_${runtime}_${named(context)}`;
const role = (context: string) => `retention_sweeps_${named(context)}`;

function configuration() {
  const url = process.env.RETENTION_SWEEPS_RUNNER_URL,
    marker = process.env.RETENTION_SWEEPS_RUNNER_MARKER,
    binary = process.env.RETENTION_SWEEPS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.RETENTION_SWEEPS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/retention_sweeps_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/retention_sweeps_runner_parity$/u.test(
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
    throw new Error("invalid retention sweeps runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}
type Configuration = NonNullable<ReturnType<typeof configuration>>;

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** The incumbent's own list, over whichever pools it is given. */
const targetsOf = (pools: Pools) =>
  collectRetentionSweepTargets(
    {
      mountedContexts: workerContextRegistry.map(({ contextName, module }) => ({
        contextName,
        module,
        pool: pools[contextName],
      })),
    } as unknown as WorkerHostRuntime,
    pools.control!,
  );
const declared = targetsOf({}).map(({ contextName, sweep }) => ({
  context: contextName === "platform-control" ? "control" : contextName,
  item: `${contextName}.${sweep.name}`,
  sweep,
}));

/**
 * Leaves a swept table's columns and their types, and nothing that would refuse
 * a row holding only the columns its sweeps read.
 */
const relaxSql = (table: string) => `DO $relax$ DECLARE r record; BEGIN
  FOR r IN SELECT conrelid::regclass AS owner, conname FROM pg_constraint
    WHERE contype='f' AND (conrelid='${table}'::regclass OR confrelid='${table}'::regclass) LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.owner, r.conname);
  END LOOP;
  FOR r IN SELECT conname FROM pg_constraint WHERE conrelid='${table}'::regclass AND contype IN ('c','p','u','x') LOOP
    EXECUTE format('ALTER TABLE ${table} DROP CONSTRAINT %I', r.conname);
  END LOOP;
  FOR r IN SELECT indexrelid::regclass AS name FROM pg_index WHERE indrelid='${table}'::regclass AND indisunique LOOP
    EXECUTE format('DROP INDEX %s', r.name);
  END LOOP;
  FOR r IN SELECT attname FROM pg_attribute
    WHERE attrelid='${table}'::regclass AND attnum>0 AND attnotnull AND NOT attisdropped AND attidentity='' LOOP
    EXECUTE format('ALTER TABLE ${table} ALTER COLUMN %I DROP NOT NULL', r.attname);
  END LOOP;
END $relax$;
ALTER TABLE ${table} DISABLE TRIGGER USER;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS fixture_row text`;

/** The columns a sweep compares with another table's, and the rows there. */
const JOINED: Readonly<
  Record<string, Readonly<{ values: Readonly<Record<string, readonly string[]>>; rows: string }>>
> = {
  "platform-control.terminal-projection-operation-events": {
    values: { operation_id: ["'op_done'", "'op_open'", "'op_gone'"] },
    rows: `INSERT INTO platform_projection_operations (operation_id,state,completed_at,fixture_row) VALUES
      ('op_done','succeeded',now()-interval '40 days','joined-done'),('op_open','running',NULL,'joined-open')`,
  },
  "platform-control.unused-realtime-stream-counters": {
    values: { counter_key: ["'global'", "'connection:used'", "'connection:free'"] },
    rows: `INSERT INTO platform_realtime_stream_leases (lease_id,connection_key,expires_at,acquired_at)
      VALUES ('lease_used','used',now()+interval '1 hour',now())`,
  },
  "marketplace.old-unlisted-stock-review-items": {
    values: { account_id: ["'acc_used'", "'acc_free'"] },
    rows: `INSERT INTO marketplace_unlisted_stock_reviews (account_id,status,fixture_row)
      VALUES ('acc_used','listing','joined-used')`,
  },
  "collections.terminal-anonymous-saved-list-intents": {
    values: { intent_id: ["'intent_used'", "'intent_free'"] },
    rows: `INSERT INTO collections_saved_list_operations (operation_id,intent_id,status,fixture_row)
      VALUES ('operation_used','intent_used','pending','joined-used')`,
  },
};

/**
 * What a column its predicate or order names holds: each side of the instant the
 * predicate draws, each value it tests for and one it does not, and nothing.
 */
function valuesOf(sweep: BcRetentionSweep, column: string, type: string): readonly string[] {
  const sql = sweep.predicateSql.replace(/\s+/gu, " ");
  const tested = `candidate\\.${column}\\b`;
  if (type.startsWith("timestamp")) {
    const drawn = new RegExp(
      `${tested} <=? (now\\(\\)|CURRENT_TIMESTAMP)( - (interval '[^']+'|make_interval\\([^)]+\\)))?`,
      "u",
    ).exec(sql);
    if (!drawn) return ["now()", "NULL"];
    const cut = drawn[3] ? `now()-${drawn[3]}` : "now()";
    return [`${cut}-interval '1 hour'`, `${cut}+interval '1 hour'`, "now()-interval '20 years'", "NULL"];
  }
  if (type === "boolean") return ["true", "false", "NULL"];
  if (type === "jsonb") return ["'[]'::jsonb", "'[\"a\"]'::jsonb"].concat(sql.includes(`${column} IS`) ? ["NULL"] : []);
  const list = new RegExp(`${tested} ?(?:IN \\(([^)]+)\\)|= ?('[^']+'))`, "u").exec(sql);
  const literals = (list?.[1] ?? list?.[2])?.match(/'[^']+'/gu);
  return literals ? [...literals, "'other'", "NULL"] : [];
}

/** Every combination of what the columns a sweep reads can hold, one row each. */
async function seed(db: PgQueryable, { item, sweep }: (typeof declared)[number]) {
  const joined = JOINED[item];
  const sql = `${sweep.predicateSql} ${sweep.orderBySql}`;
  const columns = [...new Set([...sql.matchAll(/candidate\.(\w+)/gu)].map((match) => match[1]!))];
  const types = new Map(
    (
      await all(
        db,
        "SELECT column_name,data_type FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
        [sweep.tableName],
      )
    ).map((row) => [row.column_name, String(row.data_type)]),
  );
  let rows: readonly (readonly string[])[] = [[]];
  const kept: string[] = [];
  for (const column of columns) {
    const type = types.get(column);
    if (!type) throw new Error(`${sweep.tableName} has no ${column}.`);
    const values = joined?.values[column] ?? valuesOf(sweep, column, type);
    if (values.length === 0) continue;
    kept.push(column);
    rows = rows.flatMap((row) => values.map((value) => [...row, value]));
  }
  await db.query(
    `INSERT INTO ${sweep.tableName} (${[...kept, "fixture_row"].join(",")}) VALUES ${rows
      .map((row, i) => `(${[...row, `'${sweep.name}-${i}'`].join(",")})`)
      .join(",")}`,
  );
  if (joined) await db.query(joined.rows);
}

const CAPPED = "channels.connector-inbound-order-observation";

async function setup(raw: PgTransactionalPool, config: Configuration) {
  const passwords = Object.fromEntries(contexts.map((context) => [context, randomBytes(32).toString("hex")]));
  expect(
    await all(
      raw,
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$3
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'retention\\_sweeps\\_%' AND rolname<>current_user)
        AND NOT EXISTS (SELECT FROM pg_database WHERE datname LIKE 'retention\\_sweeps\\_%' AND datname<>current_database()) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [admin, "retention-sweeps-runner-parity:" + config.marker, config.major],
    ),
  ).toEqual([{ fresh: true }]);
  for (const context of contexts) {
    await raw.query(`CREATE ROLE ${role(context)} LOGIN PASSWORD '${passwords[context]}'`);
    await raw.query("CREATE DATABASE " + database("native", context));
  }
  const pools = createMultiContextTestPools(urlsOf(config, "native")) as Pools;
  try {
    // Each context's whole deployed schema, its migrations included.
    for (const { contextName, module } of workerContextRegistry)
      await bootstrapContextDatabase(module, pools[contextName]!);
    await pools.control!.query(platformControlPlaneSchemaSql);
    const relaxed = new Set(declared.map(({ context, sweep }) => `${context} ${sweep.tableName}`));
    for (const table of relaxed) {
      const [context, name] = table.split(" ") as [string, string];
      await pools[context]!.query(relaxSql(name));
    }
    for (const entry of declared) await seed(pools[entry.context]!, entry);
    // More than one pass deletes: ten batches of two.
    await pools.channels!
      .query(`INSERT INTO channel_connector_inbound_payloads (inbound_kind,received_at,provider_event_id,fixture_row)
      SELECT 'order',now()-interval '10 years'+i*interval '1 minute','capped_' || i,'capped-' || i FROM generate_series(1,30) i`);
    for (const context of contexts)
      await pools[context]!.query(`GRANT SELECT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role(context)};`);
    await pools.control!.query(
      `GRANT INSERT ON platform_control_leases,platform_control_lease_fencing_tokens,platform_scheduled_runners TO ${role("control")}`,
    );
  } finally {
    await closeMultiContextTestPools(pools);
  }
  // The incumbent starts from the same rows.
  for (const context of contexts) {
    await raw.query(`CREATE DATABASE ${database("incumbent", context)} TEMPLATE ${database("native", context)}`);
    await raw.query(
      `COMMENT ON DATABASE ${database("native", context)} IS 'retention-sweeps-runner-parity:${config.marker}'`,
    );
  }
  return passwords;
}

/** Every context's database, as the fixture's superuser or as the context's own role. */
function urlsOf(config: Configuration, runtime: Runtime, passwords?: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    contexts.map((context) => {
      const u = new URL(config.url);
      u.pathname = "/" + database(runtime, context);
      if (passwords) {
        u.username = role(context);
        u.password = passwords[context]!;
      }
      return [context, u.href];
    }),
  );
}

/** One pass of the worker's own runner over a runtime's databases, under each context's role and the job's lease. */
async function incumbent(config: Configuration, passwords: Readonly<Record<string, string>>, runtime: Runtime) {
  const pools = createMultiContextTestPools(urlsOf(config, runtime, passwords)) as Pools;
  const completed: (readonly [string, number])[] = [];
  const failed: RetentionSweepFailedEvent[] = [];
  try {
    const runner = createRetentionSweepRunner({
      controlPlane: createPostgresPlatformControlPlane(pools.control!),
      targets: targetsOf(pools),
      observer: {
        sweepCompleted: ({ contextName, sweepName, deleted }) =>
          completed.push([`${contextName}.${sweepName}`, deleted]),
        sweepFailed: (event) => failed.push(event),
      },
    });
    const result = await tryRunWithRenewedLease(
      createPostgresWorkerLeasePort(pools.control!),
      {
        leaseName: "job:" + RETENTION_SWEEP_RUNNER_NAME,
        ownerId: "retention-sweeps-incumbent",
        ttlMs: 20_000,
        renewIntervalMs: 1_500,
      },
      () => runner.runOnce(),
    );
    if (!result.acquired) throw new Error("incumbent could not acquire the job's lease");
    return { processed: result.result.processed, completed, failed };
  } finally {
    await closeMultiContextTestPools(pools);
  }
}

/** The rows left in every swept table, by the sweep they were made for. */
async function survivors(pools: Pools) {
  const left: Record<string, unknown> = {};
  for (const { context, sweep } of declared)
    left[`${context}.${sweep.tableName}`] ??= (
      await all(pools[context]!, `SELECT fixture_row FROM ${sweep.tableName} ORDER BY fixture_row COLLATE "C"`)
    ).map((row) => row.fixture_row);
  return left;
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        COALESCE(last_completed_at>=last_started_at,false) AS completed,updated_at>=last_started_at AS moved,
        last_started_at>now()-interval '5 minutes' AS recent
        FROM platform_scheduled_runners ORDER BY runner_name COLLATE "C"`,
  );

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: Configuration,
  passwords: Readonly<Record<string, string>>,
  work: (probe: () => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "retention-sweeps-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        Object.entries(urlsOf(config, "native", passwords)).map(([context, url]) => {
          const u = new URL(url);
          u.hostname = "localhost";
          u.port = String(proxy.port);
          u.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: fixtureCaPath(dir),
          }).toString();
          return [context, u.href];
        }),
      );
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
        if (!(await done)) throw new Error("retention sweeps runner exited without receipt");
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
  "deletes the same rows from every context's real schema natively, with the incumbent's lease, claims, batches, failures and handback",
  async () => {
    if (!config) throw new Error("missing retention sweeps fixture");
    const { admin: raw } = createMultiContextTestPools({ admin: config.url.href });
    let native: Pools = {},
      other: Pools = {};
    try {
      const passwords = await setup(raw, config);
      native = createMultiContextTestPools(urlsOf(config, "native")) as Pools;
      other = createMultiContextTestPools(urlsOf(config, "incumbent")) as Pools;
      const both = [native, other];
      const due = (names: readonly string[]) =>
        Promise.all(
          both.map((pools) =>
            pools.control!.query(
              "UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 second' WHERE runner_name=ANY($1::text[])",
              [names],
            ),
          ),
        );
      const everything = declared.map(({ item }) => "retention." + item);
      const same = async () => {
        expect(await survivors(native)).toEqual(await survivors(other));
        expect(await schedules(native.control!)).toEqual(await schedules(other.control!));
      };
      const receipts: string[] = [];
      const seeded = await survivors(native);
      expect(await survivors(other)).toEqual(seeded);

      await withProbe(config, passwords, async (probe) => {
        // Another worker holds the job's lease.
        await tryRunWithRenewedLease(
          createPostgresWorkerLeasePort(native.control!),
          {
            leaseName: "job:" + RETENTION_SWEEP_RUNNER_NAME,
            ownerId: "elsewhere",
            ttlMs: 20_000,
            renewIntervalMs: 1_500,
          },
          async () => receipts.push("held=" + (await probe())),
        );
        expect(await schedules(native.control!)).toEqual([]);

        // Every sweep is due, and has rows to delete and rows to keep.
        const first = await probe();
        const pass = await incumbent(config, passwords, "incumbent");
        receipts.push(`first=${first} | processed ${pass.processed}`);
        expect(pass.failed).toEqual([]);
        expect(pass.completed.map(([item]) => item).sort()).toEqual(declared.map(({ item }) => item).sort());
        expect(pass.completed.filter(([, deleted]) => deleted === 0)).toEqual([]);
        expect(Object.fromEntries(pass.completed)[CAPPED]).toBe(20);
        await same();
        const left = await survivors(native);
        for (const [table, rows] of Object.entries(left)) expect((rows as unknown[]).length, table).toBeGreaterThan(0);

        // Neither runs again before its hour, on its own claim or the other's.
        receipts.push(`again=${await probe()} | processed ${(await incumbent(config, passwords, "native")).processed}`);
        // The job is due before any sweep is.
        await due([RETENTION_SWEEP_RUNNER_NAME]);
        receipts.push(
          `none-due=${await probe()} | processed ${(await incumbent(config, passwords, "incumbent")).processed}`,
        );
        await same();

        // A sweep that fails, one whose rows another session is deleting and a
        // context that cannot be reached leave the others to run.
        const locks = await Promise.all(both.map((pools) => pools.channels!.connect()));
        for (const client of locks)
          await client.query("SELECT pg_advisory_lock(hashtextextended($1::text, 0))", [
            "retention:channel_connector_inbound_payloads:connector-inbound-order-observation",
          ]);
        for (const pools of both)
          await pools.pricing!.query(`REVOKE DELETE ON pricing_seller_market_captures FROM ${role("pricing")}`);
        await raw.query(`ALTER ROLE ${role("settlement")} NOLOGIN`);
        await due([RETENTION_SWEEP_RUNNER_NAME, ...everything]);
        const failing = await probe();
        const failed = await incumbent(config, passwords, "incumbent");
        receipts.push(`failing=${failing} | processed ${failed.processed}`);
        expect(
          failing
            .split(" ")
            .slice(4)
            .map((named) => named.split("=")[0]),
        ).toEqual(failed.failed.map(({ contextName, sweepName }) => `${contextName}.${sweepName}`));
        expect(failed.failed.find(({ contextName }) => contextName === "pricing")?.failure.errorCode).toBe("42501");
        await same();
        for (const client of locks) {
          await client.query("SELECT pg_advisory_unlock_all()");
          client.release();
        }
        await raw.query(`ALTER ROLE ${role("settlement")} LOGIN`);

        // Two statements that wait out their limit use half the pass; the sweeps it
        // does not reach stay due, and the incumbent takes them on handback.
        const waiting = async (receipt: string) => {
          const blocker = await native.catalog!.connect();
          await blocker.query("BEGIN");
          await blocker.query(
            "LOCK TABLE catalog_provider_option_query_cache,catalog_item_alias_recompute_work IN ACCESS EXCLUSIVE MODE",
          );
          receipts.push(receipt + (await probe()));
          await blocker.query("ROLLBACK");
          blocker.release();
        };
        await due([RETENTION_SWEEP_RUNNER_NAME, ...everything]);
        await waiting("waiting=");
        await native.control!.query(
          "UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 second' WHERE runner_name=$1",
          [RETENTION_SWEEP_RUNNER_NAME],
        );
        const rest = await incumbent(config, passwords, "native");
        receipts.push(
          `handback=processed ${rest.processed}, ${rest.completed.length} completed, ${rest.failed.length} failed`,
        );

        // When the other contexts' sweeps have been due longer, as they have after
        // such a pass, the same two keep none of them from running.
        await due([RETENTION_SWEEP_RUNNER_NAME, ...everything]);
        await native.control!.query(
          "UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 minute' WHERE runner_name LIKE 'retention.%' AND runner_name NOT LIKE 'retention.catalog.%'",
        );
        await waiting("turns=");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools({ ...native, admin: raw });
      await closeMultiContextTestPools(other);
    }
  },
  600_000,
);

const RECEIPTS: readonly string[] = [
  "held=contended",
  "first=ran 110 110 110 | processed 354",
  "again=not due | processed 0",
  "none-due=ran 0 0 0 | processed 0",
  "failing=ran 110 102 0 pricing.pricing-seller-market-captures=42501 settlement.money-movement-webhook-events=- settlement.provider-idempotency-keys=- settlement.payout-request-idempotency=- settlement.wallet-spend-holds=- settlement.resolved-projection-poison-events=- settlement.resolved-projection-blocked-streams=- settlement.terminal-notification-outbox=- | processed 0",
  "waiting=ran 2 0 0 catalog.stale-provider-option-query-cache=57014 catalog.terminal-item-alias-recompute-work=57014",
  "handback=processed 12, 107 completed, 1 failed",
  "turns=ran 105 102 0 pricing.pricing-seller-market-captures=42501 catalog.stale-provider-option-query-cache=57014 catalog.terminal-item-alias-recompute-work=57014",
];
