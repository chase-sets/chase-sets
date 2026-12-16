import process from "node:process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

// Only the manual, read-only inventory probe remains. No roadmap issue is published.
export const REFINED_INVENTORY_PROBE_SCHEMA_VERSION = "roadmap-refined-inventory-authority-probe/v1";

const REFINED_INVENTORY_ATTEMPT_KEYS = ["attempt", "pages", "count", "digest"];
const REFINED_INVENTORY_PROBE_KEYS = [
  "schemaVersion",
  "repository",
  "workflow",
  "runId",
  "runAttempt",
  "jobId",
  "headSha",
  "nonce",
  "checkedAt",
  "query",
  "month",
  "windowStart",
  "windowEndExclusive",
  "attempts",
  "acceptedAttempts",
  "mergedPrCount",
  "cap",
  "identitySha256",
];
const REFINED_INVENTORY_QUERY_SENTINEL = "REFINED_INVENTORY_PRS_SENTINEL";
const REFINED_INVENTORY_SEARCH_LIMIT = 1_000;
const REFINED_INVENTORY_MAX_PAGES = 10;
const REFINED_INVENTORY_DIGEST = /^[0-9a-f]{64}$/;
const REFINED_INVENTORY_NONCE = /^[0-9a-f]{32}$/;
const SHA = /^[0-9a-f]{40}$/;
const CANONICAL_REPOSITORY = "chase-sets/chase-sets";
const CANONICAL_WORKFLOW = "backlog-roadmap-status.yml";
const CANONICAL_PROBE_OUTPUT =
  "artifacts/roadmap-refined-inventory-authority/roadmap-refined-inventory-authority-probe.json";

const DAY_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_RETRY_ATTEMPTS = 3;
const RATE_LIMIT_BACKOFF_CAP_MS = 5_000;

export class RoadmapIssueEnumerationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RoadmapIssueEnumerationError";
    this.code = code;
  }
}

function refinedInventoryError(code, message = code) {
  return new RoadmapIssueEnumerationError(code, message);
}

function hasExactKeys(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).join("\0") === keys.join("\0")
  );
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function parseTimezoneInstant(value) {
  if (typeof value !== "string" || !/[Tt].*(?:[Zz]|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function canonicalInstant(value) {
  const parsed = parseTimezoneInstant(value);
  return parsed !== null && new Date(parsed).toISOString() === value ? parsed : null;
}

export function deriveMonthlyRefinedInventoryWindow(nowMs = Date.now(), repository = CANONICAL_REPOSITORY) {
  if (!Number.isFinite(nowMs)) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_TIME_INVALID");
  if (repository !== CANONICAL_REPOSITORY) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_REPOSITORY_INVALID");
  const now = new Date(nowMs);
  const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const windowStartMs = monthStartMs - 28 * DAY_MS;
  const month = new Date(monthStartMs).toISOString().slice(0, 7);
  const windowStart = new Date(windowStartMs).toISOString();
  const windowEndExclusive = new Date(monthStartMs).toISOString();
  const lastIncludedDay = new Date(monthStartMs - DAY_MS).toISOString().slice(0, 10);
  const query = `repo:${repository} is:pr is:merged base:main merged:${windowStart.slice(0, 10)}..${lastIncludedDay}`;
  return { month, windowStart, windowEndExclusive, query };
}

function validateRefinedInventorySearchPage(page, expectedTotal) {
  if (
    !hasExactKeys(page, ["issueCount", "pageInfo", "nodes"]) ||
    !isNonNegativeSafeInteger(page.issueCount) ||
    !hasExactKeys(page.pageInfo, ["hasNextPage", "endCursor"]) ||
    typeof page.pageInfo.hasNextPage !== "boolean" ||
    !(page.pageInfo.endCursor === null || (typeof page.pageInfo.endCursor === "string" && page.pageInfo.endCursor)) ||
    !Array.isArray(page.nodes) ||
    page.nodes.length > 100
  ) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PAGE_INVALID");
  }
  if (page.issueCount >= REFINED_INVENTORY_SEARCH_LIMIT) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_SEARCH_LIMIT");
  }
  if (expectedTotal !== null && page.issueCount !== expectedTotal) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_TOTAL_CHANGED");
  }
}

export async function collectMonthlyRefinedInventory({ loadPage, window }) {
  if (typeof loadPage !== "function" || !window) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_COLLECTOR_INVALID");
  }
  const startMs = canonicalInstant(window.windowStart);
  const endMs = canonicalInstant(window.windowEndExclusive);
  if (startMs === null || endMs === null || endMs - startMs !== 28 * DAY_MS) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_WINDOW_INVALID");
  }
  const rows = [];
  const identities = new Set();
  const cursors = new Set();
  let expectedTotal = null;
  let after = null;
  let pages = 0;
  while (true) {
    if (pages >= REFINED_INVENTORY_MAX_PAGES) {
      throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PAGINATION_BOUNDED");
    }
    const page = await loadPage(after, window.query);
    validateRefinedInventorySearchPage(page, expectedTotal);
    expectedTotal ??= page.issueCount;
    pages += 1;
    const before = rows.length;
    for (const node of page.nodes) {
      if (!hasExactKeys(node, ["number", "mergedAt", "baseRefName"])) {
        throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_IDENTITY_INVALID");
      }
      const mergedAtMs = parseTimezoneInstant(node.mergedAt);
      if (
        !isPositiveSafeInteger(node.number) ||
        identities.has(node.number) ||
        mergedAtMs === null ||
        mergedAtMs < startMs ||
        mergedAtMs >= endMs ||
        node.baseRefName !== "main"
      ) {
        throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_IDENTITY_INVALID");
      }
      identities.add(node.number);
      rows.push({ number: node.number, mergedAt: new Date(mergedAtMs).toISOString(), baseRefName: "main" });
    }
    if (rows.length > expectedTotal) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_COUNT_MISMATCH");
    if (!page.pageInfo.hasNextPage) break;
    const cursor = page.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor) || rows.length === before || rows.length >= expectedTotal) {
      throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_CURSOR_INVALID");
    }
    cursors.add(cursor);
    after = cursor;
  }
  if (rows.length !== expectedTotal) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_COUNT_MISMATCH");
  rows.sort((left, right) => left.number - right.number);
  const canonicalText = rows.map((row) => `${row.number}|${row.mergedAt}|${row.baseRefName}`).join("\n");
  const digest = createHash("sha256").update(Buffer.from(canonicalText, "utf8")).digest("hex");
  return { pages, count: rows.length, digest, rows, canonicalText };
}

export async function stabilizeMonthlyRefinedInventory(collectAttempt) {
  const attempts = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const collection = await collectAttempt(attempt);
    attempts.push({ attempt, ...collection });
    if (attempt >= 2 && attempts[attempt - 2].digest === collection.digest) {
      return {
        collection,
        attempts,
        acceptedAttempts: [attempt - 1, attempt],
      };
    }
  }
  throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_UNSTABLE");
}

export function validateRefinedInventoryProbePayload(payload) {
  if (
    !hasExactKeys(payload, REFINED_INVENTORY_PROBE_KEYS) ||
    payload.schemaVersion !== REFINED_INVENTORY_PROBE_SCHEMA_VERSION ||
    payload.repository !== CANONICAL_REPOSITORY ||
    payload.workflow !== CANONICAL_WORKFLOW ||
    !isPositiveSafeInteger(payload.runId) ||
    !isPositiveSafeInteger(payload.runAttempt) ||
    !isPositiveSafeInteger(payload.jobId) ||
    !SHA.test(payload.headSha) ||
    !REFINED_INVENTORY_NONCE.test(payload.nonce) ||
    canonicalInstant(payload.checkedAt) === null ||
    !Array.isArray(payload.attempts) ||
    ![2, 3].includes(payload.attempts.length) ||
    !Array.isArray(payload.acceptedAttempts) ||
    payload.acceptedAttempts.length !== 2 ||
    !isNonNegativeSafeInteger(payload.mergedPrCount) ||
    payload.mergedPrCount >= REFINED_INVENTORY_SEARCH_LIMIT ||
    payload.cap !== 2 * payload.mergedPrCount ||
    !REFINED_INVENTORY_DIGEST.test(payload.identitySha256)
  ) {
    return false;
  }
  let window;
  try {
    window = deriveMonthlyRefinedInventoryWindow(Date.parse(`${payload.month}-15T00:00:00.000Z`), payload.repository);
  } catch {
    return false;
  }
  if (
    payload.month !== window.month ||
    payload.windowStart !== window.windowStart ||
    payload.windowEndExclusive !== window.windowEndExclusive ||
    payload.query !== window.query
  ) {
    return false;
  }
  for (let index = 0; index < payload.attempts.length; index += 1) {
    const attempt = payload.attempts[index];
    if (
      !hasExactKeys(attempt, REFINED_INVENTORY_ATTEMPT_KEYS) ||
      attempt.attempt !== index + 1 ||
      !Number.isSafeInteger(attempt.pages) ||
      attempt.pages < 1 ||
      attempt.pages > REFINED_INVENTORY_MAX_PAGES ||
      !isNonNegativeSafeInteger(attempt.count) ||
      attempt.count >= REFINED_INVENTORY_SEARCH_LIMIT ||
      !REFINED_INVENTORY_DIGEST.test(attempt.digest)
    ) {
      return false;
    }
  }
  const [left, right] = payload.acceptedAttempts;
  if (
    !Number.isSafeInteger(left) ||
    right !== left + 1 ||
    right !== payload.attempts.length ||
    left < 1 ||
    payload.attempts[left - 1].digest !== payload.attempts[right - 1].digest
  ) {
    return false;
  }
  const accepted = payload.attempts[right - 1];
  return (
    accepted.count === payload.mergedPrCount &&
    accepted.digest === payload.identitySha256 &&
    payload.attempts.every((attempt) => attempt.count === payload.mergedPrCount)
  );
}

export function canonicalRefinedInventoryProbeBytes(payload) {
  if (!validateRefinedInventoryProbePayload(payload)) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PROBE_INVALID");
  }
  return Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
}

function writeCanonicalFileAtomic(outPath, bytes) {
  const absolute = resolve(outPath);
  const directory = dirname(absolute);
  const relativeOutput = outPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (relativeOutput !== CANONICAL_PROBE_OUTPUT || absolute !== resolve(CANONICAL_PROBE_OUTPUT)) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_OUTPUT_PATH_INVALID");
  }
  let ancestor = directory;
  while (ancestor !== resolve(ancestor, "..")) {
    if (existsSync(ancestor)) {
      const stats = lstatSync(ancestor);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_OUTPUT_PATH_INVALID");
      }
    }
    if (ancestor === resolve()) break;
    ancestor = resolve(ancestor, "..");
  }
  if (existsSync(absolute) || (existsSync(directory) && readdirSync(directory).length !== 0)) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_OUTPUT_NOT_FRESH");
  }
  mkdirSync(directory, { recursive: true });
  const temporary = `${absolute}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, bytes, { flag: "wx" });
    renameSync(temporary, absolute);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function readCanonicalRefinedInventoryProbe(inputPath) {
  const absolute = resolve(inputPath);
  if (!existsSync(absolute) || !lstatSync(absolute).isFile() || lstatSync(absolute).isSymbolicLink()) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PROBE_FILE_INVALID");
  }
  const bytes = readFileSync(absolute);
  if (bytes.length < 2 || bytes.length > 512 * 1024 || bytes[0] === 0xef || bytes[1] === 0xbb || bytes[2] === 0xbf) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PROBE_FILE_INVALID");
  }
  let payload;
  try {
    payload = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PROBE_FILE_INVALID");
  }
  const canonical = canonicalRefinedInventoryProbeBytes(payload);
  if (!bytes.equals(canonical)) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PROBE_FILE_NONCANONICAL");
  return payload;
}

async function collectCurrentAttemptJobs({ repository, runId, runAttempt, token, request }) {
  const jobs = [];
  const identities = new Set();
  let expectedTotal = null;
  for (let page = 1; page <= REFINED_INVENTORY_MAX_PAGES; page += 1) {
    const response = await gh(
      `/repos/${repository}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100&page=${page}`,
      token,
      {},
      request,
    );
    const payload = await response.json();
    if (!isNonNegativeSafeInteger(payload?.total_count) || !Array.isArray(payload?.jobs)) {
      throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_PAGE_INVALID");
    }
    if (payload.total_count >= REFINED_INVENTORY_SEARCH_LIMIT) {
      throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_LIMIT");
    }
    expectedTotal ??= payload.total_count;
    if (expectedTotal !== payload.total_count) {
      throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_TOTAL_CHANGED");
    }
    for (const job of payload.jobs) {
      if (!isPositiveSafeInteger(job?.id) || typeof job.name !== "string" || typeof job.status !== "string") {
        throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_INVALID");
      }
      if (identities.has(job.id)) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_DUPLICATE");
      identities.add(job.id);
      jobs.push(job);
    }
    if (jobs.length > expectedTotal) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_COUNT_MISMATCH");
    if (jobs.length === expectedTotal) return jobs;
    if (payload.jobs.length !== 100 || jobs.length >= 999) {
      throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_COUNT_MISMATCH");
    }
  }
  throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_JOB_PAGINATION_BOUNDED");
}

export async function resolveRefinedInventoryProbeJob({ env = process.env, request = globalThis.fetch } = {}) {
  const token = env.GITHUB_TOKEN;
  if (!token) throw refinedInventoryError("ROADMAP_GITHUB_TOKEN_REQUIRED");
  const repository = env.GITHUB_REPOSITORY;
  const runId = Number(env.GITHUB_RUN_ID);
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (repository !== CANONICAL_REPOSITORY || !isPositiveSafeInteger(runId) || !isPositiveSafeInteger(runAttempt)) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_RUN_IDENTITY_INVALID");
  }
  const jobs = await collectCurrentAttemptJobs({ repository, runId, runAttempt, token, request });
  const matches = jobs.filter((job) => job.name === "probe-authority" && job.status === "in_progress");
  if (matches.length !== 1) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PROBE_JOB_AMBIGUOUS");
  if (!env.GITHUB_OUTPUT) throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_OUTPUT_ENV_REQUIRED");
  appendFileSync(env.GITHUB_OUTPUT, `job_id=${matches[0].id}\n`, "utf8");
  return matches[0].id;
}

export async function produceRefinedInventoryProbe({
  env = process.env,
  request = globalThis.fetch,
  nowMs = Date.now(),
  outPath,
} = {}) {
  const token = env.GITHUB_TOKEN;
  if (!token) throw refinedInventoryError("ROADMAP_GITHUB_TOKEN_REQUIRED");
  const repository = env.GITHUB_REPOSITORY;
  const workflow = env.ROADMAP_WORKFLOW;
  const runId = Number(env.GITHUB_RUN_ID);
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  const jobId = Number(env.ROADMAP_PROBE_JOB_ID);
  const headSha = env.GITHUB_SHA;
  const nonce = env.ROADMAP_AUTHORITY_NONCE;
  if (
    repository !== CANONICAL_REPOSITORY ||
    workflow !== CANONICAL_WORKFLOW ||
    !isPositiveSafeInteger(runId) ||
    !isPositiveSafeInteger(runAttempt) ||
    !isPositiveSafeInteger(jobId) ||
    !SHA.test(headSha ?? "") ||
    !REFINED_INVENTORY_NONCE.test(nonce ?? "") ||
    !outPath
  ) {
    throw refinedInventoryError("ROADMAP_REFINED_INVENTORY_PROBE_ENV_INVALID");
  }
  const acquisition = await collectLiveMonthlyRefinedInventory({ repository, token, request, nowMs });
  const payload = {
    schemaVersion: REFINED_INVENTORY_PROBE_SCHEMA_VERSION,
    repository,
    workflow,
    runId,
    runAttempt,
    jobId,
    headSha,
    nonce,
    checkedAt: new Date(nowMs).toISOString(),
    query: acquisition.window.query,
    month: acquisition.window.month,
    windowStart: acquisition.window.windowStart,
    windowEndExclusive: acquisition.window.windowEndExclusive,
    attempts: acquisition.attempts.map(({ attempt, pages, count, digest }) => ({ attempt, pages, count, digest })),
    acceptedAttempts: acquisition.acceptedAttempts,
    mergedPrCount: acquisition.collection.count,
    cap: 2 * acquisition.collection.count,
    identitySha256: acquisition.collection.digest,
  };
  writeCanonicalFileAtomic(outPath, canonicalRefinedInventoryProbeBytes(payload));
  return payload;
}

function rateLimitBackoffMs(response, attempt) {
  const retryAfterHeader = response.headers.get("retry-after");
  const retryAfter = Number(retryAfterHeader);
  if (retryAfterHeader !== null && Number.isFinite(retryAfter) && retryAfter >= 0) {
    return Math.min(RATE_LIMIT_BACKOFF_CAP_MS, retryAfter * 1_000);
  }
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) {
    return Math.min(RATE_LIMIT_BACKOFF_CAP_MS, Math.max(0, reset * 1_000 - Date.now()));
  }
  return Math.min(RATE_LIMIT_BACKOFF_CAP_MS, 250 * 2 ** (attempt - 1));
}

async function isRateLimited(response) {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0") return true;
  const payload = await response
    .clone()
    .json()
    .catch(() => null);
  return (
    typeof payload?.message === "string" &&
    /secondary rate limit|primary rate limit|API rate limit exceeded/i.test(payload.message)
  );
}

async function waitForRateLimit(response, attempt) {
  const delay = rateLimitBackoffMs(response, attempt);
  await new Promise((resolve) => setTimeout(resolve, delay));
}

async function gh(pathname, token, init = {}, request = globalThis.fetch, { retryRateLimit = false } = {}) {
  const url = `https://api.github.com${pathname}`;
  for (let attempt = 1; ; attempt += 1) {
    const response = await request(url, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(init.headers ?? {}),
      },
    });
    if (response.ok) return response;
    if (retryRateLimit && (await isRateLimited(response)) && attempt < RATE_LIMIT_RETRY_ATTEMPTS) {
      await waitForRateLimit(response, attempt);
      continue;
    }
    throw new Error(`GitHub request failed: ${response.status} ${pathname} ${await response.text()}`);
  }
}

const REFINED_INVENTORY_PRS_QUERY = `
# ${REFINED_INVENTORY_QUERY_SENTINEL}
query($query:String!, $after:String) {
  search(query:$query, type:ISSUE, first:100, after:$after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest { number mergedAt baseRefName }
    }
  }
}`;

async function graphql(variables, token, request) {
  const response = await gh(
    "/graphql",
    token,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: REFINED_INVENTORY_PRS_QUERY, variables }),
    },
    request,
    { retryRateLimit: true },
  );
  const payload = await response.json();
  if (payload.errors) throw new Error(`GraphQL failed: ${JSON.stringify(payload.errors)}`);
  return payload.data;
}

export async function collectLiveMonthlyRefinedInventory({ repository, token, request, nowMs = Date.now() }) {
  const window = deriveMonthlyRefinedInventoryWindow(nowMs, repository);
  const stabilized = await stabilizeMonthlyRefinedInventory(async () =>
    collectMonthlyRefinedInventory({
      window,
      loadPage: async (after, query) => {
        const data = await graphql({ query, after }, token, request);
        return data.search;
      },
    }),
  );
  return { window, ...stabilized };
}

function optionValue(argv, name) {
  const equals = argv.find((value) => value.startsWith(`${name}=`));
  if (equals) return equals.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function runCli(argv = process.argv.slice(2)) {
  try {
    if (argv[0] === "--resolve-probe-job") {
      await resolveRefinedInventoryProbeJob();
      return 0;
    }
    if (argv[0] === "--probe-authority") {
      await produceRefinedInventoryProbe({ outPath: optionValue(argv, "--out") });
      return 0;
    }
    if (argv[0] === "--validate-probe-authority") {
      readCanonicalRefinedInventoryProbe(optionValue(argv, "--input"));
      return 0;
    }
    console.error("Expected --resolve-probe-job, --probe-authority or --validate-probe-authority.");
    return 2;
  } catch (error) {
    console.error(`${error.code ?? error.name}: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && process.argv[1].endsWith("roadmap-status.mjs")) {
  process.exitCode = await runCli();
}
