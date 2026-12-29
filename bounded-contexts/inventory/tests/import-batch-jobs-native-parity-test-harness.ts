import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { InventoryDraftListingReceipt } from "@chase-sets/inventory-draft-listing";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as inventoryModule } from "../index";
import {
  inventoryMutationAttemptFromSource,
  withInventoryMutationAttempt,
} from "../support/runtime-support/mutation-attempt";
import { createInventoryJobRunners } from "../support/runtime-support/worker-jobs";
import type { InventoryDraftListingDelivery } from "../features/import-batches/api/draft-listing-delivery";

/** The fixture of the import lane's parity specs: two copies of Inventory's
 * database, the native lane over one and the worker's own over the other. */
const name = "inventory_import_batch_jobs_parity";
const lane = "job:inventory.import-batch-jobs.lane-1";
/** What the worker asks before it takes the host for a pass, as its registry of native jobs has it. */
const PENDING =
  "SELECT 1 WHERE EXISTS (SELECT 1 FROM inventory_import_batch_jobs" +
  " WHERE job_kind IN ('create', 'create-snapshot-v1', 'create-connector-shadow-v1', 'commit')" +
  " AND ((status = 'running' AND claim_owner_id IN ('parked:job:inventory.import-batch-jobs.lane-1'," +
  " 'parked:job:inventory.import-batch-jobs.lane-1~last'))" +
  " OR ((status = 'queued' OR (status = 'running' AND claimed_until <= now())) AND next_eligible_at <= now())))" +
  " OR EXISTS (SELECT 1 FROM inventory_import_batch_work_units AS unit" +
  " JOIN inventory_import_batch_jobs AS job ON job.job_id = unit.job_id WHERE job.status IN ('queued', 'running')" +
  " AND job.job_kind IN ('create', 'create-snapshot-v1', 'create-connector-shadow-v1', 'commit')" +
  " AND ((unit.state = 'running' AND unit.claim_owner_id = 'parked:job:inventory.import-batch-jobs.lane-1')" +
  " OR (unit.state = 'queued' OR (unit.state = 'running' AND unit.claimed_until <= now()))))" +
  " OR EXISTS (SELECT 1 FROM inventory_import_draft_listing_outbox WHERE next_attempt_at <= now()" +
  " AND (state = 'pending' OR (state = 'sending' AND claimed_until <= now())))" +
  // A job no unit is left to end.
  " OR EXISTS (SELECT 1 FROM inventory_import_batch_jobs AS job" +
  " WHERE job.status = 'running' AND job.claimed_until IS NULL" +
  " AND job.job_kind IN ('create', 'create-snapshot-v1', 'create-connector-shadow-v1', 'commit')" +
  " AND NOT EXISTS (SELECT 1 FROM inventory_import_batch_work_units AS unit WHERE unit.job_id = job.job_id" +
  " AND unit.state NOT IN ('completed', 'failed', 'skipped')))";
/** A unit that holds back its job, until its next attempt or while another worker has it. */
const HELD_BACK = `SELECT 1 FROM inventory_import_batch_work_units AS unit JOIN inventory_import_batch_jobs AS job USING (job_id)
    WHERE job.status IN ('queued','running')
      AND ((unit.state='queued' AND unit.attempt_count>0) OR (unit.state='running' AND unit.claimed_until>now())) LIMIT 1`;
/** A job that runs without a unit. A pass gives it those it lacks, which it does not count. */
const UNCUT = `SELECT 1 FROM inventory_import_batch_jobs AS job WHERE status='running' AND claimed_until IS NULL
    AND NOT EXISTS (SELECT 1 FROM inventory_import_batch_work_units AS unit WHERE unit.job_id=job.job_id) LIMIT 1`;
/** Both runtimes claim jobs as this worker, unless a case says otherwise. */
const WORKER = "import-batch-jobs-worker";
const channels = ["platform_event_store_commits", "durable_job_events"] as const;
/** Who the native lane signs in as, and the one schema each of them may use. */
const logins = {
  target: { role: "import_batch_jobs_target_writer", schema: "import_batch_jobs_native" },
  control: { role: "import_batch_jobs_lease_writer", schema: "import_batch_jobs_control" },
  // Where a request that reserved an item's stock says how it ended.
  requests: { role: "import_batch_jobs_request_writer", schema: "import_batch_jobs_requests" },
} as const;
const roles = Object.values(logins).map(({ role }) => role);
const schemas = {
  native: logins.target.schema,
  control: logins.control.schema,
  requests: logins.requests.schema,
  inc: "import_batch_jobs_incumbent",
  otherControl: "incumbent_control",
  otherRequests: "incumbent_requests",
} as const;
type Databases = Readonly<Record<keyof typeof schemas, PgTransactionalPool>>;
type Passwords = Readonly<Record<keyof typeof logins, string>>;

export type Data = Record<string, unknown>;
type Configuration = Readonly<{ url: URL; marker: string; binary: string; major: number }>;

export function parityConfiguration(): Configuration | undefined {
  const url = process.env.INVENTORY_IMPORT_BATCH_JOBS_RUNNER_URL,
    marker = process.env.INVENTORY_IMPORT_BATCH_JOBS_RUNNER_MARKER,
    binary = process.env.INVENTORY_IMPORT_BATCH_JOBS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_IMPORT_BATCH_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/inventory_import_batch_jobs_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/inventory_import_batch_jobs_parity$/u.test(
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
    throw new Error("invalid import batch jobs runner fixture");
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
const databases = (raw: PgTransactionalPool) =>
  Object.fromEntries(Object.entries(schemas).map(([of, schema]) => [of, schemaPool(raw, schema)])) as Databases;

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const secret = () => randomBytes(32).toString("hex");
  const passwords: Passwords = { target: secret(), control: secret(), requests: secret() };
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "inventory-import-batch-jobs-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of Object.values(schemas)) await db.query("CREATE SCHEMA " + schema);
    for (const [login, { role, schema }] of Object.entries(logins)) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[login as keyof Passwords]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      // No statement may read a time in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const { native, control, requests, inc, otherControl, otherRequests } = databases(raw);
  // Inventory's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(inventoryModule, target);
  // The incumbent reads its Catalog copy only where the public schema has one.
  await raw.query("CREATE TABLE public.inventory_catalog_items ()");
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // What Marketplace has of its requests. Migrations create it there, not a schema.
  for (const db of [requests, otherRequests]) {
    await db.query(composeModuleSchemaSql({ schemaSql: "" }));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await db.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  }
  // The lane reads a job's source, what its rows are matched to and the seller's
  // stock; it keeps its jobs and units, and stores batches and their rows. A commit
  // locks the seller's links, appends to an item's stream without changing an event
  // that is stored, and leaves receipts and draft listings.
  const { target, control: leases, requests: terminals } = logins;
  await native.query(`GRANT SELECT ON inventory_import_batch_job_inputs,inventory_import_snapshot_rows,inventory_import_commit_inputs,inventory_import_account_sku_mappings,inventory_catalog_items,inventory_catalog_gtins,inventory_catalog_dimension_options,inventory_catalog_external_product_references,inventory_catalog_external_catalog_item_references,inventory_storage_locations,inventory_items,inventory_holds TO ${target.role};
        GRANT SELECT,UPDATE ON inventory_import_batch_jobs,inventory_import_connector_shadows,inventory_switch_cutover_baselines,inventory_channel_sku_links,event_owner_stream_reservations TO ${target.role};
        GRANT SELECT,INSERT ON inventory_import_batch_job_events,event_store_events TO ${target.role};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${target.role};
        GRANT SELECT,INSERT,UPDATE ON inventory_import_batch_work_units,inventory_import_batches,inventory_import_batch_rows,inventory_import_draft_listing_outbox,inventory_channel_sku_fences,inventory_mutation_attempts,event_store_streams,event_owner_stream_invalidations,inventory_certificate_holders TO ${target.role}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${leases.role};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${leases.role}`);
  await requests.query(`GRANT SELECT ON event_configuration_store_identity TO ${terminals.role};
        GRANT SELECT,UPDATE ON event_request_terminals TO ${terminals.role}`);
  return passwords;
}

/** What a draft listing offers at most that Marketplace never accepts here. */
export const REFUSED = 7;
/** Stands in for Marketplace, as the example's own does for the native lane. */
const accept: InventoryDraftListingDelivery["accept"] = (message) =>
  message.snapshot.quantityCap === REFUSED
    ? Promise.reject(Object.assign(new Error("refused by the fixture"), { code: "inventory-draft-conflict" }))
    : Promise.resolve({ accepted: message.messageId } as unknown as InventoryDraftListingReceipt);
const servicesOf = (target: PgTransactionalPool, requests: PgTransactionalPool) =>
  inventoryModule.createServices(createProjectionAwarePool(target), {
    stockReservationConsumerPool: requests,
    draftListingDelivery: { accept },
  });

/** The worker's own runner of the lane, over these services. */
function incumbent(inventory: ReturnType<typeof servicesOf>, workerId: string) {
  const runners = createInventoryJobRunners({
    services: { inventory },
    config: {
      workerId,
      leaseTtlMs: 30_000,
      inventoryImportBatchJobLaneCount: 1,
      inventoryImportBatchJobWorkflowMaxActiveClaims: 1,
      inventoryImportBatchJobMaxActiveClaimsPerJob: 1,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  const found = runners.filter((runner) => runner.name === lane);
  expect(found.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return found[0]!;
}

export const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Data>(sql, values)).rows;
const line = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await all(db, sql, values)).map((row) => String(row.line)).join("; ");

/** What a row's message says to every seller: not what this one's row does, which
 * it quotes or lists at its end. */
const masked = (message: unknown) =>
  String(message)
    .replace(/'[^']*'/gu, "'...'")
    .replace(/(: ).*\.$/su, "$1...");

type Dated = Record<string, unknown> & { created_at: string; updated_at: string };
/** A row of a commit's result, without the times at which each runtime moved it. */
function moved(row: Dated & { committed_at: string | null; row_version: string }, batch: number) {
  const { created_at, committed_at, updated_at, row_version } = row;
  expect(row_version.slice(0, 23)).toBe(updated_at.slice(0, 23));
  if (committed_at) {
    const times = [created_at, committed_at, updated_at].map((time) => Date.parse(time));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times[1]).toBeLessThanOrEqual(batch);
  }
  return { ...row, created_at: "", committed_at: committed_at && "committed", updated_at: "", row_version: "" };
}
/** A job's result, with the times of its batch told from `at`, when it was saved.
 * The request made the batch before its job, unless the lane had to. */
function dated(result: unknown, at: unknown, asked: unknown) {
  const read = JSON.parse(String(result)) as { batch?: Dated & { rows: Parameters<typeof moved>[0][] } } | null;
  if (!read?.batch) return result;
  const time = (of: unknown) => (of as Date).getTime();
  const from = (text: string) => ["before", "then", "after"][Math.sign(Date.parse(text) - time(at)) + 1]!;
  const { created_at: created, updated_at: updated } = read.batch;
  const made = Date.parse(created) <= time(asked) ? created : from(created);
  const rows = read.batch.rows.map((row) => moved(row, Date.parse(updated)));
  // The incumbent ends a commit's last unit apart from what the row did to its batch.
  const last = rows.length > 0 ? "with its rows" : from(updated);
  return JSON.stringify({ ...read, batch: { ...read.batch, created_at: made, updated_at: last, rows } });
}

// Every column of a job but its times, which are told from each other.
async function jobs(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT (to_jsonb(j)-'result'-'claimed_until'-'next_eligible_at'-'started_at'-'completed_at'-'updated_at')::text AS job,
        result::text AS result,updated_at,created_at,CASE WHEN claimed_until IS NOT NULL THEN 'claimed' END AS claim,
        CASE WHEN next_eligible_at=created_at THEN 'at once' WHEN status='queued' THEN round(extract(epoch FROM next_eligible_at-updated_at))||'s'
          ELSE 'moved' END AS waits,
        started_at>=created_at AS started,completed_at>=COALESCE(started_at,created_at) AS ended,
        updated_at=COALESCE(completed_at,updated_at) AS moved_last,updated_at>now()-interval '10 minutes' AS recent
        FROM inventory_import_batch_jobs j ORDER BY j.created_at,job_id`,
  );
  return rows.map(({ result, updated_at, created_at, ...row }) => ({
    ...row,
    result: dated(result, updated_at, created_at),
  }));
}
const units = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(u)-'claim_token'-'claimed_until'-'completed_at'-'updated_at'-'created_at')::text AS unit,
        CASE WHEN u.claim_token IS NOT NULL THEN 'taken' END AS token,CASE WHEN u.claimed_until IS NOT NULL THEN 'claimed' END AS claim,
        u.completed_at>=u.created_at AS ended,u.updated_at=COALESCE(u.completed_at,u.updated_at) AS moved_last,
        CASE WHEN u.created_at<=COALESCE(j.started_at,u.created_at) THEN u.created_at::text ELSE 'cut by the lane' END AS made
        FROM inventory_import_batch_work_units u JOIN inventory_import_batch_jobs j USING (job_id) ORDER BY job_id,unit_id`,
  );
// What a job's readers were told.
async function told(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT e.job_id,e.event_name,(e.snapshot-'updatedAt'-'startedAt'-'completedAt'-'result')::text AS snapshot,
        (e.snapshot->'result')::text AS result,date_trunc('milliseconds',e.created_at) AS at,j.created_at AS asked,
        row_number() OVER (PARTITION BY e.job_id ORDER BY e.sequence)=e.sequence AS in_order,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once,
        (e.snapshot->>'startedAt')::timestamptz=date_trunc('milliseconds',j.started_at) AS started,
        (e.snapshot->>'completedAt')::timestamptz=date_trunc('milliseconds',j.completed_at) AS ended
        FROM inventory_import_batch_job_events e JOIN inventory_import_batch_jobs j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
  return rows.map(({ result, at, asked, ...row }) => ({ ...row, result: dated(result, at, asked) }));
}
const batches = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(b)-'created_at'-'updated_at')::text AS batch,b.updated_at>=b.created_at AS moved,
        CASE WHEN EXISTS (SELECT 1 FROM inventory_import_batch_jobs j WHERE j.payload->>'batchId'=b.batch_id AND j.created_at<b.created_at)
          THEN 'made by the lane' ELSE b.created_at::text END AS made
        FROM inventory_import_batches b ORDER BY batch_id`,
  );
const rowsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(r)-ARRAY['created_at','updated_at','committed_at','commit_claim_token','commit_claimed_until'])::text AS row,
        CASE WHEN created_at=updated_at THEN 'as made' ELSE 'since' END AS moved,committed_at BETWEEN created_at AND updated_at AS in_time,
        CASE WHEN commit_claim_token IS NOT NULL THEN 'for '||round(extract(epoch FROM commit_claimed_until-updated_at))||'s' END AS claim
        FROM inventory_import_batch_rows r ORDER BY batch_id,row_number`,
  );
/** A committed row that is claimed again keeps that claim, which its receipt is named by. */
async function claimsKept(db: PgQueryable) {
  const rows = await all(
    db,
    "SELECT row_id,batch_id,commit_claim_token AS token FROM inventory_import_batch_rows WHERE commit_claim_token IS NOT NULL ORDER BY row_id",
  );
  const keyOf = ({ row_id, batch_id, token }: Data) => {
    const of = [batch_id, row_id, token].map(String).join(":");
    return createHash("sha256")
      .update(inventoryMutationAttemptFromSource(of, "import-commit-row") + "\n")
      .digest("hex");
  };
  const sql = "SELECT attempt_key FROM inventory_mutation_attempts WHERE attempt_key=ANY($1::text[])";
  const known = new Set((await all(db, sql, [rows.map(keyOf)])).map(({ attempt_key }) => attempt_key));
  return rows.map((row) => ({ row: row.row_id, receipt: known.has(keyOf(row)) ? "its own" : "none" }));
}
const baselines = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(b)-'shadow_verified_at')::text AS baseline,shadow_verified_at>now()-interval '10 minutes' AS recent
        FROM inventory_switch_cutover_baselines b ORDER BY account_id`,
  );
const RECENT = "BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute'";
// Every column of Inventory's events but their ids and times. What is undone spends
// positions, so an event is known by its order.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(e)-ARRAY['global_position','event_id','occurred_at','recorded_at'])::text AS event,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,recorded_at ${RECENT} AS recent
        FROM event_store_events e ORDER BY global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// Receipts but for their keys, which name a claim, as does the intent of a row's.
const attempts = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(a)-'attempt_key'-'completed_at'-CASE family WHEN 'import-commit-row' THEN 'intent_hash' ELSE '' END)::text AS receipt,
        completed_at ${RECENT} AS recent FROM inventory_mutation_attempts a ORDER BY family,target_id,a.completed_at`,
  );
const drafts = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(o)-ARRAY['message','next_attempt_at','claimed_at','claimed_until','claim_token','accepted_at','created_at','updated_at'])::text AS draft,
        (message#-'{snapshot,committedAt}')::text AS message,(message#>>'{snapshot,committedAt}')::timestamptz=r.committed_at AS one_time,
        CASE WHEN claim_token IS NOT NULL THEN 'claimed' END AS claim,accepted_at=o.updated_at AS settled,
        CASE WHEN state<>'sending' THEN round(extract(epoch FROM next_attempt_at-o.updated_at)) END AS waits
        FROM inventory_import_draft_listing_outbox o LEFT JOIN inventory_import_batch_rows r ON r.row_id=o.message_id ORDER BY message_id`,
  );
const fences = (db: PgQueryable) =>
  all(db, "SELECT to_jsonb(f)::text AS fence FROM inventory_channel_sku_fences f ORDER BY 1");
// What closing an item's stock leaves of those who held it, here and with them.
const reservations = (db: PgQueryable) =>
  all(
    db,
    "SELECT reservation_id,owner_stream_id,status,release_status,released_at>created_at AS released FROM event_owner_stream_reservations ORDER BY 1",
  );
const closures = (db: PgQueryable) =>
  all(
    db,
    `SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at ${RECENT} AS recent FROM event_owner_stream_invalidations ORDER BY 1`,
  );
const terminals = (db: PgQueryable) =>
  all(
    db,
    "SELECT request_id,status,binding::text AS binding,CASE WHEN updated_at>created_at THEN 'moved' END AS moved FROM event_request_terminals ORDER BY 1",
  );
/** Which item each certificate was taken by. */
const holders = (db: PgQueryable) =>
  all(db, "SELECT to_jsonb(h)::text AS holder FROM inventory_certificate_holders h ORDER BY 1");
const kept = [
  ...[batches, rowsOf, claimsKept, baselines, events, heads, attempts, drafts, fences, reservations, closures, holders],
] as const;
// The row count of every table but the job events', which `told` compares: a lane
// that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r'
        AND c.relname NOT IN ('inventory_import_batch_job_events','event_store_aggregate_snapshots') ORDER BY 1`,
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
/** Equal rows, none of whose own checks failed. */
async function same(read: (db: PgQueryable) => Promise<Data[]>, native: PgQueryable, inc: PgQueryable) {
  const rows = await read(native);
  expect(rows).toEqual(await read(inc));
  for (const row of rows) expect(Object.values(row)).not.toContain(false);
}

export type ProbeInput = { interval?: number; owner?: string; wakes?: boolean };
export type Pass = Readonly<{
  receipt: () => Promise<string>;
  /** Tells it that its worker is stopping. */
  stop: () => void;
  /** Kills it, as when its machine is lost. */
  crash: () => Promise<void>;
}>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: Configuration,
  passwords: Passwords,
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "inventory-import-batch-jobs-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        Object.entries(logins).map(([login, { role }]) => {
          const u = new URL(config.url);
          u.username = role;
          u.password = passwords[login as keyof Passwords];
          u.hostname = "localhost";
          u.port = String(proxy.port);
          u.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: fixtureCaPath(dir),
          }).toString();
          return [login, u.href];
        }),
      );
      const start = (input: ProbeInput = {}): Pass => {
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
          if (result.length > 64) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        // It may end before it reads all it is told.
        proc.stdin.on("error", () => {});
        const told = { ...urls, marker: config.marker, interval: 1, owner: WORKER, ...input };
        proc.stdin.write(JSON.stringify(told) + "\n");
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("import batch jobs runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
            return receipt;
          },
          stop: () => void proc.stdin.write("stop\n"),
          crash: async () => {
            proc.kill("SIGKILL");
            expect(await done).toBe(false);
          },
        };
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await start().receipt()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type Services = ReturnType<typeof servicesOf>["importBatches"];
export type CreateRequest = Omit<Parameters<Services["enqueueCreateBatchJob"]>[0], "accountId">;
export type SavedListRequest = Omit<Parameters<Services["createSavedListImportBatch"]>[0], "accountId">;
export type LiveSnapshot = Parameters<Services["ingestConnectorLiveSnapshot"]>[0];
export type Asked = Readonly<{ job: string; batch: string; input: string; account: string }>;
export type ImportJobs = Awaited<ReturnType<typeof importJobs>>;

export const SELLER = "acc_seller";

/** What a case does with the two copies. */
async function importJobs(admin: PgTransactionalPool, config: Configuration, start: (input?: ProbeInput) => Pass) {
  const { native, control, requests, inc, otherControl, otherRequests } = databases(admin);
  const services = new Map([
    [native, servicesOf(native, requests)],
    [inc, servicesOf(inc, otherRequests)],
  ]);
  const imports = services.get(inc)!.importBatches;
  const context = (account: string): EventStoreContext => ({
    tenantId: "tnt_import_batch_jobs_fixture" as EventStoreContext["tenantId"],
    audit: { performedByUserId: "usr_asker", forAccountId: account as AccountId } as EventStoreContext["audit"],
  });
  const attempt = (account: string) => withInventoryMutationAttempt(context(account), randomUUID());

  const onBoth = async (sql: string, values: readonly unknown[] = []) => {
    for (const db of [native, inc]) await db.query(sql, values);
  };
  const insert = (table: string, row: Data) => {
    const names = Object.keys(row);
    const values = Object.values(row).map((value) => (Array.isArray(value) ? JSON.stringify(value) : value));
    return onBoth(
      `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")})`,
      values,
    );
  };

  /** Everything a request stored through the incumbent, in the native copy too. */
  const mirror = async (job: string): Promise<Asked> => {
    const [found] = await all(
      inc,
      `SELECT payload->>'batchId' AS batch,COALESCE(payload#>>'{create,inputId}',payload#>>'{commit,inputId}') AS input,
          payload->>'accountId' AS account FROM inventory_import_batch_jobs WHERE job_id=$1`,
      [job],
    );
    const { batch, input, account } = found!;
    const asked = { job, batch: String(batch), input: String(input), account: String(account) };
    const copy = (table: string, condition: string, ...values: string[]) =>
      admin.query(
        `INSERT INTO ${schemas.native}.${table} SELECT * FROM ${schemas.inc}.${table} WHERE ${condition} ON CONFLICT DO NOTHING`,
        values,
      );
    await copy("inventory_import_batch_job_inputs", "input_id=$1", asked.input);
    await copy("inventory_import_snapshot_rows", "input_id=$1", asked.input);
    await copy("inventory_import_batches", "batch_id=$1", asked.batch);
    await copy("inventory_import_commit_inputs", "input_id=$1", asked.input);
    for (const table of ["jobs", "job_events", "work_units"])
      await copy(`inventory_import_batch_${table}`, "job_id=$1", job);
    // The receipts of requests. Those of the lanes are each lane's own.
    await copy("inventory_mutation_attempts", "family NOT IN ('import-commit-row','item-create','item-adjust')");
    return asked;
  };
  /** The same file, asked for through the incumbent, in both copies. */
  const ask = async (request: CreateRequest, account = SELLER) => {
    const job = await imports.enqueueCreateBatchJob({ ...request, accountId: account as AccountId }, attempt(account));
    return mirror(job.jobId);
  };
  const askSavedList = async (request: SavedListRequest, account = SELLER) =>
    mirror(
      (await imports.createSavedListImportBatch({ ...request, accountId: account as AccountId }, attempt(account)))
        .jobId,
    );
  /** An export of a paired connector. It replaces the ones before it. */
  const askLive = async (snapshot: LiveSnapshot) => {
    const { batchId } = await imports.ingestConnectorLiveSnapshot(snapshot);
    const table = "inventory_import_connector_shadows";
    await admin.query(`DELETE FROM ${schemas.native}.${table}`);
    await admin.query(`INSERT INTO ${schemas.native}.${table} SELECT * FROM ${schemas.inc}.${table}`);
    // The checks of the exports it replaced ended with it.
    await admin.query(`UPDATE ${schemas.native}.inventory_import_batch_jobs AS job
      SET status=ended.status,error_message=ended.error_message,claim_owner_id=NULL,claimed_until=NULL,
        completed_at=ended.completed_at,updated_at=ended.updated_at
      FROM ${schemas.inc}.inventory_import_batch_jobs AS ended
      WHERE ended.job_id=job.job_id AND job.status IN ('queued','running')
        AND ended.error_message='import_check_replaced_by_newer_export'`);
    const [job] = await all(inc, "SELECT job_id FROM inventory_import_batch_jobs WHERE payload->>'batchId'=$1", [
      batchId,
    ]);
    return mirror(String(job?.job_id));
  };
  /** The rows of a batch that both have checked, to be put into stock. */
  const askCommit = async ({ batch, account }: Asked) => {
    const params = { batchId: batch, accountId: account as AccountId };
    return mirror((await imports.enqueueCommitBatchJob(params, attempt(account))).jobId);
  };
  /** A seller's own addition of one to an item, through the incumbent. */
  const addOne = (db: PgTransactionalPool, itemId: string) =>
    services
      .get(db)!
      .items.adjustItem({ accountId: SELLER as AccountId, itemId, quantityDelta: 1, reason: "Found" }, attempt(SELLER));
  const gone = () =>
    onBoth(
      "TRUNCATE inventory_import_batch_job_inputs,inventory_import_batches,inventory_import_batch_jobs,inventory_import_connector_shadows,inventory_switch_cutover_baselines CASCADE",
    );
  /** Nor is anything left that a commit writes. */
  const unstocked = async () => {
    await gone();
    await onBoth(
      "TRUNCATE inventory_items,event_store_streams,event_store_events,inventory_mutation_attempts,inventory_import_draft_listing_outbox,inventory_channel_sku_fences,event_owner_stream_reservations,event_owner_stream_invalidations,inventory_certificate_holders RESTART IDENTITY CASCADE",
    );
    for (const db of [requests, otherRequests]) await db.query("TRUNCATE event_request_terminals");
  };

  /** Every wait and claim of the open jobs and units is over. */
  const lapse = async (dbs: readonly PgQueryable[] = [native, inc]) => {
    for (const db of dbs) {
      await db.query(
        "UPDATE inventory_import_batch_jobs SET next_eligible_at=now()-interval '1 second',claimed_until=claimed_until-interval '1 day' WHERE status IN ('queued','running')",
      );
      await db.query(
        "UPDATE inventory_import_batch_work_units SET claimed_until=claimed_until-interval '1 day' WHERE state='running'",
      );
      // The native lane waits for as long after a unit was given up.
      await db.query(
        "UPDATE inventory_import_batch_work_units SET updated_at=updated_at-interval '1 day' WHERE state='queued' AND attempt_count>0",
      );
    }
  };

  // The incumbent runs until its lane is idle, as the worker keeps it running.
  const ts = async (
    db = inc,
    plane = otherControl,
    { worker = WORKER, signal }: { worker?: string; signal?: AbortSignal } = {},
  ) => {
    const runner = incumbent(services.get(db)!, worker);
    for (let processed = 0; ; ) {
      const turn = await tryRunWithRenewedLease(
        createPostgresWorkerLeasePort(plane),
        { leaseName: "job:" + lane, ownerId: worker, ttlMs: 30_000, renewIntervalMs: 1_500, signal },
        (leased) => runner.runOnce(leased),
      );
      if (!turn.acquired) return "contended";
      if (turn.result.processed === 0) return `processed ${processed}`;
      processed += turn.result.processed;
    }
  };
  /** One pass. The worker's question before it finds something whenever the pass does, and
   * otherwise only what a unit holds back or a job without its units. */
  const probe = async (input?: ProbeInput) => {
    const asked = (await all(native, PENDING)).length > 0;
    const uncut = (await all(native, UNCUT)).length > 0;
    const receipt = await start(input).receipt();
    if (receipt.startsWith("ran ")) {
      const found = !receipt.startsWith("ran 0 ");
      const uncounted = !found && asked && (uncut || (await all(native, HELD_BACK)).length > 0);
      expect({ receipt, asked: asked && !uncounted }).toEqual({ receipt, asked: found });
    }
    return receipt;
  };
  /** Passes until one finds nothing to do, as how much one gets through is the
   * machine's. What they took, worked through, changed and could not do. */
  const drain = async () => {
    const sums = [0, 0, 0, 0];
    for (;;) {
      const receipt = await probe();
      const counts = /^ran (\d+) (\d+) (\d+) (\d+)$/u.exec(receipt)?.slice(1).map(Number);
      if (!counts) return receipt;
      if (counts.every((count) => count === 0)) return "ran " + sums.join(" ");
      for (const [i, count] of counts.entries()) sums[i]! += count;
    }
  };
  const comeDue = () => control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");

  /** Where a job stands, how long it waits if it does, and what its asker reads. */
  const state = (db: PgQueryable, { job }: Asked) =>
    line(
      db,
      `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),'attempt '||attempt_count,
          CASE WHEN status='running' THEN CASE WHEN claim_owner_id LIKE 'parked:%' THEN 'parked' WHEN claim_owner_id IS NULL THEN 'by its units' ELSE 'claimed' END END,
          CASE WHEN status='queued' THEN 'for '||round(extract(epoch FROM next_eligible_at-updated_at))||'s' END,
          progress->>'message',error_message) AS line FROM inventory_import_batch_jobs WHERE job_id=$1`,
      [job],
    );
  /** How many of a job's units there are in each state and on each attempt. */
  const unitStates = (db: PgQueryable, { job }: Asked) =>
    line(
      db,
      `SELECT concat_ws(' ',count(*),state,'attempt '||attempt_count,result->>'status',error_message) AS line
        FROM inventory_import_batch_work_units WHERE job_id=$1
        GROUP BY state,attempt_count,result->>'status',error_message ORDER BY 1`,
      [job],
    );
  /** What the rows of a batch came to, and which of them came to the same. */
  const rowStates = async (db: PgQueryable, { batch }: Asked) => {
    const rows = await all(
      db,
      `SELECT row_number,concat_ws(' ',status,resolution_status,product_id,held_reason) AS came,validation_errors AS errors
        FROM inventory_import_batch_rows WHERE batch_id=$1 ORDER BY row_number`,
      [batch],
    );
    const outcomes = new Map<string, unknown[]>();
    for (const { row_number, came, errors } of rows) {
      const outcome = [came, ...(errors as unknown[]).map(masked)].join(" ");
      outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), row_number]);
    }
    return [...outcomes].map(([outcome, numbers]) => `${numbers.join(", ")} ${outcome}`).join("; ");
  };
  /** How many of a batch's rows came to the same. */
  const census = (db: PgQueryable, { batch }: Asked) =>
    line(
      db,
      `SELECT concat_ws(' ',count(*),status,resolution_status,held_reason) AS line
        FROM inventory_import_batch_rows WHERE batch_id=$1 GROUP BY status,resolution_status,held_reason ORDER BY 1`,
      [batch],
    );
  const batchState = (db: PgQueryable, { batch }: Asked) =>
    line(
      db,
      `SELECT concat_ws(' ',status,total_count,accepted_count,rejected_count,committed_count) AS line
        FROM inventory_import_batches WHERE batch_id=$1`,
      [batch],
    );

  const receipts: string[] = [];
  const note = (tag: string, ...said: string[]) => receipts.push(`${tag}=${said.join(" | ")}`);
  /** Each message that a row was refused with. */
  const refusals = new Set<string>();
  /** Equal but for the jobs where the native lane's own history differs. */
  const parity = async (whole = true) => {
    for (const read of kept) await same(read, native, inc);
    await same(terminals, requests, otherRequests);
    const said =
      "SELECT DISTINCT jsonb_array_elements_text(validation_errors) AS message FROM inventory_import_batch_rows";
    for (const { message } of await all(native, said)) refusals.add(masked(message));
    expect(await counts(native)).toEqual(await counts(inc));
    expect(await all(control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
    if (!whole) return;
    await same(jobs, native, inc);
    await same(units, native, inc);
    await same(told, native, inc);
  };
  const both = async (tag: string) => {
    note(tag, await drain(), await ts());
    await parity();
  };

  const until = async (what: string, met: () => Promise<boolean>) => {
    for (let tries = 0; !(await met()); tries++) {
      if (tries > 2_000) throw new Error("it never came to " + what);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const busy = async (where: string) =>
    (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${where}`)).rows.length > 0;
  const asleep = () => busy("wait_event='PgSleep'");
  /** The native lane waits for what another session has locked. */
  const waiting = () => busy(`usename='${logins.target.role}' AND wait_event_type='Lock'`);
  /** No session of the native lane is left. */
  const ended = () => until("the end of its session", async () => !(await busy(`usename='${logins.target.role}'`)));
  /** No statement or transaction of anyone else for a while. */
  const quiet = async () => {
    let still = 0;
    await until("rest", async () => {
      still = (await busy("pid<>pg_backend_pid() AND state<>'idle'")) ? 0 : still + 1;
      return still > 25;
    });
  };
  /** Each insert into this table does this first. */
  const hinder = async (table: string, how: string, dbs: readonly PgQueryable[] = [native]) => {
    for (const db of dbs)
      await db.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
        CREATE TRIGGER hinder BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION hinder()`);
  };
  const unhinder = async (dbs: readonly PgQueryable[] = [native]) => {
    for (const db of dbs) await db.query("DROP FUNCTION hinder() CASCADE");
  };
  /** Another worker holds the lane's lease. */
  const elsewhere = <T>(work: () => Promise<T>) =>
    tryRunWithRenewedLease(
      createPostgresWorkerLeasePort(control),
      { leaseName: "job:" + lane, ownerId: "other-worker", ttlMs: 30_000, renewIntervalMs: 1_500 },
      work,
    );
  /** Another worker takes the lane's lease over. */
  const depose = async () => {
    await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
    await control.query(
      "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
    );
  };
  const schedules = (db: PgQueryable) =>
    all(
      db,
      `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
        FROM platform_scheduled_runners ORDER BY 1`,
    );

  return {
    ...{ admin, native, control, requests, inc, otherControl, otherRequests, major: config.major },
    ...{
      onBoth,
      insert,
      ask,
      askSavedList,
      askLive,
      askCommit,
      addOne,
      gone,
      unstocked,
      lapse,
      ts,
      start,
      probe,
      drain,
      comeDue,
    },
    ...{ state, unitStates, rowStates, census, batchState, receipts, refusals, note, parity, both },
    ...{ until, busy, asleep, waiting, ended, quiet, hinder, unhinder, elsewhere, depose, schedules },
  };
}

/** Notifications arrive in commit order, so once a drain's own does, so has every
 * wake committed before it. */
async function listening(admin: PgTransactionalPool) {
  type Wake = Data & { channel: string };
  const listener = (await admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
    on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
  };
  const wakes: Wake[] = [];
  let drains = 0;
  let pending: { id: string; resolve: () => void } | undefined;
  listener.on("notification", ({ channel, payload }) => {
    const { emittedAt, ...rest } = JSON.parse(payload ?? "null") as Data;
    if ("drain" in rest) {
      if (rest.drain === pending?.id) pending?.resolve();
      return;
    }
    // What a commit's first event is called, where no request is traced.
    const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
    wakes.push({ channel, ...rest, ...(minted && { correlationId: "event" }), emitted: typeof emittedAt });
  });
  for (const channel of channels) await listener.query("LISTEN " + channel);
  return {
    wakes: async () => {
      const id = "drain-" + ++drains;
      const seen = new Promise<void>((resolve) => {
        pending = { id, resolve };
      });
      await admin.query("SELECT pg_notify($1, $2)", [channels[0], JSON.stringify({ drain: id })]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          seen,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return wakes.splice(0);
    },
    // An error makes the pool drop the session, which still listens.
    close: () => listener.release(new Error("the fixture is done with it")),
  };
}

export async function withImportJobs(
  config: Configuration,
  work: (jobs: ImportJobs & { wakes: () => Promise<(Data & { channel: string })[]> }) => Promise<void>,
) {
  const pools = createMultiContextTestPools({ admin: config.url.href });
  try {
    const passwords = await setup(pools.admin, config.marker, config.major);
    const listener = await listening(pools.admin);
    try {
      await withProbe(config, passwords, async (start) => {
        const jobs = await importJobs(pools.admin, config, start);
        await work({ ...jobs, wakes: listener.wakes });
        expect(await jobs.schedules(jobs.control)).toEqual([{ runner_name: lane, interval_ms: 1, on_interval: true }]);
        expect(await jobs.schedules(jobs.otherControl)).toEqual([]);
      });
    } finally {
      listener.close();
    }
  } finally {
    await closeMultiContextTestPools(pools);
  }
}
