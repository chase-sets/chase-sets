import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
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
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import {
  createIncumbentDurableJobRetention,
  DURABLE_JOB_RETENTION,
  durableJobContexts,
  durableJobModule,
} from "./native-durable-job-retention-test-support";

const admin = "durable_job_retention_runner_parity";
const intervalMs = 3_600_000;
const contexts = [...durableJobContexts, "control"];
type Runtime = "native" | "incumbent";
type Pools = Readonly<Record<string, PgTransactionalPool>>;
const database = (runtime: Runtime, context: string) => `durable_jobs_${runtime}_${context}`;
const role = (context: string) => `durable_jobs_${context}`;

function configuration() {
  const url = process.env.DURABLE_JOB_RETENTION_RUNNER_URL,
    marker = process.env.DURABLE_JOB_RETENTION_RUNNER_MARKER,
    binary = process.env.DURABLE_JOB_RETENTION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DURABLE_JOB_RETENTION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/durable_job_retention_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/durable_job_retention_runner_parity$/u.test(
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
    throw new Error("invalid durable job retention runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}
type Configuration = NonNullable<ReturnType<typeof configuration>>;

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Each table of jobs the retention prunes, with the tables that cascade from it. */
const JOBS: readonly Readonly<{ context: string; table: string; events: string; units?: string }>[] = [
  {
    context: "catalog",
    table: "catalog_authoring_bulk_jobs",
    events: "catalog_authoring_bulk_job_events",
    units: "catalog_authoring_bulk_work_units",
  },
  {
    context: "catalog",
    table: "catalog_source_observation_bulk_review_jobs",
    events: "catalog_source_observation_bulk_review_job_events",
    units: "catalog_source_observation_bulk_review_work_units",
  },
  {
    context: "catalog",
    table: "catalog_source_observation_integration_durable_jobs",
    events: "catalog_source_observation_integration_job_events",
    units: "catalog_source_observation_integration_work_units",
  },
  {
    context: "inventory",
    table: "inventory_import_batch_jobs",
    events: "inventory_import_batch_job_events",
    units: "inventory_import_batch_work_units",
  },
  {
    context: "pricing",
    table: "pricing_recommendation_jobs",
    events: "pricing_recommendation_job_events",
    units: "pricing_recommendation_work_units",
  },
  {
    context: "settlement",
    table: "settlement_payout_reconciliation_jobs",
    events: "settlement_payout_reconciliation_job_events",
    units: "settlement_payout_reconciliation_work_units",
  },
  {
    context: "discovery",
    table: "discovery_google_shopping_sync_jobs",
    events: "discovery_google_shopping_sync_job_events",
  },
];
/** Kinds Inventory's own cleanup handles, or nothing deletes. */
const EXEMPT = [
  "inventory-import-product-resolution-maintenance",
  "create",
  "create-snapshot-v1",
  "create-connector-shadow-v1",
  "commit",
];

const jobRows = (table: string) =>
  `INSERT INTO ${table} (job_id,job_kind,status,payload,created_at,completed_at,updated_at)`;

/** Jobs of every status on both sides of the window, and what cascades from them. */
async function seedJobs(db: PgQueryable, { context, table, events, units }: (typeof JOBS)[number], at: string) {
  await db.query(
    `${jobRows(table)}
      SELECT concat_ws(':',kind,status,COALESCE(age,'none')),kind,status,'{}',$1::timestamptz-interval '40 days',
        $1::timestamptz-age::interval,$1::timestamptz-interval '40 days'
      FROM unnest($2::text[]) kind, unnest(ARRAY['queued','running','completed','failed']) status,
        unnest(ARRAY['20 years','169 hours','167 hours',NULL]) age`,
    [at, ["plain", ...(context === "inventory" ? EXEMPT : [])]],
  );
  // One statement deletes 500, the oldest first. Ten end at each instant, and
  // the limit falls within one ten.
  if (table === "catalog_authoring_bulk_jobs")
    await db.query(
      `${jobRows(table)}
        SELECT 'many:' || i,'plain','completed','{}',$1::timestamptz,$1::timestamptz-interval '30 days'+(i/10)*interval '1 minute',$1::timestamptz
        FROM generate_series(1,505) i`,
      [at],
    );
  await cascading(db, { events, units }, table);
}
async function cascading(db: PgQueryable, { events, units }: { events: string; units?: string }, table: string) {
  await db.query(
    `INSERT INTO ${events} (job_id,sequence,event_name,snapshot,created_at)
      SELECT job_id,1,'seeded','{}',created_at FROM ${table} ON CONFLICT DO NOTHING`,
  );
  if (units)
    await db.query(
      `INSERT INTO ${units} (job_id,unit_id,state,created_at,updated_at)
        SELECT job_id,'unit','completed',created_at,created_at FROM ${table} ON CONFLICT DO NOTHING`,
    );
}

const JOB = jobRows("inventory_import_batch_jobs");
const ROW = `INSERT INTO inventory_import_batch_rows
  (row_id,batch_id,row_number,status,committed_listing_id,committed_at,created_at,updated_at)`;

/** What Inventory's imports leave behind, each kept or deleted for one reason. */
async function seedImports(db: PgQueryable, at: string) {
  const run = (sql: string) => db.query(sql.replaceAll("@now", `'${at}'::timestamptz`));
  await run(`INSERT INTO inventory_import_batches (batch_id,account_id,status,committed_count,created_at,updated_at)
    SELECT name,'acc','ready',CASE WHEN name IN ('committed','shadow-committed') THEN 1 ELSE 0 END,@now,@now FROM unnest(ARRAY[
      'acknowledged','pending','failed','sending','unproven','uncommitted','legacy','orphan','undated','empty','window',
      'expired','running','linked','committed','audited','recent','unversioned',
      'shadow','shadow-running','shadow-current','shadow-committed','shadow-inputless','shadow-unversioned','many']) name`);

  // Each batch's rows and handoffs, all from before the scan's window but one.
  await run(`${ROW} SELECT id,batch,1,status,listing,committed,created,created FROM (VALUES
      ('r-acknowledged','acknowledged','committed','lst',@now-interval '20 days',@now-interval '21 days'),
      ('r-pending','pending','committed','lst',@now-interval '20 days',@now-interval '21 days'),
      ('r-failed','failed','committed','lst',@now-interval '20 days',@now-interval '21 days'),
      ('r-sending','sending','committed','lst',@now-interval '20 days',@now-interval '21 days'),
      ('r-unproven','unproven','committed','lst',@now-interval '20 days',@now-interval '21 days'),
      ('r-uncommitted','uncommitted','accepted',NULL,NULL,@now-interval '21 days'),
      ('r-legacy','legacy','committed','lst',@now-interval '30 days',@now-interval '31 days'),
      ('r-orphan','orphan','committed','lst',@now-interval '20 days',@now-interval '21 days'),
      ('r-undated','undated','committed','lst',NULL,@now-interval '21 days'),
      ('r-window','window','committed','lst',@now-interval '2 days',@now-interval '3 days')
    ) AS seeded(id,batch,status,listing,committed,created)`);
  await run(`INSERT INTO inventory_import_draft_listing_outbox
      (message_id,tenant_id,account_id,performed_by_user_id,import_batch_id,import_row_id,message,state,receipt,claimed_until,accepted_at,created_at)
    SELECT 'r-' || batch,'tnt','acc','usr',batch,'r-' || batch,'{}',state,
      CASE WHEN state='accepted' THEN jsonb_build_object('messageId',CASE batch WHEN 'unproven' THEN 'other' ELSE 'r-' || batch END,'importBatchId',batch) END,
      CASE WHEN state='sending' THEN @now-interval '19 days' END,CASE WHEN state='accepted' THEN @now-interval '19 days' END,created
    FROM (VALUES ('acknowledged','accepted',@now-interval '25 days'),('pending','pending',@now-interval '20 days'),
      ('failed','failed',@now-interval '20 days'),('sending','sending',@now-interval '20 days'),
      ('unproven','accepted',@now-interval '20 days'),('uncommitted','accepted',@now-interval '20 days'),
      ('window','pending',@now-interval '2 days')) AS seeded(batch,state,created)`);
  await run(`${JOB} SELECT 'commit:' || batch,'commit','completed',jsonb_build_object('batchId',batch,'accountId','acc'),
      @now-interval '20 days',@now-interval '8 days',@now-interval '8 days'
    FROM unnest(ARRAY['acknowledged','pending','failed','sending','unproven','uncommitted','legacy','orphan','undated','empty','window']) batch`);
  await run(
    `${JOB} VALUES ('commit:recent','commit','completed','{"batchId":"acknowledged","accountId":"acc"}',@now,@now-interval '6 days',@now)`,
  );

  // Staged inputs, each with the job that created its batch.
  await run(`INSERT INTO inventory_import_batch_job_inputs (input_id,account_id,created_at,snapshot_version,snapshot_hash)
    SELECT 'in-' || name,'acc',@now-age::interval,version,CASE WHEN version=1 THEN repeat('a',64) END FROM (VALUES
      ('expired','2 days',1),('running','2 days',1),('linked','2 days',1),('committed','2 days',1),('audited','2 days',1),
      ('recent','20 hours',1),('unversioned','2 days',NULL),('shadow','12 hours',1),('shadow-running','12 hours',1),
      ('shadow-current','12 hours',1),('shadow-committed','12 hours',1),('shadow-unversioned','12 hours',NULL)
    ) AS seeded(name,age,version)`);
  await run(`${JOB} SELECT 'create:' || name,kind,status,
      jsonb_build_object('batchId',name,'accountId','acc','create',jsonb_build_object('inputId','in-' || name)),@now,
      CASE WHEN status='completed' THEN @now-interval '1 day' END,@now
    FROM (VALUES ('expired','create','completed'),('running','create','running'),('linked','create','completed'),
      ('committed','create','completed'),('audited','create','completed'),('recent','create','completed'),
      ('unversioned','create','completed'),('shadow','create-connector-shadow-v1','completed'),
      ('shadow-running','create-connector-shadow-v1','running'),('shadow-current','create-connector-shadow-v1','completed'),
      ('shadow-committed','create-connector-shadow-v1','completed'),('shadow-inputless','create-connector-shadow-v1','completed'),
      ('shadow-unversioned','create-connector-shadow-v1','failed')) AS seeded(name,kind,status)`);
  // Another job still works on the linked input's batch.
  await run(
    `${JOB} VALUES ('validate:linked','validate','queued','{"batchId":"linked","accountId":"acc"}',@now,NULL,@now)`,
  );
  await run(`INSERT INTO inventory_import_source_cleanup (input_id,snapshot_version,snapshot_hash,reason,deleted_at)
    VALUES ('in-audited',1,'earlier','earlier',@now)`);

  await run(`INSERT INTO inventory_import_connector_shadows
      (batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at,created_at,superseded_at)
    SELECT name,'acc','tcgplayer','con',name,sequence,'create:' || name,'in-' || name,@now,@now,CASE WHEN name<>'shadow-current' THEN @now END
    FROM unnest(ARRAY['shadow','shadow-running','shadow-current','shadow-committed','shadow-inputless','shadow-unversioned'])
      WITH ORDINALITY AS seeded(name,sequence)`);

  // Exports: a later one replaced the first, two stopped halfway, and more than
  // one round deletes.
  await run(`INSERT INTO inventory_switch_runs (account_id,run_id,source,as_of,parts,expected,received,touched_at)
    SELECT account,('00000000-0000-4000-8000-' || lpad(run::text,12,'0'))::uuid,'tcgplayer',@now-age::interval,2,1,received,@now-age::interval
    FROM (VALUES ('acc',1,'9 days',2),('acc',2,'1 hour',2),('acc',3,'2 days',1),('acc',4,'2 hours',1),('only',5,'30 days',2)) AS seeded(account,run,age,received)
    UNION ALL SELECT 'halfway',('00000000-0000-4000-9000-' || lpad(i::text,12,'0'))::uuid,'tcgplayer',@now-interval '3 days'+i*interval '1 minute',2,1,1,
      @now-interval '3 days'+i*interval '1 minute' FROM generate_series(1,20) i`);
  await run(
    `INSERT INTO inventory_switch_parts (account_id,run_id,part,digest) SELECT account_id,run_id,1,'d' FROM inventory_switch_runs`,
  );
  await run(`INSERT INTO inventory_switch_revisions (account_id,source,kind,record_id,revision,digest,facts)
    SELECT 'acc','tcgplayer','listing','rec',revision,'d','{}' FROM generate_series(1,4) revision`);
  await run(`INSERT INTO inventory_switch_members (account_id,run_id,part,source,kind,record_id,revision)
    SELECT 'acc',run_id,1,'tcgplayer','listing','rec',right(run_id::text,1)::integer FROM inventory_switch_runs
    WHERE account_id='acc' AND right(run_id::text,1) IN ('1','2','3')`);
  await cascading(
    db,
    { events: "inventory_import_batch_job_events", units: "inventory_import_batch_work_units" },
    "inventory_import_batch_jobs",
  );
}

/** What another week leaves: a job past the window in every table, and a commit job whose batch is acknowledged. */
async function anotherWeek(pools: Pools, name: string, at: string) {
  for (const { context, table, events, units } of JOBS) {
    await pools[context]!.query(
      `${jobRows(table)} VALUES ($2,'plain','failed','{}',$1::timestamptz,$1::timestamptz-interval '8 days',$1::timestamptz)`,
      [at, name],
    );
    await cascading(pools[context]!, { events, units }, table);
  }
  await pools.inventory!.query(
    `${JOB} VALUES ($2,'commit','completed','{"batchId":"acknowledged","accountId":"acc"}',$1::timestamptz,$1::timestamptz-interval '8 days',$1::timestamptz)`,
    [at, "commit:" + name],
  );
  // The jobs' one column that defaults to the moment of the insert.
  for (const { context, table } of JOBS)
    await pools[context]!.query(`UPDATE ${table} SET next_eligible_at=$1::timestamptz WHERE job_id=ANY($2::text[])`, [
      at,
      [name, "commit:" + name],
    ]);
}

async function setup(raw: PgTransactionalPool, config: Configuration) {
  const passwords = Object.fromEntries(contexts.map((context) => [context, randomBytes(32).toString("hex")]));
  expect(
    await all(
      raw,
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$3
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'durable\\_jobs\\_%')
        AND NOT EXISTS (SELECT FROM pg_database WHERE datname LIKE 'durable\\_jobs\\_%') AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [admin, "durable-job-retention-runner-parity:" + config.marker, config.major],
    ),
  ).toEqual([{ fresh: true }]);
  for (const context of contexts) {
    await raw.query(`CREATE ROLE ${role(context)} LOGIN PASSWORD '${passwords[context]}'`);
    await raw.query("CREATE DATABASE " + database("native", context));
  }
  const pools = createMultiContextTestPools(urlsOf(config, "native")) as Pools;
  const at = new Date().toISOString();
  try {
    // Each context's whole deployed schema, its migrations included.
    for (const context of durableJobContexts)
      await bootstrapContextDatabase(durableJobModule(context), pools[context]!);
    await pools.control!.query(platformControlPlaneSchemaSql);
    for (const jobs of JOBS) await seedJobs(pools[jobs.context]!, jobs, at);
    await seedImports(pools.inventory!, at);
    for (const context of contexts)
      await pools[context]!.query(`GRANT SELECT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role(context)}`);
    await pools.inventory!.query(`GRANT INSERT ON inventory_import_source_cleanup TO ${role("inventory")}`);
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
      `COMMENT ON DATABASE ${database("native", context)} IS 'durable-job-retention-runner-parity:${config.marker}'`,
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

/** One pass of the worker's own job over a runtime's databases, under each context's role and the job's lease. */
async function incumbent(config: Configuration, passwords: Readonly<Record<string, string>>, runtime: Runtime) {
  const pools = createMultiContextTestPools(urlsOf(config, runtime, passwords)) as Pools;
  const warned: unknown[] = [];
  try {
    const { runner, settled } = createIncumbentDurableJobRetention({
      pools,
      controlPlane: createPostgresPlatformControlPlane(pools.control!),
      warn: (_message, fields) => {
        const { commitJobsHeld, complete } = fields as { commitJobsHeld: boolean; complete: boolean };
        warned.push(commitJobsHeld ? "held" : complete ? "nothing" : "unfinished");
      },
    });
    const result = await tryRunWithRenewedLease(
      createPostgresWorkerLeasePort(pools.control!),
      {
        leaseName: "job:" + DURABLE_JOB_RETENTION,
        ownerId: "durable-jobs-incumbent",
        ttlMs: 20_000,
        renewIntervalMs: 1_500,
      },
      () =>
        runner.runOnce().then(
          ({ processed }) => `processed ${processed}`,
          () => "threw",
        ),
    );
    await settled();
    if (!result.acquired) throw new Error("incumbent could not acquire the job's lease");
    return [result.result, ...warned].join(" ");
  } finally {
    await closeMultiContextTestPools(pools);
  }
}

/** When a cleanup ran, which no two runs share. */
const MOMENTS = ["deleted_at"];
/** Every row of every table of each context, but the instants a cleanup writes. */
async function contents(pools: Pools) {
  const held: Record<string, unknown> = {};
  for (const context of durableJobContexts) {
    const db = pools[context]!;
    const tables = await all(
      db,
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name",
    );
    for (const { table_name: table } of tables) {
      // An expired batch says when it expired, and a check a newer export replaced when it ended.
      const written: Readonly<Record<string, readonly string[]>> = {
        inventory_import_batches: ["updated_at"],
        inventory_import_batch_jobs: ["completed_at", "updated_at"],
      };
      const moments = [...MOMENTS, ...(written[String(table)] ?? [])];
      const [row] = await all(
        db,
        `SELECT count(*)::int AS rows,md5(string_agg(row,E'\\n' ORDER BY row COLLATE "C")) AS digest
          FROM (SELECT (to_jsonb(t)-$1::text[])::text AS row FROM "${String(table)}" t) r`,
        [moments],
      );
      held[`${context}.${String(table)}`] = row;
    }
  }
  return held;
}
const ids = async (db: PgQueryable, sql: string) => (await all(db, sql)).map((row) => Object.values(row)[0]);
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
  const dir = await mkdtemp(join(tmpdir(), "durable-job-retention-runner-"));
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
        if (!(await done)) throw new Error("durable job retention runner exited without receipt");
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
  "deletes the same jobs and import leftovers from each context's real schema natively, with the incumbent's lease, claim, failures and handback",
  async () => {
    if (!config) throw new Error("missing durable job retention fixture");
    const { admin: raw } = createMultiContextTestPools({ admin: config.url.href });
    let native: Pools = {},
      other: Pools = {};
    try {
      const passwords = await setup(raw, config);
      native = createMultiContextTestPools(urlsOf(config, "native")) as Pools;
      other = createMultiContextTestPools(urlsOf(config, "incumbent")) as Pools;
      const both = [native, other];
      const due = () =>
        Promise.all(
          both.map((pools) =>
            pools.control!.query("UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 second'"),
          ),
        );
      const week = async (name: string) => {
        const at = new Date().toISOString();
        for (const pools of both) await anotherWeek(pools, name, at);
        await due();
        return at;
      };
      const onBoth = (sql: string, values: readonly unknown[] = []) =>
        Promise.all(both.map((pools) => pools.inventory!.query(sql, values)));
      const same = async () => {
        expect(await contents(native)).toEqual(await contents(other));
        expect(await schedules(native.control!)).toEqual(await schedules(other.control!));
      };
      const receipts: string[] = [];
      expect(await contents(native)).toEqual(await contents(other));

      await withProbe(config, passwords, async (probe) => {
        const pass = async (name: string) => {
          receipts.push(`${name}=${await probe()} | ${await incumbent(config, passwords, "incumbent")}`);
          await same();
        };
        // Another worker holds the job's lease.
        await tryRunWithRenewedLease(
          createPostgresWorkerLeasePort(native.control!),
          { leaseName: "job:" + DURABLE_JOB_RETENTION, ownerId: "elsewhere", ttlMs: 20_000, renewIntervalMs: 1_500 },
          async () => receipts.push("contended=" + (await probe())),
        );
        expect(await schedules(native.control!)).toEqual([]);

        // Every task has something to delete and something to keep.
        await pass("first");
        for (const { context, table } of JOBS) {
          const left = await ids(
            native[context]!,
            `SELECT job_id FROM ${table} WHERE job_kind='plain' AND job_id LIKE 'plain:%'`,
          );
          expect(left, table).not.toContain("plain:failed:20 years");
          // The limit is spent on older jobs there, so these two wait a pass.
          const waiting = table === "catalog_authoring_bulk_jobs";
          expect(left, table).toHaveLength(waiting ? 14 : 12);
          expect(left.includes("plain:completed:169 hours"), table).toBe(waiting);
        }
        expect(
          await ids(
            native.catalog!,
            "SELECT job_id FROM catalog_authoring_bulk_jobs WHERE job_id LIKE 'many:%' ORDER BY 1",
          ),
        ).toHaveLength(7);
        const inventory = native.inventory!;
        const named = (kind: string) =>
          ids(
            inventory,
            `SELECT job_id FROM inventory_import_batch_jobs WHERE job_id LIKE '${kind}:%' AND payload<>'{}' ORDER BY job_id COLLATE "C"`,
          );
        expect(await named("commit")).toEqual(
          ["failed", "orphan", "pending", "recent", "sending", "uncommitted", "undated", "unproven", "window"].map(
            (batch) => "commit:" + batch,
          ),
        );
        expect(await named("create")).toEqual(
          [
            "audited",
            "committed",
            "expired",
            "linked",
            "recent",
            "running",
            "shadow-current",
            "shadow-running",
            "unversioned",
          ].map((name) => "create:" + name),
        );
        // A check a newer export replaced ended just now, so it is still there.
        expect(
          await ids(
            inventory,
            "SELECT job_id || ' ' || status || ' ' || error_message FROM inventory_import_batch_jobs WHERE error_message IS NOT NULL",
          ),
        ).toEqual(["create:shadow-running failed import_check_replaced_by_newer_export"]);
        expect(
          await ids(inventory, 'SELECT input_id FROM inventory_import_batch_job_inputs ORDER BY input_id COLLATE "C"'),
        ).toEqual(
          [
            "audited",
            "linked",
            "recent",
            "running",
            "shadow-current",
            "shadow-running",
            "shadow-unversioned",
            "unversioned",
          ].map((name) => "in-" + name),
        );
        // An input recorded earlier stays, but its batch expires.
        expect(
          await ids(inventory, "SELECT batch_id FROM inventory_import_batches WHERE status='expired' ORDER BY 1"),
        ).toEqual(["audited", "expired"]);
        expect(
          await ids(
            inventory,
            "SELECT input_id || ' ' || reason FROM inventory_import_source_cleanup ORDER BY input_id COLLATE \"C\"",
          ),
        ).toEqual([
          "in-audited earlier",
          "in-committed precommit-resume-window-expired",
          "in-expired precommit-resume-window-expired",
          "in-shadow connector-shadow-superseded",
          "in-shadow-committed connector-shadow-superseded",
        ]);
        expect(
          await ids(inventory, "SELECT account_id || right(run_id::text,1) FROM inventory_switch_runs ORDER BY 1"),
        ).toEqual(["acc2", "acc4", "only5"]);
        expect(await ids(inventory, "SELECT revision FROM inventory_switch_revisions")).toEqual([2]);

        // Neither runs again before its hour, on its own claim or the other's.
        receipts.push(`again=${await probe()} | ${await incumbent(config, passwords, "native")}`);
        await due();
        await pass("rest");

        // A committed listing no handoff names keeps every commit job.
        await onBoth(
          `${ROW} SELECT 'r-lost','many',0,'committed','lst',at,at,at FROM (SELECT $1::timestamptz-interval '1 hour' AS at) lost`,
          [await week("held")],
        );
        await pass("held");
        expect(await named("commit")).toContain("commit:held");
        await onBoth("DELETE FROM inventory_import_batch_rows WHERE row_id='r-lost'");

        // A window longer than the scan reads keeps none.
        await onBoth(
          `${ROW} SELECT 'r-many-' || i,'many',i,'accepted',NULL,NULL,$1::timestamptz-i*interval '1 second',$1::timestamptz
            FROM generate_series(1,25001) i`,
          [await week("unfinished")],
        );
        await pass("unfinished");
        expect(await named("commit")).not.toContain("commit:unfinished");
        await onBoth("DELETE FROM inventory_import_batch_rows WHERE batch_id='many'");

        // A task that fails and a context that cannot be reached leave the others
        // to run, and the run uncompleted.
        await week("failing");
        for (const pools of both)
          await pools.pricing!.query(`REVOKE DELETE ON pricing_recommendation_jobs FROM ${role("pricing")}`);
        await raw.query(`ALTER ROLE ${role("settlement")} NOLOGIN`);
        await pass("failing");
        for (const pools of both)
          await pools.pricing!.query(`GRANT DELETE ON pricing_recommendation_jobs TO ${role("pricing")}`);
        await raw.query(`ALTER ROLE ${role("settlement")} LOGIN`);

        // Two statements that wait out their limit use half the pass. What it did
        // not reach the incumbent deletes on handback.
        await week("waiting");
        const blocker = await native.catalog!.connect();
        await blocker.query("BEGIN");
        await blocker.query(
          `LOCK TABLE ${JOBS.filter(({ context }) => context === "catalog")
            .map(({ table }) => table)
            .join(",")}`,
        );
        const waited = await probe();
        await blocker.query("ROLLBACK");
        blocker.release();
        expect(waited).toMatch(/^ran 11 \d+ \d+ catalog\.[a-z-]+ catalog\.[a-z-]+/u);
        await native.control!.query("UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 second'");
        for (const runtime of ["native", "incumbent"] as const) await incumbent(config, passwords, runtime);
        await same();
        for (const { context, table } of JOBS)
          expect(await ids(native[context]!, `SELECT job_id FROM ${table} WHERE job_id='waiting'`), table).toEqual([]);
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
  "contended=contended",
  "first=ran 11 11 11 | processed 557",
  "again=not due | processed 0",
  "rest=ran 11 11 1 | processed 9",
  "held=ran 11 10 7 inventory.import-commit-jobs.held | processed 7 held",
  "unfinished=ran 11 10 7 inventory.import-commit-jobs.scan-unfinished | processed 9 unfinished",
  "failing=ran 11 9 6 pricing.recommendation-jobs settlement.payout-reconciliation-jobs | threw",
];
