#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readOption } from "./lib/cli-options.mjs";
import { DB_DURATION_BOUND_BATCH_SIZE, readDbDurationCompletionBounds } from "./lib/db-duration-completion-bounds.mjs";
import { listWorkspacePackages, repoRoot } from "./lib/repo.mjs";
import {
  DB_TEST_SCRIPT_SELECTOR,
  dbWorkspacePartitions,
  joinDbPartitions,
  validateRunWorkspacesSummary,
  workspaceScriptNames,
} from "./run-workspaces.mjs";
import {
  DB_DURATION_BASELINE_PATH,
  RECOMPUTE_SAMPLE_SIZE,
  driftBound,
  parseBaselineInstant,
  validateDbDurationBaseline,
} from "./check-structure/db-duration-baseline.mjs";

export const MAX_LOG_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const PRODUCER_CREATED_AT = "2026-10-05T04:44:41Z";
const WORKFLOW = "platform-db-duration-drift.yml";
const PAGE_SIZE = 100;
const MAX_ITEMS = 1000;
const MAX_RUNS_SCANNED = 2000;
const MAX_READS_IN_FLIGHT = 6;
const FRONTIER_LOOKAHEAD = 3;
const MAX_COMPLETION_BATCHES_IN_FLIGHT = 5;
const DETECTION_SAMPLE_SIZE = 10;
const DAY_MS = 86_400_000;
const RERUN_HORIZON_MS = 30 * DAY_MS + DAY_MS;
const SPLIT_TOPOLOGY = "api-other/v1";
const TWO_SHARD_TOPOLOGY = "api-other-sharded/v1";
const SHARDED_TOPOLOGY = "api-other-three-shards/v1";
const PARTITIONED_TOPOLOGY = "two-api-four-other/v1";
const LEGACY_TOPOLOGY = "monolithic/v1";
// Runs created before the workflow had a topology's jobs cannot be observations of it.
// Reading them would exhaust the scan cap before the first such cohort exists.
const topologyCreatedAt = new Map([
  [SHARDED_TOPOLOGY, "2026-12-30T00:00:00Z"],
  [PARTITIONED_TOPOLOGY, "2026-12-31T00:00:00Z"],
]);
const observationsStartAt = (topology) => topologyCreatedAt.get(topology) ?? PRODUCER_CREATED_AT;
const API_WORKSPACE = "@chase-sets/app-platform-api";
const apiJobName = "DB Profile Tests (api)";
const jobNames = new Map([
  [LEGACY_TOPOLOGY, ["DB Profile Tests"]],
  [SPLIT_TOPOLOGY, [apiJobName, "DB Profile Tests (other)"]],
  [TWO_SHARD_TOPOLOGY, [apiJobName, "DB Profile Tests (other-1)", "DB Profile Tests (other-2)"]],
  [
    SHARDED_TOPOLOGY,
    [apiJobName, "DB Profile Tests (other-1)", "DB Profile Tests (other-2)", "DB Profile Tests (other-3)"],
  ],
  [
    PARTITIONED_TOPOLOGY,
    [
      "DB Profile Tests (api-1)",
      "DB Profile Tests (api-2)",
      "DB Profile Tests (other-1)",
      "DB Profile Tests (other-2)",
      "DB Profile Tests (other-3)",
      "DB Profile Tests (other-4)",
    ],
  ],
]);
const isApiJobName = (name) => name.startsWith("DB Profile Tests (api");
// The workflow starts only the DB jobs that have tests to run, and the Discovery proof on its own when none has.
const discoveryParityJobName = "DB Profile Tests (discovery-parity)";
function isScopedJobSet(names) {
  const known = jobNames.get(PARTITIONED_TOPOLOGY);
  return (
    names.length < known.length && new Set(names).size === names.length && names.every((name) => known.includes(name))
  );
}
function isUnexpandedMatrix(name) {
  return (
    name === "DB Profile Tests (${{ matrix.db-workspace-group }})" || name === "DB Profile Tests (${{ matrix.cell }})"
  );
}

const dbJobNames = new Set([...jobNames.values()].flat());

function isDbJob(job) {
  return dbJobNames.has(job.name) || isUnexpandedMatrix(job.name);
}

function jobTopology(jobs) {
  for (const [topology, names] of jobNames) {
    if (jobs.length === names.length && names.every((name) => jobs.some((job) => job.name === name))) return topology;
  }
  throw new Error("Missing or duplicate DB job.");
}

const TRANSIENT_READ_TRANSPORT = new Set([
  "EAI_AGAIN",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function upperMedian(values) {
  if (!values.length || values.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("Median requires positive integer observations.");
  }
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

export function dbWorkspaceCensus(workspaces = listWorkspacePackages()) {
  const names = workspaces
    .filter((workspace) => workspaceScriptNames(workspace, DB_TEST_SCRIPT_SELECTOR).length > 0)
    .map((workspace) => workspace.name)
    .sort();
  if (!names.length || new Set(names).size !== names.length)
    throw new Error("Missing or duplicate DB workspace census.");
  return names;
}

export function classifyDbJob(options) {
  const { tasks: _tasks, ...result } = classifyDbJobTasks(options);
  return result;
}

function classifyDbJobTasks({ run, job, log, workspaceNames, exactCensus = false }) {
  const exclude = (reason) => ({ eligible: false, runId: run.id, jobId: job.id, reason });
  if (run.event !== "merge_group") return exclude("not-merge-group");
  if (job.status !== "completed" || job.conclusion !== "success") return exclude(`job-${job.conclusion ?? job.status}`);
  const lines = log.split(/\r?\n/).filter((line) => /^(?:\d{4}-\d{2}-\d{2}T\S+\s+)?RUN_WORKSPACES_SUMMARY /.test(line));
  if (lines.length !== 1) return exclude(lines.length ? "duplicate-summary" : "summary-less");
  let summary;
  try {
    summary = validateRunWorkspacesSummary(
      JSON.parse(lines[0].slice(lines[0].indexOf("RUN_WORKSPACES_SUMMARY ") + 23)),
    );
  } catch {
    return exclude("malformed-summary");
  }
  if (
    summary.scriptName !== "test:db" ||
    summary.failedCount ||
    summary.tasks.some((task) => task.outcome !== "passed")
  ) {
    return exclude("not-complete-green-db-summary");
  }
  if (new Set(summary.tasks.map((task) => `${task.workspace} ${task.script}`)).size !== summary.tasks.length)
    return exclude("duplicate-workspace");
  const durations = new Map();
  for (const { workspace, actualDurationMs } of summary.tasks)
    durations.set(workspace, (durations.get(workspace) ?? 0) + actualDurationMs);
  // A shard's membership depends on the historical duration hints. Validate
  // its actual tasks here and the exact, disjoint union across the attempt below.
  if (workspaceNames === null) workspaceNames = [...durations.keys()];
  if (workspaceNames.some((name) => !durations.has(name))) return exclude("scoped-summary");
  if (exactCensus && durations.size !== workspaceNames.length) return exclude("unexpected-workspace");
  const workspaces = Object.fromEntries(workspaceNames.map((name) => [name, durations.get(name)]));
  if (summary.tasks.some((task) => workspaceNames.includes(task.workspace) && task.actualDurationMs <= 0))
    return exclude("nonpositive-duration");
  const started = parseBaselineInstant(job.started_at);
  const completed = parseBaselineInstant(job.completed_at);
  if (completed <= started || completed - started > DAY_MS) throw new Error(`Invalid job wall time: ${job.id}`);
  return {
    eligible: true,
    runId: run.id,
    jobId: job.id,
    headSha: run.head_sha,
    completedAt: job.completed_at,
    workspaces,
    jobWallMs: completed - started,
    reason: "complete-green-summary-validated",
    tasks: summary.tasks,
  };
}

function validateSplitWorkspaceCensus(workspaceNames) {
  if (!workspaceNames.includes(API_WORKSPACE) || new Set(workspaceNames).size !== workspaceNames.length)
    throw new Error("Invalid split workspace census.");
}

// All cells of a run attempt form one wall-time observation.
export function classifyDbJobGroup({ run, members, workspaceNames, workspacePartitions = new Map() }) {
  const topology = jobTopology(members.map(({ job }) => job));
  if (topology === LEGACY_TOPOLOGY || new Set(members.map(({ job }) => job.id)).size !== members.length)
    throw new Error("Missing or duplicate DB group member.");
  const ordered = jobNames.get(topology).map((name) => members.find(({ job }) => job.name === name));
  validateSplitWorkspaceCensus(workspaceNames);
  const results = ordered.map(({ job, log }) => {
    validateDbJobAuthority(run, job);
    if (job.run_attempt !== ordered[0].job.run_attempt) throw new Error("Cross-attempt DB group.");
    return classifyDbJobTasks({
      run,
      job,
      log,
      exactCensus: true,
      workspaceNames: isApiJobName(job.name) ? [API_WORKSPACE] : null,
    });
  });
  const rejected = results.find((result) => !result.eligible);
  if (rejected) return rejected;
  const invalid = {
    eligible: false,
    runId: run.id,
    jobId: results[0].jobId,
    reason: "incomplete-or-overlapping-db-group",
  };
  let suites;
  try {
    suites = joinDbPartitions(
      results.flatMap((result) => result.tasks),
      workspacePartitions,
    );
  } catch {
    return invalid;
  }
  const workspaces = Object.fromEntries(suites.map((suite) => [suite.workspace, suite.actualDurationMs]));
  if (
    results.some((result) => !result.tasks.length) ||
    suites.length !== workspaceNames.length ||
    workspaceNames.some((name) => !Object.hasOwn(workspaces, name))
  ) {
    return invalid;
  }
  const started = Math.min(...ordered.map(({ job }) => parseBaselineInstant(job.started_at)));
  const completed = Math.max(...ordered.map(({ job }) => parseBaselineInstant(job.completed_at)));
  if (completed - started > DAY_MS) throw new Error("Invalid DB group span.");
  const { tasks: _tasks, ...first } = results[0];
  return {
    ...first,
    topology,
    runAttempt: ordered[0].job.run_attempt,
    workflowPath: run.path,
    completedAt: new Date(completed).toISOString(),
    workspaces,
    jobWallMs: completed - started,
    sources: ordered.map(({ job }) => ({
      jobId: job.id,
      name: job.name,
      startedAt: job.started_at,
      completedAt: job.completed_at,
    })),
    reason: topology === SPLIT_TOPOLOGY ? "complete-green-pair-validated" : "complete-green-shards-validated",
  };
}

function validateDbJobIdentity(run, job) {
  if (
    run.event !== "merge_group" ||
    run.path !== ".github/workflows/platform-pr.yml" ||
    !/^[a-f0-9]{40}$/.test(run.head_sha) ||
    !Number.isSafeInteger(run.id) ||
    run.id < 1 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt < 1 ||
    !Number.isSafeInteger(job.id) ||
    job.id < 1 ||
    job.run_id !== run.id ||
    job.head_sha !== run.head_sha ||
    !Number.isSafeInteger(job.run_attempt) ||
    job.run_attempt < 1 ||
    job.run_attempt > run.run_attempt
  )
    throw new Error(`Job identity mismatch: ${job.id}`);
}

function readDbJobExecution(run, job) {
  if (job.status !== "completed" || job.conclusion !== "success") return null;
  const execution = job.steps?.filter((step) => step.name === "Run DB-profile tests");
  if (execution?.length !== 1 || execution[0].status !== "completed" || execution[0].conclusion !== "success")
    throw new Error(`DB execution step authority missing: ${job.id}`);
  return {
    job,
    runCreated: parseBaselineInstant(run.created_at),
    stepStart: parseBaselineInstant(execution[0].started_at),
    stepEnd: parseBaselineInstant(execution[0].completed_at),
    started: parseBaselineInstant(job.started_at),
    completed: parseBaselineInstant(job.completed_at),
  };
}

function validateDbJobClock({ job, runCreated, stepStart, stepEnd, started, completed }) {
  if (completed <= started || completed - started > DAY_MS) throw new Error(`Invalid job wall time: ${job.id}`);
  if (started < runCreated || stepStart < started || stepEnd > completed || stepEnd < stepStart)
    throw new Error(`DB execution timestamps contradict job: ${job.id}`);
}

function validateDbJobAuthority(run, job) {
  validateDbJobIdentity(run, job);
  const execution = readDbJobExecution(run, job);
  if (execution) validateDbJobClock(execution);
}

function hasNoAssignedRunner(job) {
  return (
    (job.runner_id === null && job.runner_group_id === null) ||
    (job.runner_id === 0 && job.runner_group_id === 0 && job.runner_name === "" && job.runner_group_name === "")
  );
}

function latestUniqueJobs(jobs) {
  const ids = new Set();
  for (const job of jobs) {
    if (!Number.isSafeInteger(job.jobId) || job.jobId <= 0 || ids.has(job.jobId))
      throw new Error("Duplicate or invalid job ID.");
    ids.add(job.jobId);
  }
  return [...jobs].sort(
    (a, b) => parseBaselineInstant(b.completedAt) - parseBaselineInstant(a.completedAt) || b.jobId - a.jobId,
  );
}

function medians(jobs, workspaceNames) {
  return {
    workspaces: Object.fromEntries(
      workspaceNames.map((name) => [name, upperMedian(jobs.map((job) => job.workspaces[name]))]),
    ),
    jobWallMs: upperMedian(jobs.map((job) => job.jobWallMs)),
  };
}

export function buildDbDurationDigest({
  baseline,
  collection,
  workspaceNames,
  checkedAt,
  headSha,
  repository,
  recompute = false,
}) {
  validateDbDurationBaseline(baseline);
  const previous = baseline.recomputes.at(-1);
  const topologyChanged = previous && collection.topology && collection.baselineTopology !== collection.topology;
  const ratified = topologyChanged ? undefined : previous;
  const result = {
    schemaVersion: "db-duration-drift/v1",
    checkedAt,
    headSha,
    repository,
    baselineState: ratified ? "ratified" : "baseline-pending",
    baselineSha256: createHash("sha256").update(JSON.stringify(baseline)).digest("hex"),
    ratifiedAt: ratified?.recomputedAt ?? null,
    state: "unknown",
    cohortReady: false,
    required: recompute || !ratified ? RECOMPUTE_SAMPLE_SIZE : DETECTION_SAMPLE_SIZE,
    eligibleCount: 0,
    includedJobIds: [],
    excluded: collection.excluded,
    workspaceNames,
    collection: { status: collection.status, reasons: collection.reasons },
    ...(collection.topology
      ? {
          topology: collection.topology,
          baselineTopology: collection.baselineTopology ?? null,
          topologyChanged: Boolean(topologyChanged),
          observations: collection.jobs,
          baselineSources: collection.baselineSources ?? [],
        }
      : {}),
  };
  if (collection.status !== "complete") {
    if (collection.status === "insufficient-cohort") result.state = "insufficient-cohort";
    return result;
  }
  const now = parseBaselineInstant(checkedAt);
  let jobs = latestUniqueJobs(collection.jobs);
  if (jobs.some((job) => parseBaselineInstant(job.completedAt) > now)) throw new Error("Future job completion.");
  const expired =
    ratified && !recompute ? jobs.filter((job) => parseBaselineInstant(job.completedAt) < now - 14 * DAY_MS) : [];
  if (ratified && !recompute) jobs = jobs.filter((job) => parseBaselineInstant(job.completedAt) >= now - 14 * DAY_MS);
  result.eligibleCount = jobs.length;
  const selected = jobs.slice(0, result.required);
  result.includedJobIds = selected.map((job) => job.jobId);
  result.excluded = [
    ...result.excluded,
    ...expired.map((job) => ({ jobId: job.jobId, reason: "outside-detection-window" })),
    ...jobs.slice(result.required).map((job) => ({ jobId: job.jobId, reason: "older-than-selected-cohort" })),
  ];
  if (!ratified) {
    result.state = "baseline-pending";
    result.cohortReady = jobs.length >= RECOMPUTE_SAMPLE_SIZE;
    return result;
  }
  if (jobs.length < result.required) {
    result.state = "insufficient-sample";
    return result;
  }
  result.state = "ratified";
  const observed = medians(selected, workspaceNames);
  result.verdicts = [...workspaceNames, "jobWall"].map((key) => {
    const baselineMs = key === "jobWall" ? ratified.jobWallMs : ratified.workspaces[key];
    const observedMs = key === "jobWall" ? observed.jobWallMs : observed.workspaces[key];
    return baselineMs === undefined
      ? { key, state: "unbaselined", observedMs }
      : {
          key,
          state: observedMs > driftBound(baselineMs) ? "breach" : "healthy",
          observedMs,
          baselineMs,
          boundMs: driftBound(baselineMs),
        };
  });
  return result;
}

export async function recomputeDbDurationBaseline({
  baselinePath,
  collection,
  workspaceNames,
  checkedAt,
  cause,
  read = readFile,
  write = writeFile,
}) {
  if (collection.status !== "complete") throw new Error("unknown: incomplete collection; record unchanged.");
  const jobs = latestUniqueJobs(collection.jobs).slice(0, RECOMPUTE_SAMPLE_SIZE);
  if (new Set(jobs.map((job) => job.topology ?? LEGACY_TOPOLOGY)).size > 1)
    throw new Error("Mixed observation topologies; record unchanged.");
  if (jobs.length < RECOMPUTE_SAMPLE_SIZE)
    throw new Error("insufficient-cohort: exactly 20 eligible jobs required; record unchanged.");
  const original = await read(baselinePath, "utf8");
  const baseline = validateDbDurationBaseline(JSON.parse(original));
  if (!baseline.recomputes.length && cause !== "initial (#6660 split)")
    throw new Error('First recompute requires --cause "initial (#6660 split)".');
  const entry = {
    recomputedAt: checkedAt,
    sampleJobIds: jobs.map((job) => job.jobId),
    ...medians(jobs, workspaceNames),
    cause: cause ?? null,
  };
  const next = validateDbDurationBaseline({ ...baseline, recomputes: [...baseline.recomputes, entry] }, baseline);
  if ((await read(baselinePath, "utf8")) !== original)
    throw new Error("Baseline changed during recompute; record unchanged.");
  await write(baselinePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return entry;
}

export async function readBoundedBody(response, limit, signal) {
  if (!response.body) throw new Error("Missing response body.");
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error(`Response exceeds ${limit} bytes.`);
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    signal.removeEventListener("abort", onAbort);
    await reader.cancel();
    reader.releaseLock();
  }
}

function apiClient(options) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const deadline = AbortSignal.timeout(8 * 60_000);
  return async (suffix, { log = false, method = "GET", body } = {}) => {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(30_000)]);
    const apiPath =
      suffix === "graphql" || suffix.startsWith("search/") ? suffix : `repos/${options.repository}/${suffix}`;
    const requestOptions = {
      method,
      signal,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${options.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    };
    let response;
    let text;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        response = await fetchImpl(`https://api.github.com/${apiPath}`, requestOptions);
        if (!response.ok) throw new Error(`GitHub ${response.status}: ${suffix}`);
        text = await readBoundedBody(response, log ? MAX_LOG_BYTES : MAX_JSON_BYTES, signal);
        break;
      } catch (error) {
        signal.throwIfAborted();
        const code = error?.cause?.code ?? error?.code;
        const transient = TRANSIENT_READ_TRANSPORT.has(code);
        // Retry only the same idempotent read, inside its original request and collector deadlines.
        if (method === "GET" && attempt === 0 && transient) continue;
        if (transient || (error instanceof TypeError && ["fetch failed", "terminated"].includes(error.message)))
          throw new Error(`GitHub ${method} transport failed${transient ? ` (${code})` : ""}: ${suffix}`);
        throw error;
      }
    }
    if (options.evidenceDir && method === "GET") {
      const name = suffix.replace(/[^a-zA-Z0-9.-]/g, "_");
      await mkdir(options.evidenceDir, { recursive: true });
      await writeFile(path.join(options.evidenceDir, `${name}.${log ? "log" : "json"}`), text);
    }
    return { payload: log ? text : JSON.parse(text), link: response.headers.get("link") };
  };
}

async function* collectionPages(request, suffix, field, firstPage) {
  const ids = new Set();
  let total;
  for (let page = 1; page <= MAX_ITEMS / PAGE_SIZE; page++) {
    const { payload, link } =
      (page === 1 && firstPage) ||
      (await request(`${suffix}${suffix.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`));
    const values = field ? payload[field] : payload;
    if (!Array.isArray(values) || values.length > PAGE_SIZE) throw new Error(`Malformed ${field ?? "issues"} page.`);
    if (field) {
      if (field === "items" && payload.incomplete_results !== false) throw new Error("Incomplete issue search.");
      if (!Number.isSafeInteger(payload.total_count) || payload.total_count < 0)
        throw new Error("Missing pagination total.");
      if (total !== undefined && total !== payload.total_count) throw new Error("Pagination total changed.");
      total = payload.total_count;
      if (total > MAX_ITEMS) throw new Error("Collection cap exhausted.");
    }
    for (const value of values) {
      if (!Number.isSafeInteger(value.id) || value.id <= 0 || ids.has(value.id))
        throw new Error("Duplicate or invalid page identity.");
      ids.add(value.id);
    }
    const hasNext = /;\s*rel="next"/.test(link ?? "");
    if (field && (ids.size > total || (ids.size === total && hasNext))) throw new Error("Contradictory pagination.");
    if (!hasNext) {
      if (field && ids.size !== total) throw new Error("Incomplete pagination.");
      if (!field && values.length === PAGE_SIZE) throw new Error("Issue pagination omitted next link.");
    }
    if (hasNext && !values.length) throw new Error("Empty page with next link.");
    yield values;
    if (!hasNext) return;
  }
  throw new Error("Collection cap exhausted.");
}

async function collectPages(request, suffix, field) {
  const items = [];
  for await (const page of collectionPages(request, suffix, field)) items.push(...page);
  return items;
}

async function* workflowRunPages(request, from, through, drain) {
  if (await drain(through + RERUN_HORIZON_MS)) return;
  const created = encodeURIComponent(`${new Date(from).toISOString()}..${new Date(through).toISOString()}`);
  const suffix = `actions/workflows/platform-pr.yml/runs?event=merge_group&created=${created}`;
  const first = await request(`${suffix}&per_page=${PAGE_SIZE}&page=1`);
  const total = first.payload.total_count;
  if (Number.isSafeInteger(total) && total > MAX_ITEMS) {
    // GitHub exposes only the first 1,000 results of each created-range search.
    // Its run creation timestamps are whole seconds; visit disjoint ranges newest first.
    const oldestSecond = Math.ceil(from / 1000);
    const newestSecond = Math.floor(through / 1000);
    if (oldestSecond >= newestSecond) throw new Error("Workflow runs exceed the API cap within one second.");
    const middle = Math.floor((oldestSecond + newestSecond) / 2) * 1000;
    yield* workflowRunPages(request, middle + 1000, through, drain);
    yield* workflowRunPages(request, from, middle, drain);
    return;
  }
  for await (const page of collectionPages(request, suffix, "workflow_runs", first)) {
    if (
      page.some((run) => {
        const createdAt = parseBaselineInstant(run.created_at);
        return createdAt < from || createdAt > through || createdAt % 1000 !== 0;
      })
    )
      throw new Error("Run creation outside its search window.");
    yield page;
  }
}

function completionBoundsReader(request, { repository, checkedAt }) {
  let available = true;
  return async (runs) => {
    if (!available) return new Map();
    return readDbDurationCompletionBounds({
      runs,
      repository,
      checkedAt,
      requestGraphql: async (query, variables) => {
        try {
          const { payload } = await request("graphql", { method: "POST", body: { query, variables } });
          if (payload?.errors?.length) available = false;
          return payload;
        } catch {
          available = false;
          return null;
        }
      },
    });
  };
}

export async function collectDbDurationJobs(options) {
  const jobs = [];
  const excluded = [];
  const topology = options.topology ?? PARTITIONED_TOPOLOGY;
  const baselineSources = [];
  let baselineTopology = topology === LEGACY_TOPOLOGY ? LEGACY_TOPOLOGY : undefined;
  const finish = (status = "complete", reasons = []) => ({
    status,
    reasons,
    jobs,
    excluded,
    topology,
    baselineTopology,
    baselineSources,
  });
  const inFlight = new Set();
  let reservedReads = 0;
  try {
    if (!jobNames.has(topology)) throw new Error("Unknown DB topology.");
    const request = apiClient(options);
    const readJobLog = async (job) => {
      const { payload: log } = await request(`actions/jobs/${job.id}/logs`, { log: true });
      return { job, log };
    };
    const readJobLogs = async (members) => {
      const replies = await Promise.allSettled(members.map(readJobLog));
      return replies.map((reply) => {
        if (reply.status === "rejected") throw reply.reason;
        return reply.value;
      });
    };
    const readObservation = async (run, members) => {
      const evidence = await readJobLogs(members);
      return members.length > 1
        ? classifyDbJobGroup({
            run,
            members: evidence,
            workspaceNames: options.workspaceNames,
            workspacePartitions: options.workspacePartitions,
          })
        : {
            ...classifyDbJob({ run, ...evidence[0], workspaceNames: options.workspaceNames }),
            topology: LEGACY_TOPOLOGY,
          };
    };
    const readRankedObservation = async (run, members) => {
      if (members.length < 2) return readObservation(run, members);
      // The inventory already validates every job and binds their attempt. Only an independently
      // sufficient exclusion can avoid the API logs; inclusion still requires the complete group.
      const api = members.filter((job) => isApiJobName(job.name));
      validateSplitWorkspaceCensus(options.workspaceNames);
      const others = await readJobLogs(members.filter((job) => !api.includes(job)));
      const results = others.map((evidence) => classifyDbJob({ run, ...evidence, workspaceNames: null }));
      const covered = new Set(results.flatMap((result) => Object.keys(result.workspaces ?? {})));
      if (
        results.every((result) => result.eligible) &&
        options.workspaceNames.some((name) => name !== API_WORKSPACE && !covered.has(name))
      )
        return { eligible: false, runId: run.id, jobId: others[0].job.id, reason: "scoped-summary" };
      return classifyDbJobGroup({
        run,
        members: [...(await readJobLogs(api)), ...others],
        workspaceNames: options.workspaceNames,
        workspacePartitions: options.workspacePartitions,
      });
    };
    // Resolve schema-v1 anchors through their actual owning run/attempt. No new
    // baseline schema, guessed cutover timestamp, or cross-topology wall comparison.
    for (const id of options.baselineJobIds ?? []) {
      const { payload: anchor } = await request(`actions/jobs/${id}`);
      if (anchor.id !== id) throw new Error("Baseline anchor identity mismatch.");
      const { payload: run } = await request(`actions/runs/${anchor.run_id}`);
      const inventory = await collectPages(request, `actions/runs/${run.id}/jobs?filter=all`, "jobs");
      const members = inventory.filter((job) => job.run_attempt === anchor.run_attempt && isDbJob(job));
      const sourceTopology = jobTopology(members);
      if (!members.some((job) => job.id === id) || anchor.name !== jobNames.get(sourceTopology)[0])
        throw new Error("Baseline anchor has no complete owning observation.");
      members.forEach((job) => validateDbJobAuthority(run, job));
      const observation = await readObservation(run, members);
      if (
        !observation.eligible ||
        observation.jobId !== id ||
        parseBaselineInstant(observation.completedAt) > parseBaselineInstant(options.checkedAt)
      )
        throw new Error("Baseline source is not an eligible owning observation.");
      if (baselineTopology && baselineTopology !== sourceTopology) throw new Error("Mixed baseline topologies.");
      baselineTopology = sourceTopology;
      baselineSources.push(observation);
    }
    const required =
      baselineTopology && baselineTopology !== topology
        ? RECOMPUTE_SAMPLE_SIZE
        : (options.required ?? RECOMPUTE_SAMPLE_SIZE);
    if (!Number.isSafeInteger(required) || required < 1) throw new Error("Invalid DB duration sample size.");
    const createdAfter = options.createdAfter ?? observationsStartAt(topology);
    const pending = [];
    const deferred = [];
    const jobIds = new Set();
    const readInventory = (run) => collectPages(request, `actions/runs/${run.id}/jobs?filter=all`, "jobs");
    const acceptInventory = (run, inventory, completionBound = Infinity) => {
      if (run.status && run.status !== "completed") {
        excluded.push({ runId: run.id, reason: "run-incomplete-db-job-inventory" });
        return;
      }
      const candidates = inventory.filter(isDbJob);
      if (!candidates.length && inventory.some((job) => job.name === discoveryParityJobName)) {
        excluded.push({ runId: run.id, reason: "scoped-db-jobs" });
        return;
      }
      if (!candidates.length) throw new Error(`Missing or duplicate DB job: ${run.id}`);
      for (const job of candidates) {
        if (jobIds.has(job.id)) throw new Error(`Job identity mismatch: ${job.id}`);
        jobIds.add(job.id);
        validateDbJobIdentity(run, job);
      }
      for (const attempt of new Set(candidates.map((job) => job.run_attempt))) {
        const members = candidates.filter((job) => job.run_attempt === attempt);
        const placeholder = members.find((job) => isUnexpandedMatrix(job.name));
        if (placeholder) {
          if (
            members.length !== 1 ||
            placeholder.status !== "completed" ||
            !["skipped", "cancelled"].includes(placeholder.conclusion) ||
            !hasNoAssignedRunner(placeholder) ||
            !Array.isArray(placeholder.steps) ||
            placeholder.steps.length !== 0
          )
            throw new Error(`Invalid unexpanded DB matrix: ${run.id}/${attempt}`);
          excluded.push({ runId: run.id, jobId: placeholder.id, reason: `job-${placeholder.conclusion}` });
          continue;
        }
        if (isScopedJobSet(members.map((job) => job.name))) {
          excluded.push({ runId: run.id, runAttempt: attempt, reason: "scoped-db-jobs" });
          continue;
        }
        const observedTopology = jobTopology(members);
        const executions = members.map((job) => readDbJobExecution(run, job)).filter(Boolean);
        // A known, complete attempt with a reversed job clock cannot provide a positive wall time.
        // Do not synthesize a start from step timestamps or let this attempt hide missing authority.
        const reversed = executions.find(({ started, completed }) => completed < started);
        if (reversed) {
          excluded.push({
            runId: run.id,
            runAttempt: attempt,
            jobId: reversed.job.id,
            reason: "reversed-job-wall-time",
          });
          continue;
        }
        executions.forEach(validateDbJobClock);
        if (observedTopology !== topology) {
          excluded.push({ runId: run.id, runAttempt: attempt, reason: "different-topology" });
          continue;
        }
        const job = members.find((member) => member.name === jobNames.get(observedTopology)[0]);
        const red = members.find((member) => member.status !== "completed" || member.conclusion !== "success");
        if (red) {
          excluded.push({ runId: run.id, jobId: red.id, reason: `job-${red.conclusion ?? red.status}` });
          continue;
        }
        const completed = Math.max(...members.map((member) => parseBaselineInstant(member.completed_at)));
        if (completed > parseBaselineInstant(options.checkedAt)) throw new Error("Future job completion.");
        if (completed > completionBound) throw new Error(`DB completion exceeds its bound: ${run.id}/${attempt}`);
        if (options.completedAfter !== undefined && completed < options.completedAfter) {
          excluded.push({ runId: run.id, jobId: job.id, reason: "outside-detection-window" });
          continue;
        }
        pending.push({ run, job, members, completed });
      }
    };
    // Unlisted runs can still rerun for 30 days after creation, plus a day to finish.
    // A listed bound only defers REST. Materialize ties before applying the exact job-ID tiebreak.
    const sortPending = () => pending.sort((a, b) => b.completed - a.completed || b.job.id - a.job.id);
    const startRead = (entry, cost, read) => {
      if (entry.read || reservedReads + cost > MAX_READS_IN_FLIGHT) return entry.read;
      reservedReads += cost;
      const task = read(entry)
        .then(
          (value) => (entry.reply = { status: "fulfilled", value }),
          (reason) => (entry.reply = { status: "rejected", reason }),
        )
        .finally(() => {
          reservedReads -= cost;
          inFlight.delete(task);
        });
      inFlight.add(task);
      entry.read = task;
      return task;
    };
    // Each inventory pages sequentially; each observation needs one slot per log.
    const startInventory = (entry) => startRead(entry, 1, ({ run }) => readInventory(run));
    const startObservation = (entry) =>
      startRead(entry, entry.members.length, ({ run, members }) => readRankedObservation(run, members));
    const drain = async (unscannedCompletionBound) => {
      sortPending();
      deferred.sort((a, b) => b.bound - a.bound);
      while (jobs.length < required) {
        const next = pending[0]?.completed ?? -Infinity;
        const bound = deferred[0]?.bound ?? -Infinity;
        if (Math.max(next, bound) <= unscannedCompletionBound) break;
        const inventoryFirst = bound >= next;
        const entry = inventoryFirst ? deferred[0] : pending[0];
        const head = inventoryFirst ? startInventory(entry) : startObservation(entry);
        if (!head) {
          // Do not fill a newly freed slot with lookahead while the head needs it.
          await Promise.race(inFlight);
          continue;
        }
        const remaining = required - jobs.length;
        const width = Math.min(FRONTIER_LOOKAHEAD, remaining);
        if (!entry.reply && width > 1) {
          for (const [index, candidate] of deferred.slice(0, width).entries()) {
            // If enough higher-ranked work is already queued, leave this inventory for the next turn.
            const lastNeeded = pending[remaining - index - 1]?.completed ?? -Infinity;
            if (candidate.bound >= lastNeeded && candidate.bound > unscannedCompletionBound) startInventory(candidate);
          }
          for (const candidate of pending.slice(0, width)) {
            if (candidate.completed > unscannedCompletionBound) startObservation(candidate);
          }
        }
        // Speculative replies do not change rank, and only a required reply can fail the collection.
        const reply = await head;
        if (reply.status === "rejected") throw reply.reason;
        if (inventoryFirst) {
          const { run } = deferred.shift();
          acceptInventory(run, reply.value, bound);
          sortPending();
        } else {
          pending.shift();
          if (reply.value.eligible) jobs.push(reply.value);
          else excluded.push(reply.value);
        }
      }
      if (jobs.length < required) await Promise.all(inFlight);
      return jobs.length === required;
    };
    const boundsFor = completionBoundsReader(request, options);
    let previousCreated = Infinity;
    let scanned = 0;
    const runIds = new Set();
    let firstBoundsBatch = true;
    const pages = workflowRunPages(
      request,
      parseBaselineInstant(createdAfter),
      parseBaselineInstant(options.checkedAt),
      drain,
    );
    for await (const runs of pages) {
      const batches = [];
      for (let offset = 0; offset < runs.length; offset += DB_DURATION_BOUND_BATCH_SIZE)
        batches.push(runs.slice(offset, offset + DB_DURATION_BOUND_BATCH_SIZE));
      for (let index = 0; index < batches.length; ) {
        // Try one request before overlapping reads. A denied token needs only one refusal.
        const group = batches.slice(index, index + (firstBoundsBatch ? 1 : MAX_COMPLETION_BATCHES_IN_FLIGHT));
        firstBoundsBatch = false;
        index += group.length;
        const boundsByBatch = await Promise.all(group.map(boundsFor));
        for (const [batchIndex, batch] of group.entries()) {
          const bounds = boundsByBatch[batchIndex];
          for (const run of batch) {
            const created = parseBaselineInstant(run.created_at);
            if (created > previousCreated || runIds.has(run.id))
              throw new Error(`Run creation ordering or window mismatch: ${run.id}`);
            previousCreated = created;
            runIds.add(run.id);
            if (await drain(created + RERUN_HORIZON_MS)) return finish();
            if (scanned === MAX_RUNS_SCANNED) throw new Error("Collection cap exhausted.");
            scanned++;
            if (
              run.event !== "merge_group" ||
              run.path !== ".github/workflows/platform-pr.yml" ||
              !/^[a-f0-9]{40}$/.test(run.head_sha) ||
              !Number.isSafeInteger(run.run_attempt) ||
              run.run_attempt < 1
            ) {
              throw new Error(`Run identity mismatch: ${run.id}`);
            }
            if (bounds.has(run.id)) deferred.push({ run, bound: bounds.get(run.id) });
            else acceptInventory(run, await readInventory(run));
          }
        }
      }
    }
    await drain(-Infinity);
    latestUniqueJobs(jobs);
    return finish();
  } catch (error) {
    const timedOut =
      error?.name === "TimeoutError" || /operation was aborted due to timeout/i.test(error?.message ?? "");
    return finish(timedOut && jobs.length > 0 ? "insufficient-cohort" : "unknown", [error.message]);
  } finally {
    await Promise.all(inFlight);
  }
}

export async function reconcileDbDurationIssues(digest, options) {
  if (digest.state !== "ratified" || digest.collection.status !== "complete") return [];
  const env = options.env ?? process.env;
  if (
    env.GITHUB_ACTIONS !== "true" ||
    !["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) ||
    env.GITHUB_WORKFLOW_REF !== `${options.repository}/.github/workflows/${WORKFLOW}@refs/heads/main`
  ) {
    throw new Error("Issue publication is restricted to the registered main-branch drift workflow.");
  }
  const request = apiClient(options);
  const issueQuery = `repo:${options.repository} is:issue in:title "DB duration drift:"`;
  const issues = await collectPages(request, `search/issues?q=${encodeURIComponent(issueQuery)}`, "items");
  const plans = digest.verdicts
    .filter((verdict) => verdict.state !== "unbaselined")
    .map((verdict) => {
      const title = `DB duration drift: ${verdict.key}`;
      const marker = `<!-- db-duration-drift/v1:${verdict.key} -->`;
      const matches = issues.filter(
        (issue) => !issue.pull_request && (issue.title === title || issue.body?.includes(marker)),
      );
      if (
        matches.length > 1 ||
        matches.some((issue) => !issue.body?.includes(marker) || !Number.isSafeInteger(issue.number))
      )
        throw new Error(`Ambiguous canonical drift issue: ${verdict.key}`);
      return { verdict, title, marker, issue: matches[0] };
    });
  const actions = (digest.issueActions = []);
  for (const { verdict, title, marker, issue } of plans) {
    const body = `${marker}\n\n${verdict.key}: median ${verdict.observedMs} ms; drift bound ${verdict.boundMs} ms; ratified ${verdict.baselineMs} ms (${digest.ratifiedAt}).\n\nChecked ${digest.checkedAt}; head ${digest.headSha}.\nSample jobs: ${digest.includedJobIds.join(", ")}.\n`;
    if (verdict.state === "breach") {
      const suffix = issue ? `issues/${issue.number}` : "issues";
      const { payload: saved } = await request(suffix, {
        method: issue ? "PATCH" : "POST",
        body: {
          title,
          body,
          state: "open",
          ...(!issue ? { type: "Bug" } : {}),
          labels: ["kind:tech-debt", "area:infrastructure"],
        },
      });
      if (!issue && (saved?.type?.name !== "Bug" || saved.type.is_enabled !== true)) {
        throw new Error("ISSUE_CREATION_TYPE_MISMATCH: expected enabled native Bug in create response.");
      }
      actions.push({ key: verdict.key, action: issue ? "updated" : "opened" });
    } else if (issue?.state === "open") {
      await request(`issues/${issue.number}/comments`, { method: "POST", body: { body: `Recovered: ${body}` } });
      await request(`issues/${issue.number}`, {
        method: "PATCH",
        body: { state: "closed", state_reason: "completed" },
      });
      actions.push({ key: verdict.key, action: "closed" });
    }
  }
  return actions;
}

export async function runDbDurationDrift(options) {
  let digest;
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(options.repository ?? "") || !options.token)
      throw new Error("Repository and GitHub token are required.");
    if (!/^[a-f0-9]{40}$/.test(options.headSha ?? "")) throw new Error("Collector head SHA is required.");
    parseBaselineInstant(options.checkedAt);
    const baseline = validateDbDurationBaseline(JSON.parse(await readFile(options.baselinePath, "utf8")));
    const workspaceNames = dbWorkspaceCensus(options.workspaces);
    const detecting = baseline.recomputes.length > 0 && !options.recompute;
    const completedAfter = detecting ? parseBaselineInstant(options.checkedAt) - 14 * DAY_MS : undefined;
    const observationsStart = observationsStartAt(options.topology ?? PARTITIONED_TOPOLOGY);
    const createdAfter = detecting
      ? new Date(Math.max(parseBaselineInstant(observationsStart), completedAfter - RERUN_HORIZON_MS)).toISOString()
      : observationsStart;
    const collection = await collectDbDurationJobs({
      ...options,
      workspaceNames,
      workspacePartitions: dbWorkspacePartitions(options.workspaces ?? listWorkspacePackages()),
      createdAfter,
      completedAfter,
      required: detecting ? DETECTION_SAMPLE_SIZE : RECOMPUTE_SAMPLE_SIZE,
      ...(options.topology !== LEGACY_TOPOLOGY
        ? { baselineJobIds: baseline.recomputes.at(-1)?.sampleJobIds ?? [] }
        : {}),
    });
    digest = buildDbDurationDigest({ ...options, baseline, collection, workspaceNames });
    if (options.recompute) {
      if ((options.env ?? process.env).GITHUB_ACTIONS === "true" || options.publishIssues)
        throw new Error("Recompute is local-only and cannot publish issues.");
      digest.recompute = await recomputeDbDurationBaseline({ ...options, collection, workspaceNames });
    }
    digest.issueActions = options.publishIssues ? await reconcileDbDurationIssues(digest, options) : [];
  } catch (error) {
    digest = {
      ...digest,
      schemaVersion: "db-duration-drift/v1",
      headSha: options.headSha,
      checkedAt: options.checkedAt,
      state: error.message.startsWith("insufficient-cohort") ? "insufficient-cohort" : "unknown",
      cohortReady: false,
      error: error.message,
      issueActions: digest?.issueActions ?? [],
    };
  }
  await mkdir(path.dirname(options.outPath), { recursive: true });
  await writeFile(options.outPath, `${JSON.stringify(digest, null, 2)}\n`);
  return digest;
}

export function parseDbDurationArgs(argv) {
  const flag = (name) => argv.includes(name) && readOption(argv, name) !== "false";
  return {
    recompute: flag("--recompute"),
    publishIssues: flag("--publish-issues"),
    cause: readOption(argv, "--cause"),
  };
}

export function dbDurationExitCode(state, { recompute = false } = {}) {
  return state === "unknown" || (recompute && state === "insufficient-cohort") ? 1 : 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseDbDurationArgs(argv);
  const outPath = readOption(argv, "--out") ?? "artifacts/release-health/db-duration-drift.json";
  const result = await runDbDurationDrift({
    repository: readOption(argv, "--repository") ?? process.env.GITHUB_REPOSITORY,
    token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
    checkedAt: new Date().toISOString(),
    headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
    baselinePath: path.join(repoRoot, DB_DURATION_BASELINE_PATH),
    outPath,
    evidenceDir: `${outPath}.evidence`,
    ...args,
  });
  console.log(
    `DB duration drift: ${result.state}; eligible=${result.eligibleCount ?? "unknown"}; cohortReady=${result.cohortReady}; artifact=${outPath}`,
  );
  process.exitCode = dbDurationExitCode(result.state, args);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
