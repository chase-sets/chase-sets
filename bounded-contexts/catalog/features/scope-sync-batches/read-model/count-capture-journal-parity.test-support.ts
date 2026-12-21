import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";

export const captureParityDatabase = "catalog_count_capture_parity";
const frameLimit = 512 * 1024;
const lockSql = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const readOwnerSql =
  "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE owner_hash=$1 ORDER BY position DESC LIMIT 1";
const readSql =
  "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position DESC LIMIT 1";
const admissionLatestSql =
  "SELECT DISTINCT ON (run_id) payload FROM catalog_scope_sync_count_capture_history ORDER BY run_id, position DESC";
const noticeOwnerSql =
  "SELECT DISTINCT ON (run_id) payload FROM catalog_scope_sync_count_capture_history WHERE owner_hash = $1 ORDER BY run_id, position DESC";
const appendSql =
  "INSERT INTO catalog_scope_sync_count_capture_history (run_id, owner_hash, payload) VALUES ($1, $2, $3::jsonb)";
const baselineScopeSql = `SELECT scope_record_id,product_domain,scope_kind,lifecycle_status,
to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
FROM catalog_scope_records WHERE scope_record_id = $1 ORDER BY scope_record_id ASC LIMIT 2`;
const baselineMappingsSql = `SELECT mapping_id,scope_record_id,provider_key,unit_key,set_id,
to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
FROM catalog_provider_scope_mappings
WHERE scope_record_id = $1 AND review_status IN ('accepted', 'auto-accepted')
ORDER BY scope_record_id ASC,provider_key ASC,unit_key ASC LIMIT 4`;
export const baselineProfilesSql = `SELECT provider_key, profile_key, profile_version, ingestion_unit_key,
  active, lifecycle, profile_json, executable_mapping_contract_json
FROM catalog_provider_integration_profile_versions
WHERE provider_key = $1
ORDER BY provider_key ASC, profile_version DESC`;
export const baselineAuthoritySql = {
  "baseline-usage":
    "SELECT payload,folded_through::text AS folded_through FROM catalog_scope_sync_count_usage_authority WHERE account_slot=$1",
  "baseline-usage-history": `SELECT h.position::text AS history_position,h.event_id,h.payload,h.recorded_at
      FROM catalog_scope_sync_count_history h
      WHERE h.account_slot=$1 AND h.event_kind='usage' AND h.position > $2::bigint ORDER BY h.position`,
  "baseline-totals": `SELECT
(SELECT count(*) FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='debit'
  AND recorded_at > $2::timestamptz)::text AS debits,
COALESCE((SELECT sum(GREATEST(0,(budget->'creditedProviderRequestLimits'->>'scrydex')::bigint))
  FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
  OR updated_at > $2::timestamptz),0)::text AS reserved`,
  "baseline-allocations": `SELECT a.event_id,a.quote_id,a.payload,a.recorded_at,
(SELECT count(*) FROM catalog_scope_sync_count_history d
  WHERE d.account_slot=a.account_slot AND d.quote_id=a.quote_id AND d.event_kind='debit')::text AS converted,
(SELECT min(e.recorded_at) FROM catalog_scope_sync_count_history e
  WHERE e.account_slot=a.account_slot AND e.quote_id=a.quote_id AND e.event_kind='allocation-ended') AS ended_at
FROM catalog_scope_sync_count_history a
WHERE a.account_slot=$1 AND a.event_kind='allocated'
  AND ($2::text IS NULL OR a.quote_id=$2) AND ($3::timestamptz IS NULL OR a.recorded_at >= $3::timestamptz)
ORDER BY a.position`,
} as const;
const baselineWindowMs = 30 * 60 * 1000;
const baselineEffectsSql = `SELECT
(SELECT count(*) FROM catalog_scope_sync_batches) AS batches,
(SELECT count(*) FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
  AND COALESCE((budget->'creditedProviderRequestLimits'->>'scrydex')::bigint, 0) > 0) AS reservations,
(SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'integration') AS jobs,
(SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'catalog-sync-scope') AS enqueues,
(SELECT count(*) FROM catalog_source_observation_integration_work_units) AS imports`;
const effectsSql = `SELECT
    (SELECT count(*) FROM catalog_scope_sync_batches)::text AS batches,
    (SELECT count(*) FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
        AND COALESCE((budget->'creditedProviderRequestLimits'->>'scrydex')::bigint, 0) > 0)::text AS reservations,
    (SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'integration')::text AS jobs,
    (SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'catalog-sync-scope')::text AS enqueues,
    (SELECT count(*) FROM catalog_source_observation_integration_work_units)::text AS imports`;
const usageSql =
  "SELECT payload FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='usage' ORDER BY position DESC LIMIT 1";
const totalsSql = `SELECT
    (SELECT count(*) FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='debit' AND recorded_at > $2::timestamptz)::text AS debits,
    COALESCE((SELECT sum(GREATEST(0,(budget->'creditedProviderRequestLimits'->>'scrydex')::bigint)) FROM catalog_scope_sync_batches WHERE status IN ('queued','running') OR updated_at > $2::timestamptz),0)::text AS reserved`;
const acquisitionsSql = `SELECT d.event_id AS debit_id,d.recorded_at,d.count_kind,r.payload AS result
    FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'
    WHERE d.account_slot=$1 AND d.quote_id=$2 AND d.event_kind='debit' ORDER BY d.position LIMIT 3`;

function localBinary(path: string) {
  return isAbsolute(path) && !/^[/\\]{2}/u.test(path);
}

export function captureParityConfig(raw?: string, token?: string, binary?: string) {
  if (raw === undefined && token === undefined && binary === undefined) return undefined;
  const fixtureUrl =
    /^postgres(?:ql)?:\/\/catalog_count_capture_parity:[^/?#@\s]+@127\.0\.0\.1:[1-9][0-9]{0,4}\/catalog_count_capture_parity$/u;
  const url = raw && fixtureUrl.test(raw) ? URL.parse(raw) : null;
  if (
    !url ||
    Number(url.port) > 65_535 ||
    url.port === "5432" ||
    !token ||
    !/^[a-f0-9]{64}$/u.test(token) ||
    !binary ||
    !localBinary(binary)
  ) {
    throw new Error("Expected the complete disposable Catalog capture parity opt-in.");
  }
  return { url: url.href, token, binary };
}

export async function assertCaptureParityDatabase(db: PgQueryable, token: string) {
  const result = await db.query(
    "SELECT current_user::text AS role, current_setting('server_version_num')::integer / 10000 AS major, " +
      "pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked, " +
      "NOT EXISTS (SELECT 1 FROM unnest(ARRAY['catalog_scope_sync_count_capture_history'," +
      " 'catalog_scope_sync_count_history','catalog_scope_sync_count_usage_authority','catalog_scope_sync_batches','catalog_source_observation_integration_durable_jobs'," +
      " 'catalog_source_observation_integration_work_units','catalog_scope_records','catalog_provider_scope_mappings'," +
      " 'catalog_provider_integration_profile_versions']) AS fixture(name)" +
      " WHERE pg_catalog.to_regclass('public.' || fixture.name) IS NOT NULL) AS empty " +
      "FROM pg_catalog.pg_database WHERE datname = $1 AND datname = pg_catalog.current_database()",
    [captureParityDatabase, "catalog-count-capture-parity:" + token],
  );
  if (!isDeepStrictEqual(result.rows, [{ role: captureParityDatabase, major: 18, marked: true, empty: true }])) {
    throw new Error("Catalog capture parity refused an unbound or nonempty database.");
  }
}

const refusal = () => new Error("Invalid Catalog capture parity exchange.");

export type CaptureParityRequest = Readonly<{
  runId: string;
  ownerHash: string;
  requestId: string;
  phase: "bootstrap" | "baseline";
  nowMs: number;
  action:
    | { kind: "debit"; fingerprint: string }
    | { kind: "result"; sequence: number; status: number }
    | { kind: "finish" }
    | { kind: "stop" }
    | { kind: "seal"; dispatchId: string; runnerRunId: string; runnerRunAttempt: number }
    | { kind: "retain"; snapshot: unknown; receipt: unknown }
    | { kind: "complete"; body: unknown }
    | { kind: "baseline" }
    | { kind: "baselineCommand"; scopeRecordId: string; authority: unknown }
    | { kind: "initialNotice" };
}>;

export type CaptureBaselineBindings = Readonly<{
  scope: string;
  slot: string;
  outcome: "baseline" | "refused" | "storage";
  /** The folded authority's last complete check. */
  usageObservedAtMs: number;
  /** The seeded summary's position; the fixture always seeds a readable summary. */
  usageFoldedThrough: string;
  command?: Readonly<{ admitted: unknown; response: unknown }>;
}>;

const baselineLease = ["baseline-begin", "lock", "read"] as const;
const baselineRoster = ["baseline-scope", "baseline-mappings", "baseline-profiles"] as const;
const baselineAuthority = [
  "baseline-usage",
  "baseline-usage-history",
  "baseline-totals",
  "baseline-allocations",
  "baseline-effects",
] as const;
function baselineSequence({ outcome, command }: CaptureBaselineBindings) {
  return [
    ...(command ? (["admission-begin", "lock", "admission-latest", "admission-append", "commit"] as const) : []),
    ...baselineLease,
    "append",
    "commit",
    ...baselineRoster,
    ...(outcome === "refused" ? [] : baselineAuthority),
    ...baselineLease,
    "append",
    ...(outcome === "baseline" ? (["append"] as const) : []),
    ...(outcome === "storage" ? (["append", "rollback", ...baselineLease, "append"] as const) : []),
    "commit",
    ...(command ? (["baseline-readback"] as const) : []),
    "done",
  ] as const;
}
type BaselineStep = ReturnType<typeof baselineSequence>[number];

export type CaptureNoticeBindings = Readonly<{
  before: unknown;
  written: unknown;
  response: unknown;
}>;

const noticeSequence = [
  "notice-owner",
  "notice-begin",
  "lock",
  "read-before",
  "append",
  "read-pending",
  "commit",
  "notice-readback",
  "done",
] as const;

export function captureNoticeCommand(
  frame: unknown,
  step: (typeof noticeSequence)[number],
  request: CaptureParityRequest,
  expected: CaptureNoticeBindings,
) {
  switch (step) {
    case "notice-owner":
      if (isDeepStrictEqual(frame, { kind: step, sql: noticeOwnerSql, params: [request.ownerHash] })) return {};
      break;
    case "notice-begin":
    case "commit":
      if (isDeepStrictEqual(frame, { kind: step })) return {};
      break;
    case "lock":
      if (captureParityCommand(frame, "begin", request).kind === "lock") return {};
      break;
    case "read-before":
    case "read-pending":
    case "notice-readback":
      if (
        isDeepStrictEqual(frame, {
          kind: step === "notice-readback" ? step : "read",
          sql: readSql,
          params: [request.runId],
        })
      )
        return {};
      break;
    case "append": {
      const command = captureParityCommand(frame, "read", request);
      if (command.kind === "append" && isDeepStrictEqual(JSON.parse(command.payload), expected.written))
        return { payload: command.payload };
      break;
    }
    case "done":
      if (isDeepStrictEqual(frame, { kind: step, result: "initial-notice", response: expected.response })) return {};
  }
  throw refusal();
}

function checkBaselineAppend(
  payload: string,
  request: CaptureParityRequest,
  scope: string,
  row: "open" | "record" | "finish" | "stop",
) {
  const value: unknown = JSON.parse(payload);
  if (
    !value ||
    typeof value !== "object" ||
    !("scopeRecordId" in value) ||
    value.scopeRecordId !== scope ||
    !("status" in value) ||
    value.status !== (row === "stop" ? "stopped" : "open") ||
    !("request" in value) ||
    !isDeepStrictEqual(value.request, row === "finish" ? null : { requestId: request.requestId, phase: "baseline" }) ||
    !("sends" in value) ||
    !isDeepStrictEqual(value.sends, []) ||
    !("baseline" in value) ||
    (row === "open" || row === "stop"
      ? value.baseline !== null
      : !value.baseline ||
        typeof value.baseline !== "object" ||
        !("selection" in value.baseline) ||
        !value.baseline.selection ||
        typeof value.baseline.selection !== "object" ||
        !("scopeRecordId" in value.baseline.selection) ||
        value.baseline.selection.scopeRecordId !== scope)
  )
    throw refusal();
  return value;
}

// The fixture chooses the complete trace before launching the probe. Wrong
// scope, slot, order, SQL, or extra frames cannot reach Postgres.
export function captureBaselineCommand(
  frame: unknown,
  step: BaselineStep,
  request: CaptureParityRequest,
  binding: Pick<CaptureBaselineBindings, "scope" | "slot" | "usageObservedAtMs" | "usageFoldedThrough" | "command">,
) {
  switch (step) {
    case "admission-begin":
      if (binding.command && isDeepStrictEqual(frame, { kind: step })) return { kind: step };
      break;
    case "admission-latest":
      if (binding.command && isDeepStrictEqual(frame, { kind: step, sql: admissionLatestSql, params: [] }))
        return { kind: step };
      break;
    case "admission-append": {
      const command = captureParityCommand(frame, "read", request);
      if (
        binding.command &&
        command.kind === "append" &&
        isDeepStrictEqual(JSON.parse(command.payload), binding.command.admitted)
      )
        return { kind: step, payload: command.payload };
      break;
    }
    case "baseline-readback":
      if (binding.command && isDeepStrictEqual(frame, { kind: step, sql: readSql, params: [request.runId] }))
        return { kind: step };
      break;
    case "baseline-begin":
    case "commit":
    case "rollback":
      if (isDeepStrictEqual(frame, { kind: step })) return { kind: step };
      break;
    case "lock":
    case "read":
    case "append": {
      const command = captureParityCommand(
        frame,
        step === "lock" ? "begin" : step === "read" ? "locked" : "read",
        request,
      );
      if (command.kind === step) return command;
      break;
    }
    case "baseline-scope":
    case "baseline-mappings": {
      const sql = step === "baseline-scope" ? baselineScopeSql : baselineMappingsSql;
      if (isDeepStrictEqual(frame, { kind: step, sql, params: [binding.scope] })) return { kind: step, sql };
      break;
    }
    case "baseline-profiles":
      if (isDeepStrictEqual(frame, { kind: step, sql: baselineProfilesSql, params: ["scrydex"] }))
        return { kind: step, sql: baselineProfilesSql };
      break;
    case "baseline-usage":
    case "baseline-usage-history":
    case "baseline-totals":
    case "baseline-allocations": {
      // The caller supplies the seeded clock/observation independently. Never derive
      // the executable statement or its bindings from a child's proposed frame.
      const sql = baselineAuthoritySql[step];
      const totalsSince = binding.usageObservedAtMs - baselineWindowMs;
      const allocationsSince = request.nowMs - baselineWindowMs;
      const params =
        step === "baseline-usage"
          ? [binding.slot]
          : step === "baseline-usage-history"
            ? [binding.slot, binding.usageFoldedThrough]
            : step === "baseline-totals"
              ? [binding.slot, totalsSince]
              : [binding.slot, null, allocationsSince];
      if (isDeepStrictEqual(frame, { kind: step, sql, params })) {
        return {
          kind: step,
          sql,
          params: params.map((value) => (typeof value === "number" ? new Date(value).toISOString() : value)),
        };
      }
      break;
    }
    case "baseline-effects":
      if (isDeepStrictEqual(frame, { kind: step, sql: baselineEffectsSql, params: [] }))
        return { kind: step, sql: baselineEffectsSql };
  }
  throw refusal();
}

type Preflight = "preflight" | "snapshot" | "effects" | "usage" | "totals" | "acquisitions";
type State =
  | Preflight
  | "begin"
  | "locked"
  | "read"
  | "appended"
  | "read-back"
  | "failed"
  | "committed"
  | "rolled-back";

// These values come from the parent-owned seed, never from the child's frame.
export type CaptureCompletionBindings = Readonly<{ slot: string; quoteId: string | null; since: string | null }>;

export function captureCompletionCommand(
  frame: unknown,
  state: State,
  runId: string,
  binding: CaptureCompletionBindings,
) {
  if (state === "preflight" && isDeepStrictEqual(frame, { kind: "snapshot", sql: readSql, params: [runId] }))
    return "snapshot";
  if (state === "snapshot" && isDeepStrictEqual(frame, { kind: "effects", sql: effectsSql, params: [] }))
    return "effects";
  if (binding.quoteId !== null) {
    if (state === "effects" && isDeepStrictEqual(frame, { kind: "usage", sql: usageSql, params: [binding.slot] }))
      return "usage";
    if (
      state === "usage" &&
      isDeepStrictEqual(frame, { kind: "totals", sql: totalsSql, params: [binding.slot, binding.since] })
    )
      return "totals";
    if (
      state === "totals" &&
      isDeepStrictEqual(frame, { kind: "acquisitions", sql: acquisitionsSql, params: [binding.slot, binding.quoteId] })
    )
      return "acquisitions";
  }
  if (
    state === (binding.quoteId === null ? "effects" : "acquisitions") &&
    isDeepStrictEqual(frame, { kind: "begin-retention" })
  )
    return "begin-retention";
  throw refusal();
}

type Command =
  | { kind: "lock" }
  | { kind: "read" }
  | { kind: "read-owner" }
  | { kind: "append"; payload: string }
  | { kind: "commit" }
  | { kind: "rollback" };

// No SQL strings from the child are executed. A frame must match the exact
// operation, lease order and case binding before the parent issues its own SQL.
export function captureParityCommand(
  frame: unknown,
  state: State,
  binding: Pick<CaptureParityRequest, "runId" | "ownerHash" | "action">,
): Command {
  if (
    state === "begin" &&
    isDeepStrictEqual(frame, { kind: "lock", sql: lockSql, params: ["catalog-count-capture"] })
  ) {
    return { kind: "lock" };
  }
  const action = binding.action.kind;
  const retains = action === "retain" || action === "complete";
  if (
    action === "seal" &&
    state === "locked" &&
    isDeepStrictEqual(frame, { kind: "read-owner", sql: readOwnerSql, params: [binding.ownerHash] })
  ) {
    return { kind: "read-owner" };
  }
  if (
    action !== "seal" &&
    (state === "locked" || (retains && state === "appended")) &&
    isDeepStrictEqual(frame, { kind: "read", sql: readSql, params: [binding.runId] })
  ) {
    return { kind: "read" };
  }
  if (state === "read" && frame && typeof frame === "object" && "params" in frame && Array.isArray(frame.params)) {
    const payload: unknown = frame.params[2];
    if (
      typeof payload === "string" &&
      isDeepStrictEqual(frame, {
        kind: "append",
        sql: appendSql,
        params: [binding.runId, binding.ownerHash, payload],
      })
    ) {
      const value: unknown = JSON.parse(payload);
      if (
        value &&
        typeof value === "object" &&
        "runId" in value &&
        value.runId === binding.runId &&
        "ownerHash" in value &&
        value.ownerHash === binding.ownerHash
      )
        return { kind: "append", payload };
    }
  }
  const canCommit = retains ? state === "read-back" : state === "appended" || (action !== "seal" && state === "read");
  if (canCommit && isDeepStrictEqual(frame, { kind: "commit" })) return { kind: "commit" };
  if (state !== "committed" && state !== "rolled-back" && isDeepStrictEqual(frame, { kind: "rollback" })) {
    return { kind: "rollback" };
  }
  throw refusal();
}

const changeResult = {
  result: "recorded",
  finish: "finished",
  stop: "stopped",
  seal: "sealed",
  retain: "retained",
} as const;

function terminal(frame: unknown, state: State, action: CaptureParityRequest["action"]["kind"], readBack: unknown) {
  if (
    action === "debit" &&
    isDeepStrictEqual(frame, { kind: "done", result: "debited", sequence: 1 }) &&
    state === "committed"
  )
    return "debit:1";
  if (
    action === "complete" &&
    state === "committed" &&
    readBack &&
    typeof readBack === "object" &&
    "receipt" in readBack &&
    readBack.receipt &&
    isDeepStrictEqual(frame, { kind: "done", result: "complete", receipt: readBack.receipt })
  )
    return { receipt: readBack.receipt };
  if (
    action !== "debit" &&
    action !== "complete" &&
    action !== "baseline" &&
    action !== "baselineCommand" &&
    action !== "initialNotice" &&
    state === "committed"
  ) {
    const result = changeResult[action];
    if (isDeepStrictEqual(frame, { kind: "done", result })) return result;
  }
  if (state === "committed" || state === "rolled-back") {
    if (isDeepStrictEqual(frame, { kind: "done", result: "refused" })) return "refused";
  }
  if (state === "rolled-back" && isDeepStrictEqual(frame, { kind: "done", result: "storage" })) return "storage";
  if (
    action === "complete" &&
    (state === "preflight" || state === "snapshot") &&
    isDeepStrictEqual(frame, { kind: "done", result: "refused" })
  )
    return "refused";
  throw refusal();
}

export async function replayCaptureJournal(
  pool: PgTransactionalPool,
  binary: string,
  request: CaptureParityRequest,
  completion?: CaptureCompletionBindings,
  baseline?: CaptureBaselineBindings,
  notice?: CaptureNoticeBindings,
) {
  if (
    !localBinary(binary) ||
    (request.action.kind === "complete") !== (completion !== undefined) ||
    (request.action.kind === "baseline" || request.action.kind === "baselineCommand") !== (baseline !== undefined) ||
    (request.action.kind === "baselineCommand") !== (baseline?.command !== undefined) ||
    (baseline?.command !== undefined && baseline.outcome !== "baseline") ||
    (request.action.kind === "initialNotice") !== (notice !== undefined) ||
    (request.phase === "baseline") !== (baseline !== undefined || notice !== undefined)
  )
    throw refusal();
  const db = await pool.connect();
  const child = spawn(binary, [], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => {
    // A stopped process is handled by the frame and exit checks.
  });
  const stream = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const next = stream[Symbol.asyncIterator]();
  let state: State = completion ? "preflight" : "begin";
  let readBack: unknown;
  let active = false;
  let discard = false;
  const begin = async () => {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    active = true;
    await db.query("SET LOCAL search_path = public, pg_catalog");
    await db.query("SET LOCAL statement_timeout = '3s'");
  };
  const finish = async (result: ReturnType<typeof terminal> | { baseline: unknown } | { response: unknown }) => {
    child.stdin.end();
    if (!(await next.next()).done || (await closed) !== 0) throw refusal();
    return result;
  };
  const respond = (reply: unknown) => {
    const response = JSON.stringify(reply);
    if (Buffer.byteLength(response) >= frameLimit) throw refusal();
    child.stdin.write(response + "\n");
  };
  try {
    if (completion || baseline || notice) {
      // This connection is discarded below so session settings cannot escape.
      await db.query("SET search_path = public, pg_catalog");
      await db.query("SET statement_timeout = '3s'");
    } else await begin();
    child.stdin.write(JSON.stringify(request) + "\n");
    const sequence = baseline ? baselineSequence(baseline) : undefined;
    let baselineLast: unknown;
    let baselineFailure = false;
    let baselineAppends = 0;
    const maxFrames = notice
      ? noticeSequence.length
      : (sequence?.length ?? (completion ? 12 : request.action.kind === "retain" ? 6 : 5));
    for (let count = 0; count < maxFrames; count++) {
      const line = await next.next();
      if (line.done || Buffer.byteLength(line.value) > frameLimit) throw refusal();
      const frame: unknown = JSON.parse(line.value);
      if (notice) {
        const step = noticeSequence[count]!;
        const command = captureNoticeCommand(frame, step, request, notice);
        let reply: unknown = { kind: "ack" };
        switch (step) {
          case "notice-owner": {
            if (active) throw refusal();
            const { rows } = await db.query<{ payload: unknown }>(noticeOwnerSql, [request.ownerHash]);
            if (!isDeepStrictEqual(rows, [{ payload: notice.before }])) throw refusal();
            reply = { kind: "row", payload: rows.map(({ payload }) => payload) };
            break;
          }
          case "notice-begin":
            if (active) throw refusal();
            await begin();
            break;
          case "lock":
            if (!active) throw refusal();
            await db.query(lockSql, ["catalog-count-capture"]);
            break;
          case "read-before":
          case "read-pending":
          case "notice-readback": {
            if (active !== (step !== "notice-readback")) throw refusal();
            const { rows } = await db.query<{ payload: unknown }>(readSql, [request.runId]);
            if (!isDeepStrictEqual(rows, [{ payload: step === "read-before" ? notice.before : notice.written }]))
              throw refusal();
            reply = { kind: "row", payload: rows[0]!.payload };
            break;
          }
          case "append":
            if (!active || !command.payload) throw refusal();
            await db.query(appendSql, [request.runId, request.ownerHash, command.payload]);
            break;
          case "commit":
            if (!active) throw refusal();
            try {
              await db.query("COMMIT");
              active = false;
            } catch {
              discard = true;
              throw refusal();
            }
            break;
          case "done":
            if (active) throw refusal();
            return await finish({ response: notice.response });
        }
        respond(reply);
        continue;
      }
      if (baseline && sequence) {
        const step = sequence[count];
        if (step === "done") {
          if (active || baselineFailure !== (baseline.outcome === "storage")) throw refusal();
          if (baseline.command) {
            const { response } = baseline.command;
            if (isDeepStrictEqual(frame, { kind: "done", result: "baseline-command", response }))
              return await finish({ response });
          } else if (baseline.outcome !== "baseline") {
            if (isDeepStrictEqual(frame, { kind: "done", result: baseline.outcome }))
              return await finish(baseline.outcome);
          } else if (
            baselineLast &&
            typeof baselineLast === "object" &&
            "baseline" in baselineLast &&
            baselineLast.baseline &&
            "request" in baselineLast &&
            baselineLast.request === null &&
            isDeepStrictEqual(frame, { kind: "done", result: "baseline", baseline: baselineLast.baseline })
          ) {
            return await finish({ baseline: baselineLast.baseline });
          }
          throw refusal();
        }
        const command = captureBaselineCommand(frame, step!, request, baseline);
        let reply: unknown = { kind: "ack" };
        switch (command.kind) {
          case "admission-begin":
          case "baseline-begin":
            await begin();
            break;
          case "admission-latest": {
            if (!active) throw refusal();
            const { rows } = await db.query(admissionLatestSql);
            if (rows.length !== 0) throw refusal();
            reply = { kind: "row", payload: rows };
            break;
          }
          case "admission-append":
            if (!active) throw refusal();
            await db.query(appendSql, [request.runId, request.ownerHash, command.payload]);
            break;
          case "baseline-readback": {
            if (active) throw refusal();
            const { rows } = await db.query<{ payload: unknown }>(readSql, [request.runId]);
            if (rows.length !== 1 || !isDeepStrictEqual(rows[0]!.payload, baselineLast)) throw refusal();
            reply = { kind: "row", payload: rows[0]!.payload };
            break;
          }
          case "lock":
            await db.query(lockSql, ["catalog-count-capture"]);
            break;
          case "read": {
            const { rows } = await db.query<{ payload: unknown }>(readSql, [request.runId]);
            if (rows.length !== 1) throw refusal();
            reply = { kind: "row", payload: rows[0]!.payload };
            break;
          }
          case "append": {
            baselineAppends++;
            const expectedRow =
              baselineAppends === 1
                ? "open"
                : baseline.outcome === "refused" || baselineFailure
                  ? "stop"
                  : baselineAppends === 2
                    ? "record"
                    : "finish";
            const value = checkBaselineAppend(command.payload, request, baseline.scope, expectedRow);
            try {
              await db.query(appendSql, [request.runId, request.ownerHash, command.payload]);
              baselineLast = value;
            } catch (error) {
              if (
                sequence[count + 1] !== "rollback" ||
                baselineFailure ||
                !(
                  typeof error === "object" &&
                  error &&
                  "code" in error &&
                  error.code === "23514" &&
                  "constraint" in error &&
                  error.constraint === "fixture_baseline_no_finish"
                )
              )
                throw error;
              baselineFailure = true;
              reply = { kind: "error" };
            }
            break;
          }
          case "commit":
          case "rollback":
            if (command.kind === "rollback" && !baselineFailure) throw refusal();
            try {
              await db.query(command.kind === "commit" ? "COMMIT" : "ROLLBACK");
              active = false;
            } catch {
              discard = true;
              throw refusal();
            }
            break;
          case "baseline-scope":
          case "baseline-mappings":
            reply = { kind: "row", payload: (await db.query(command.sql, [baseline.scope])).rows };
            break;
          case "baseline-profiles":
            reply = { kind: "row", payload: (await db.query(command.sql, ["scrydex"])).rows };
            break;
          case "baseline-usage": {
            const { rows } = await db.query<{ payload: unknown; folded_through: string }>(command.sql, command.params);
            if (rows.length !== 1) throw refusal(); // The independent seed must actually be present.
            reply = { kind: "row", payload: { payload: rows[0]!.payload, folded_through: rows[0]!.folded_through } };
            break;
          }
          case "baseline-usage-history": {
            const { rows } = await db.query<{
              history_position: string;
              payload: unknown;
              recorded_at: Date | string;
            }>(command.sql, command.params);
            reply = {
              kind: "row",
              payload: rows.map(({ history_position, payload, recorded_at }) => ({
                history_position,
                payload,
                recorded_at: new Date(recorded_at).toISOString(),
              })),
            };
            break;
          }
          case "baseline-totals": {
            const { rows } = await db.query(command.sql, command.params);
            if (rows.length !== 1) throw refusal();
            reply = { kind: "row", payload: rows[0] };
            break;
          }
          case "baseline-allocations": {
            const { rows } = await db.query<{
              quote_id: string | null;
              payload: unknown;
              converted: string;
              recorded_at: Date | string;
              ended_at: Date | string | null;
            }>(command.sql, command.params);
            reply = {
              kind: "row",
              payload: rows.map(({ quote_id, payload, converted, recorded_at, ended_at }) => ({
                quote_id,
                payload,
                converted,
                recorded_at: new Date(recorded_at).toISOString(),
                ended_at: ended_at === null ? null : new Date(ended_at).toISOString(),
              })),
            };
            break;
          }
          case "baseline-effects": {
            const { rows } = await db.query(command.sql);
            if (rows.length !== 1) throw refusal();
            reply = { kind: "row", payload: rows[0] };
          }
        }
        respond(reply);
        continue;
      }
      if (state === "committed" || state === "rolled-back") {
        return await finish(terminal(frame, state, request.action.kind, readBack));
      }
      if (
        completion &&
        (state === "preflight" ||
          state === "snapshot" ||
          state === "effects" ||
          state === "usage" ||
          state === "totals" ||
          state === "acquisitions")
      ) {
        if (frame && typeof frame === "object" && "kind" in frame && frame.kind === "done")
          return await finish(terminal(frame, state, request.action.kind, readBack));
        const command = captureCompletionCommand(frame, state, request.runId, completion);
        if (command === "begin-retention") {
          await begin();
          state = "begin";
          respond({ kind: "ack" });
        } else {
          let payload: unknown;
          switch (command) {
            case "snapshot":
            case "usage": {
              const { rows } = await db.query<{ payload: unknown }>(command === "snapshot" ? readSql : usageSql, [
                command === "snapshot" ? request.runId : completion.slot,
              ]);
              payload = rows[0]?.payload ?? null;
              break;
            }
            case "effects":
            case "totals": {
              const { rows } =
                command === "effects"
                  ? await db.query(effectsSql)
                  : await db.query(totalsSql, [completion.slot, completion.since]);
              payload = rows[0] ?? null;
              break;
            }
            case "acquisitions": {
              const { rows } = await db.query<{
                debit_id: string;
                recorded_at: Date | string;
                count_kind: string;
                result: unknown;
              }>(acquisitionsSql, [completion.slot, completion.quoteId]);
              payload = rows.map(({ recorded_at, ...rest }) => ({
                ...rest,
                recorded_at_ms: new Date(recorded_at).getTime(),
              }));
            }
          }
          state = command;
          respond({ kind: "row", payload });
        }
        continue;
      }
      const command = captureParityCommand(frame, state, request);
      let reply: unknown = { kind: "ack" };
      try {
        switch (command.kind) {
          case "lock":
            await db.query(lockSql, ["catalog-count-capture"]);
            state = "locked";
            break;
          case "read":
          case "read-owner": {
            const { rows } = await db.query<{ payload: unknown }>(
              command.kind === "read-owner" ? readOwnerSql : readSql,
              [command.kind === "read-owner" ? request.ownerHash : request.runId],
            );
            if (rows.length > 1) throw refusal();
            reply = { kind: "row", payload: rows[0]?.payload ?? null };
            state = state === "appended" ? "read-back" : "read";
            if (state === "read-back") readBack = rows[0]?.payload;
            break;
          }
          case "append":
            await db.query(appendSql, [request.runId, request.ownerHash, command.payload]);
            state = "appended";
            break;
          case "commit":
          case "rollback":
            await db.query(command.kind === "commit" ? "COMMIT" : "ROLLBACK");
            active = false;
            state = command.kind === "commit" ? "committed" : "rolled-back";
        }
      } catch {
        // A failed terminal operation is not safe to interpret as refusal.
        if (command.kind === "commit" || command.kind === "rollback") {
          discard = true;
          throw refusal();
        }
        reply = { kind: "error" };
        state = "failed";
      }
      respond(reply);
    }
    throw refusal();
  } finally {
    child.stdin.destroy();
    stream.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    try {
      if (active && !discard) await db.query("ROLLBACK");
    } catch {
      discard = true;
    } finally {
      db.release(discard || completion || baseline || notice ? refusal() : undefined);
    }
    await closed;
  }
}
