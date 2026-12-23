/**
 * Read-only shadow census for a native projection cutover. It rebuilds the
 * named registered groups from the start of a deployed environment's stored
 * facts into a disposable target and control plane on a loopback PostgreSQL,
 * running the same native runner code the host serves (the
 * `native-group-census` binary), then counts how each rebuild ended: completed,
 * stalled on a shape the port does not build, or quarantined streams. The
 * deployed environment is only read: the binary makes every source session
 * read-only for its whole life before opening any. Only counts keyed by
 * projection name leave the run; no URL, payload or identifier is written. That
 * includes the disposable server's own log, which the workflow prints when the
 * job ends: a constraint failure there would quote the stored fact's row.
 *
 * Run from a workflow job that exports the direct URLs of the contexts the plan
 * names (`DATABASE_URL_<CONTEXT>`) and the managed CA (`PGSSLROOTCERT`), with a
 * loopback superuser URL for the disposable PostgreSQL (`CENSUS_DISPOSABLE_URL`).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { bootstrapContextDatabase, composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import { createPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { admitPostgresClientConnection, managedPostgresRunnerCaFileName } from "@chase-sets/event-core-postgres/pool";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { bootstrapPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { workerContextRegistry } from "./context-registry";
import {
  NATIVE_SHARED_GROUPS,
  contextEnvironmentToken,
  isNativeSharedGroupName,
  sharedGroupAppends,
  sharedGroupReadsIndexing,
  sharedGroupSources,
  type NativeSharedGroupName,
} from "./native-shared-groups";

export const NATIVE_GROUP_CENSUS_VERSION = "native-group-census/v1";
const TARGET_ROLE = "native_census_target";
const CONTROL_ROLE = "native_census_control";
const REPORT_LIMIT = 1 << 20;
/** Longer than the slowest group's pass and the counts that follow it. */
const FINAL_STEP_MS = 5 * 60_000;
const OUTCOMES = new Set(["completed", "failed", "contended", "step-limit", "time-limit", "indexing-required"]);
const ERRORS = new Set([
  "identity",
  "session",
  "lease",
  "source",
  "generation",
  "recovery",
  "stalled",
  "handler",
  "transaction-budget",
  "unsettled",
  "database",
  "cursor",
  "drain",
]);

export type CensusPlan = Readonly<{
  groups: readonly NativeSharedGroupName[];
  target: string;
  sources: readonly string[];
  indexing: boolean | undefined;
}>;

/** Reactions that write rows and append no events, so they fold no stream of their target. */
const ROWS_ONLY: readonly NativeSharedGroupName[] = ["evidence-erasure", "repricing-signal"];

/**
 * Foreign keys another group's table holds to a table the named group truncates.
 * PostgreSQL refuses that reset even while the referencing table is empty, so the
 * census drops the key before the rebuild and adds it back over the rebuilt rows.
 */
const REFERENCING_KEYS: Partial<Record<NativeSharedGroupName, Readonly<{ table: string; constraint: string }>>> = {
  "scope-registry": { table: "catalog_merge_candidates", constraint: "catalog_merge_candidates_scope_record_fk" },
};

type ForeignKeyReport = Readonly<{ table: string; constraint: string; holds: boolean }>;

/** Drops the keys the plan's resets would meet and returns what adds each back over the rebuilt rows. */
async function detachReferencingKeys(target: URL, groups: readonly NativeSharedGroupName[]) {
  const keys = groups.flatMap((name) => REFERENCING_KEYS[name] ?? []);
  const detached = await withClient(target, async (db) => {
    const definitions: string[] = [];
    for (const { table, constraint } of keys) {
      const found = await db.query<{ definition: string }>(
        "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2 AND contype = 'f'",
        [table, constraint],
      );
      if (!found.rows[0]) throw new Error("A foreign key the census detaches is missing.");
      // Added back over every rebuilt row, also where the deployed key was never validated.
      definitions.push(found.rows[0].definition.replace(/ NOT VALID$/u, ""));
      await db.query(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint}`);
    }
    return definitions;
  });
  return async (): Promise<ForeignKeyReport[]> =>
    withClient(target, async (db) => {
      const report: ForeignKeyReport[] = [];
      for (const [i, { table, constraint }] of keys.entries()) {
        let holds = true;
        try {
          await db.query(`ALTER TABLE ${table} ADD CONSTRAINT ${constraint} ${detached[i]}`);
        } catch (error) {
          if ((error as { code?: unknown }).code !== "23503") throw error;
          holds = false;
        }
        report.push({ table, constraint, holds });
      }
      return report;
    });
}

/** The groups in order: registered, distinct, one target context, and the indexing decision only where read. */
export function planCensus(names: readonly string[], indexing: string | undefined): CensusPlan {
  if (names.length === 0 || names.length > 32) throw new Error("Name between 1 and 32 groups.");
  for (const [i, name] of names.entries()) {
    if (!isNativeSharedGroupName(name) || names.indexOf(name) !== i)
      throw new Error("Groups must be registered native groups, each once.");
  }
  const groups = names as NativeSharedGroupName[];
  const target = NATIVE_SHARED_GROUPS[groups[0]!].targetContextName;
  if (groups.some((name) => NATIVE_SHARED_GROUPS[name].targetContextName !== target))
    throw new Error("Every group must write the same target context.");
  // A group that appends first folds streams of its target, which the census copies from the deployed context.
  const sources = [
    ...new Set([
      ...groups.flatMap((name) => sharedGroupSources(name)),
      ...(groups.some((name) => sharedGroupAppends(name) && !ROWS_ONLY.includes(name)) ? [target] : []),
    ]),
  ];
  const reads = groups.some((name) => sharedGroupReadsIndexing(name));
  if (indexing !== undefined && !["on", "off"].includes(indexing)) throw new Error("Indexing is on or off.");
  if (reads !== (indexing !== undefined)) throw new Error("Give the indexing decision exactly when a group reads it.");
  return Object.freeze({ groups, target, sources, indexing: indexing === undefined ? undefined : indexing === "on" });
}

/** A deployed context URL as the host would verify it, re-pointed at the census CA bundle. */
export function censusSourceUrl(raw: string | undefined, managedCa: string, bundle: string): string {
  if (!raw || !/^[\x21-\x7e]+$/u.test(raw)) throw new Error("A source context URL is missing.");
  // The managed client's own admission decides the URL is verified against the exported CA.
  let verified = false;
  try {
    verified =
      basename(managedCa) === managedPostgresRunnerCaFileName &&
      admitPostgresClientConnection(raw, { GITHUB_ACTIONS: "true", RUNNER_TEMP: dirname(managedCa) }).transport ===
        "verified-managed";
  } catch {
    verified = false;
  }
  const url = new URL(raw);
  if (!verified || [...url.searchParams.keys()].length !== 3)
    throw new Error("A source context URL is not a verified managed URL.");
  url.searchParams.set("sslrootcert", bundle);
  return url.href;
}

/** A loopback superuser URL for the disposable PostgreSQL; nothing else is accepted. */
export function disposableUrl(raw: string | undefined): URL {
  const url = raw ? URL.parse(raw) : null;
  if (
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost"].includes(url.hostname)
  )
    throw new Error("CENSUS_DISPOSABLE_URL must name a loopback PostgreSQL.");
  return url;
}

type GroupReport = Readonly<{
  group: string;
  outcome: string;
  error?: string;
  steps: number;
  processed: number;
  checkpoints?: readonly number[];
}>;

type ReferenceReport = Readonly<{ table: string; rows: number }>;

/** `later`: events the source gained after the copy, which a rebuild may have refused; null if not counted. */
type HistoryReport = Readonly<{ streams: string; events: number; later: number | null }>;

/** `<context>.<aggregate>-`, never a whole stream identifier. */
const streamPrefix = /^[a-z][a-z-]{0,62}\.[a-z][a-z-]{0,62}-$/u;

/** The binary's report, accepted only in its closed shape. */
export function parseBinaryReport(
  text: string,
  plan: CensusPlan,
): Readonly<{
  groups: readonly GroupReport[];
  reference: readonly ReferenceReport[];
  history: readonly HistoryReport[];
}> {
  const report: unknown = JSON.parse(text);
  const shape = report as { target?: unknown; groups?: unknown; reference?: unknown; history?: unknown };
  if (
    !report ||
    typeof report !== "object" ||
    shape.target !== plan.target ||
    !Array.isArray(shape.groups) ||
    !Array.isArray(shape.reference) ||
    !Array.isArray(shape.history) ||
    !Object.keys(report).every((key) => ["groups", "history", "reference", "target"].includes(key))
  )
    throw new Error("The census binary returned an unexpected report.");
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  // Reference tables copied into the target before a group's rebuild: table names and row counts only.
  const reference = (shape.reference as Record<string, unknown>[]).map((entry, i, all) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).sort().join() !== "rows,table" ||
      typeof entry.table !== "string" ||
      !identifier.test(entry.table) ||
      all.findIndex((other) => other?.table === entry.table) !== i ||
      !count(entry.rows)
    )
      throw new Error("The census binary returned an unexpected reference entry.");
    return entry as ReferenceReport;
  });
  // Streams copied into the target's event store before any rebuild: stream kinds and event counts only.
  const history = (shape.history as Record<string, unknown>[]).map((entry, i, all) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).sort().join() !== "events,later,streams" ||
      typeof entry.streams !== "string" ||
      !streamPrefix.test(entry.streams) ||
      all.findIndex((other) => other?.streams === entry.streams) !== i ||
      !count(entry.events) ||
      (entry.later !== null && !count(entry.later))
    )
      throw new Error("The census binary returned an unexpected history entry.");
    return entry as HistoryReport;
  });
  const groups = shape.groups as Record<string, unknown>[];
  if (groups.length !== plan.groups.length) throw new Error("The census binary skipped a group.");
  const entries = groups.map((entry, i) => {
    const keys = Object.keys(entry).sort();
    const allowed = ["checkpoints", "error", "group", "outcome", "processed", "steps"];
    if (
      entry.group !== plan.groups[i] ||
      !OUTCOMES.has(entry.outcome as string) ||
      (entry.error !== undefined && !ERRORS.has(entry.error as string)) ||
      (entry.outcome === "failed") !== (entry.error !== undefined) ||
      !count(entry.steps) ||
      !count(entry.processed) ||
      (entry.checkpoints !== undefined &&
        (!Array.isArray(entry.checkpoints) || !entry.checkpoints.every((c) => count(c)))) ||
      !keys.every((key) => allowed.includes(key))
    )
      throw new Error("The census binary returned an unexpected group entry.");
    return entry as GroupReport;
  });
  return { groups: entries, reference, history };
}

const identifier = /^[a-z][a-z0-9_]{0,62}$/u;

function poolFor(url: string, max = 2) {
  return createPgPool(url, { max }) as PgTransactionalPool & { end: () => Promise<void> };
}

/** One loopback session through the managed client seam. */
async function withClient<T>(url: URL | string, work: (db: PgTransactionalPool) => Promise<T>) {
  const pool = poolFor(url.toString(), 1);
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

/** A fresh login role owning a fresh database of the same name, on the disposable server. */
async function createOwnedDatabase(admin: PgTransactionalPool, name: string) {
  if (!identifier.test(name)) throw new Error("invalid disposable name");
  const existing = await admin.query<{ taken: boolean }>(
    "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname=$1) OR EXISTS (SELECT FROM pg_database WHERE datname=$1) AS taken",
    [name],
  );
  if (existing.rows[0]?.taken) throw new Error("The disposable PostgreSQL is not fresh.");
  const password = randomBytes(32).toString("hex");
  await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
  // PostgreSQL quotes the failing row and statement in its log; no session of this role may write one.
  await admin.query(`ALTER ROLE ${name} SET log_min_messages = 'panic'`);
  await admin.query(`CREATE DATABASE ${name} OWNER ${name}`);
  return password;
}

/** Refuses to read any stored fact unless a fresh session of the role keeps its errors out of the server log. */
async function requireQuietSessions(url: URL) {
  const shown = await withClient(url, (db) => db.query<{ log_min_messages: string }>("SHOW log_min_messages"));
  if (shown.rows[0]?.log_min_messages !== "panic")
    throw new Error("The disposable PostgreSQL would log the facts it refuses.");
}

/** The census role's own login on the disposable server, to its database of the same name. */
function loginUrl(base: URL, role: string, password: string) {
  const url = new URL(base.href);
  url.username = role;
  url.password = password;
  url.pathname = "/" + role;
  url.search = "";
  return url;
}

async function runBinary(binary: string, runnerTemp: string, input: unknown, timeoutMs: number) {
  const proc = spawn(binary, [], {
    // The binary trusts only the bundle under this RUNNER_TEMP; nothing else is inherited.
    env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: runnerTemp },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: timeoutMs,
    windowsHide: true,
  });
  let out = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    out += chunk;
    if (out.length > REPORT_LIMIT) proc.kill();
  });
  const code = new Promise<number | null>((resolve) => {
    proc.once("error", () => resolve(null));
    proc.once("close", (status) => resolve(status));
  });
  proc.stdin.on("error", () => proc.kill());
  proc.stdin.end(JSON.stringify(input));
  const status = await code;
  if (status !== 0)
    throw new Error(`The census binary exited without a report (${status === 2 ? "input refused" : "failed"}).`);
  return out;
}

/** Counts by projection name from the disposable target: no stream, event or row identifiers. */
async function targetCounts(target: URL) {
  return withClient(target, async (db) => ({
    ledger: (
      await db.query<{ key: string; status: string; events: number }>(
        "SELECT projection_key AS key, status, count(*)::int AS events FROM event_subscription_applications GROUP BY 1,2 ORDER BY 1,2",
      )
    ).rows,
    blocked: (
      await db.query(
        "SELECT projection_key AS key, state, count(*)::int AS streams, sum(deferred_event_count)::int AS deferred FROM event_projection_blocked_streams GROUP BY 1,2 ORDER BY 1,2",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key AS key, failure_kind, event_type, count(*)::int AS events FROM event_projection_poison_events GROUP BY 1,2,3 ORDER BY 1,2,3",
      )
    ).rows,
    checkpoints: (
      await db.query(
        "SELECT checkpoint_key AS key, last_global_position::text AS position FROM event_subscription_checkpoints ORDER BY 1",
      )
    ).rows,
    generations: (
      await db.query<{ projection: string; state: string; rebuilding: boolean; revision: number | null }>(
        "SELECT g.projection_name AS projection, g.state, g.rebuilding_generation IS NOT NULL AS rebuilding, r.projection_revision AS revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING (target_context_name, projection_name) ORDER BY 1",
      )
    ).rows,
  }));
}

export type CensusOptions = Readonly<{
  environment: string;
  groups: readonly string[];
  indexing?: string;
  binary: string;
  out: string;
  env: Readonly<Record<string, string | undefined>>;
  /** When the binary is killed. It starts no step in the last five minutes before that, or in the last half of a shorter limit. */
  timeoutMs?: number;
  timeLimitSeconds?: number;
}>;

export async function runNativeGroupCensus(options: CensusOptions) {
  if (!["staging", "production", "test"].includes(options.environment)) throw new Error("Unknown environment.");
  if (!isAbsolute(options.binary) || /^[/\\]{2}/u.test(options.binary))
    throw new Error("The binary path must be local and absolute.");
  const plan = planCensus(options.groups, options.indexing);
  const managedCa = options.env.PGSSLROOTCERT;
  if (!managedCa || !isAbsolute(managedCa)) throw new Error("The managed Postgres CA was not exported.");
  const admin = disposableUrl(options.env.CENSUS_DISPOSABLE_URL);
  const entry = workerContextRegistry.find((context) => context.contextName === plan.target);
  if (!entry) throw new Error("The target context is not a worker context.");
  const dir = await mkdtemp(join(tmpdir(), "native-group-census-"));
  let proxy: Awaited<ReturnType<typeof startTlsProxy>> | undefined;
  try {
    const passwords = await withClient(admin, async (db) => ({
      target: await createOwnedDatabase(db, TARGET_ROLE),
      control: await createOwnedDatabase(db, CONTROL_ROLE),
    }));
    const target = loginUrl(admin, TARGET_ROLE, passwords.target);
    const control = loginUrl(admin, CONTROL_ROLE, passwords.control);
    for (const url of [target, control]) await requireQuietSessions(url);
    // Extensions the target schema names need the server's superuser; the rest belongs to the census role.
    const schema = composeModuleSchemaSql(entry.module);
    const extensions = [...schema.matchAll(/CREATE EXTENSION IF NOT EXISTS ([a-z_]+)/gu)].map((m) => m[1]!);
    const adminOnTarget = new URL(admin.href);
    adminOnTarget.pathname = "/" + TARGET_ROLE;
    await withClient(adminOnTarget, async (db) => {
      for (const name of new Set(extensions)) await db.query(`CREATE EXTENSION IF NOT EXISTS ${name}`);
    });
    for (const [url, bootstrap] of [
      [target, (pool: PgTransactionalPool) => bootstrapContextDatabase(entry.module, pool)],
      [control, (pool: PgTransactionalPool) => bootstrapPlatformControlPlane(pool)],
    ] as const) {
      const pool = poolFor(url.href);
      try {
        await bootstrap(pool);
      } finally {
        await pool.end();
      }
    }
    const restoreKeys = await detachReferencingKeys(target, plan.groups);
    // The binary verifies every session as a deployed host does: the managed CA
    // for the deployed sources and a run-local CA for the loopback terminator.
    const tlsDir = join(dir, "tls");
    await mkdir(tlsDir, { mode: 0o700 });
    const certificates = await createCertificates(tlsDir);
    proxy = await startTlsProxy(certificates.serverA, { host: admin.hostname, port: Number(admin.port || "5432") });
    // The terminator holds its key in memory; no run-local private key outlives its start.
    const runCa = await readFile(certificates.caA, "utf8");
    await rm(tlsDir, { recursive: true, force: true });
    const runnerTemp = join(dir, "runner");
    await mkdir(runnerTemp, { mode: 0o700 });
    const bundle = join(runnerTemp, managedPostgresRunnerCaFileName);
    await writeFile(bundle, (await readFile(managedCa, "utf8")).trimEnd() + "\n" + runCa, {
      mode: 0o600,
    });
    const port = String(proxy.port);
    const verified = (url: URL) => {
      const tls = new URL(url.href);
      tls.hostname = "localhost";
      tls.port = port;
      tls.search = new URLSearchParams({
        sslmode: "verify-full",
        uselibpqcompat: "true",
        sslrootcert: bundle,
      }).toString();
      return tls.href;
    };
    const timeoutMs = options.timeoutMs ?? 75 * 60_000;
    const input = {
      groups: plan.groups,
      // The last step still ends, and the report is written, before the binary would be killed.
      timeLimitSeconds:
        options.timeLimitSeconds ??
        Math.max(1, Math.floor((timeoutMs - Math.min(FINAL_STEP_MS, timeoutMs / 2)) / 1000)),
      sources: Object.fromEntries(
        plan.sources.map((context) => [
          context,
          censusSourceUrl(options.env[`DATABASE_URL_${contextEnvironmentToken(context)}`], managedCa, bundle),
        ]),
      ),
      target: verified(target),
      control: verified(control),
      ...(plan.indexing === undefined ? {} : { indexing: plan.indexing }),
    };
    const { groups, reference, history } = parseBinaryReport(
      await runBinary(options.binary, runnerTemp, input, timeoutMs),
      plan,
    );
    const foreignKeys = await restoreKeys();
    const counts = await targetCounts(target);
    const postgres = await withClient(
      target,
      async (db) => (await db.query("SHOW server_version_num")).rows[0]?.server_version_num,
    );
    const clean =
      groups.every((g) => g.outcome === "completed") &&
      counts.blocked.length === 0 &&
      counts.poison.length === 0 &&
      foreignKeys.every((key) => key.holds) &&
      counts.ledger.every((row) => row.status === "applied") &&
      counts.generations.every((row) => row.state === "active" && !row.rebuilding);
    const record = {
      version: NATIVE_GROUP_CENSUS_VERSION,
      environment: options.environment,
      target: plan.target,
      sources: plan.sources,
      disposablePostgres: String(postgres),
      result: clean ? "clean" : "review",
      groups,
      reference,
      history,
      foreignKeys,
      ...counts,
    };
    await mkdir(dirname(options.out), { recursive: true });
    await writeFile(options.out, JSON.stringify(record, null, 2) + "\n");
    return record;
  } finally {
    await proxy?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function splitGroups(list: string) {
  return list.split(",").map((name) => name.trim());
}

async function main() {
  const { values } = parseArgs({
    options: {
      environment: { type: "string" },
      groups: { type: "string" },
      indexing: { type: "string" },
      binary: { type: "string" },
      out: { type: "string" },
      plan: { type: "boolean" },
    },
    strict: true,
  });
  if (values.plan) {
    // Before any authority exists: validate the groups and name the contexts to export.
    if (!values.groups) throw new Error("Usage: --plan --groups a,b [--indexing on|off]");
    const plan = planCensus(splitGroups(values.groups), values.indexing);
    process.stdout.write(plan.sources.join(",") + "\n");
    return 0;
  }
  if (!values.environment || !values.groups || !values.binary || !values.out)
    throw new Error(
      "Usage: --environment <staging|production> --groups a,b --binary <path> --out <file> [--indexing on|off]",
    );
  const record = await runNativeGroupCensus({
    environment: values.environment,
    groups: splitGroups(values.groups),
    indexing: values.indexing,
    binary: values.binary,
    out: values.out,
    env: process.env,
  });
  return record.result === "clean" ? 0 : 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      // Never echo a URL or driver detail: only our own messages are printed.
      console.error(
        error instanceof Error && /^[A-Z][\w ,.'()<>|-]*$/u.test(error.message) ? error.message : "Census failed.",
      );
      process.exit(1);
    },
  );
}
