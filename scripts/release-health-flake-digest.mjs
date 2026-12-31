#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { readEnv, readOption } from "./lib/cli-options.mjs";
import {
  classifyPlaywrightFlakeReport,
  PLAYWRIGHT_FLAKE_LANES,
  PLAYWRIGHT_FLAKE_OUTCOMES,
  PLAYWRIGHT_FLAKE_SCHEMA_VERSION,
  playwrightFlakeArtifactName,
  playwrightFlakeTestFinding,
} from "./lib/playwright-flake-report.mjs";
import { findVitestJob, plainText, readVitestFailures } from "./lib/vitest-job-log.mjs";
import { parseCircuitMarker } from "./release-health-merge-group-failure-signatures.mjs";
import { unzipJsonEntries } from "./release-health-delivery-health.mjs";

export const RELEASE_HEALTH_FLAKE_DIGEST_VERSION = "release-health-flake-digest/v1";
export const CI_FLAKE_DIGEST_MARKER_VERSION = "ci-flake-digest-breach/v1";
export const CI_FLAKE_DIGEST_DISPOSITION_VERSION = "ci-flake-digest-legacy-disposition/v1";
export const DEFAULT_WINDOW_DAYS = 7;
export const DEFAULT_RETRY_THRESHOLD = 3;
export const DEFAULT_FLAKY_FAILURE_THRESHOLD = 1;

const API_BASE_URL = "https://api.github.com";
const WORKFLOW_FILE = "platform-ci-flake-digest.yml";
const CANONICAL_ISSUE_NUMBER = 7442;
const CANONICAL_ISSUE_NODE_ID = "I_kwDORKgVcc8AAAABOB_AcQ";
const CANONICAL_ISSUE_TITLE = "CI flake digest aggregate signal";
const LEGACY_CANONICAL_TITLE = "CI flake digest breach: 2026-08-17 to 2026-08-24";
const LEGACY_CANONICAL_BODY_SHA256 = "e989dc35c239232f5238c93f386ba725932d54d014cea52d9420b04a8b6135ab";
const ACTIONS_RESULT_CAP = 1_000;
// GitHub stops counting workflow runs here, so this total is a lower bound rather than an exact count.
const ACTIONS_COUNT_SATURATION = 2_500;
const PAGE_SIZE = 100;
const MAX_SHARD_DEPTH = 32;
// Spec telemetry is advisory. These bounds keep it inside the digest job's time and API quota.
const MAX_PLAYWRIGHT_PAGES_PER_LANE = 5;
const MAX_PLAYWRIGHT_DOWNLOADS_PER_WINDOW = 200;
const MAX_PLAYWRIGHT_EXAMPLE_RUNS = 3;
const PLAYWRIGHT_REQUEST_CONCURRENCY = 8;
const PLAYWRIGHT_REQUEST_TIMEOUT_MS = 30_000;
const PLATFORM_PR_WORKFLOW = "Platform PR";
// All Vitest evidence shares one request budget and one deadline, well inside the digest job's ten minutes.
const MAX_VITEST_REQUESTS = 100;
const VITEST_DEADLINE_MS = 120_000;
const VITEST_REQUEST_CONCURRENCY = 4;
const MAX_VITEST_LOG_BYTES = 64 * 1024 * 1024;
const MAX_VITEST_ROWS = 20;
const MAX_VITEST_ROWS_PER_JOB = 3;
const LEGACY_ISSUES = Object.freeze([
  { number: 5815, nodeId: "I_kwDORKgVcc8AAAABJeck5g" },
  { number: 6215, nodeId: "I_kwDORKgVcc8AAAABKXIaoA" },
  { number: 6504, nodeId: "I_kwDORKgVcc8AAAABLSRIeQ" },
  { number: 6715, nodeId: "I_kwDORKgVcc8AAAABMLGzwQ" },
  { number: CANONICAL_ISSUE_NUMBER, nodeId: CANONICAL_ISSUE_NODE_ID },
]);

export function parseReleaseHealthFlakeDigestArgs(argv, env = process.env) {
  return {
    repository: readOption(argv, "--repository") ?? readEnv("GITHUB_REPOSITORY", env),
    token: readOption(argv, "--token") ?? readEnv("GH_TOKEN", env) ?? readEnv("GITHUB_TOKEN", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    windowDays: positiveInteger(readOption(argv, "--window-days"), DEFAULT_WINDOW_DAYS),
    retryThreshold: positiveInteger(readOption(argv, "--retry-threshold"), DEFAULT_RETRY_THRESHOLD),
    flakyFailureThreshold: positiveInteger(
      readOption(argv, "--flaky-failure-threshold"),
      DEFAULT_FLAKY_FAILURE_THRESHOLD,
    ),
    outPath: readOption(argv, "--out") ?? readEnv("RELEASE_HEALTH_FLAKE_DIGEST_OUT", env),
    markdownOutPath: readOption(argv, "--markdown-out") ?? readEnv("RELEASE_HEALTH_FLAKE_DIGEST_MARKDOWN_OUT", env),
    issueBodyOutPath:
      readOption(argv, "--issue-body-out") ?? readEnv("RELEASE_HEALTH_FLAKE_DIGEST_ISSUE_BODY_OUT", env),
    githubOutputPath: readOption(argv, "--github-output") ?? readEnv("GITHUB_OUTPUT", env),
    validatePayloads: parseBoolean(readOption(argv, "--validate-payloads") ?? "false"),
    publishIssues: parseBoolean(readOption(argv, "--publish-issues") ?? "false"),
    artifactId: readOption(argv, "--artifact-id") ?? readEnv("FLAKE_DIGEST_ARTIFACT_ID", env),
    artifactDigest: readOption(argv, "--artifact-digest") ?? readEnv("FLAKE_DIGEST_ARTIFACT_DIGEST", env),
    artifactProducerOutcome:
      readOption(argv, "--artifact-producer-outcome") ?? readEnv("FLAKE_DIGEST_ARTIFACT_PRODUCER_OUTCOME", env),
    producerWorkflow: readOption(argv, "--producer-workflow") ?? readEnv("FLAKE_DIGEST_PRODUCER_WORKFLOW", env),
    producerJob: readOption(argv, "--producer-job") ?? readEnv("FLAKE_DIGEST_PRODUCER_JOB", env),
    producerStep: readOption(argv, "--producer-step") ?? readEnv("FLAKE_DIGEST_PRODUCER_STEP", env),
    runId: readOption(argv, "--run-id") ?? readEnv("GITHUB_RUN_ID", env),
    runAttempt: positiveInteger(readOption(argv, "--run-attempt") ?? readEnv("GITHUB_RUN_ATTEMPT", env), 0),
    headSha: readOption(argv, "--head-sha") ?? readEnv("GITHUB_SHA", env),
    fetchImpl: globalThis.fetch,
  };
}

export async function collectReleaseHealthFlakeDigest(options) {
  validateCollectorOptions(options);
  const windows = buildDigestWindows(options.checkedAt, options.windowDays);
  const sources = await Promise.all([
    collectSource("actions-current", () => fetchWorkflowRunsForWindow(options, windows.current)),
    collectSource("actions-previous", () => fetchWorkflowRunsForWindow(options, windows.previous)),
    collectSource("delivery-signatures", () => fetchDeliverySignatureFlakes(options, windows.current)),
  ]);
  const [currentSource, previousSource, signatureSource] = sources;
  // After the authoritative sources, so advisory telemetry never spends the quota they need.
  const playwright = await collectPlaywrightSpecTelemetry(options, windows);
  const vitestReruns = await collectVitestReruns(options, currentSource);
  const reasons = sources.flatMap((source) =>
    source.status === "complete" ? [] : source.reasons.map((reason) => `${source.source}:${reason}`),
  );
  return buildFlakeDigest({
    checkedAt: options.checkedAt,
    repository: options.repository,
    windows,
    thresholds: { retryCount: options.retryThreshold, flakyFailureCount: options.flakyFailureThreshold },
    currentRuns: currentSource.values,
    previousRuns: previousSource.values,
    signatureFlakes: signatureSource.values,
    currentPlaywrightReports: playwright.current,
    previousPlaywrightReports: playwright.previous,
    playwrightSpecTelemetry: playwright.telemetry,
    vitestReruns,
    collection: {
      status: reasons.length === 0 ? "complete" : "unknown",
      reasons,
      sources: Object.fromEntries(sources.map((source) => [source.source, source.authority])),
    },
  });
}

export function buildDigestWindows(checkedAt, windowDays = DEFAULT_WINDOW_DAYS) {
  const end = new Date(checkedAt);
  if (Number.isNaN(end.getTime())) throw new Error("checkedAt must be an ISO date.");
  const windowMs = Math.max(1, Math.floor(windowDays)) * 24 * 60 * 60 * 1000;
  const currentStart = new Date(end.getTime() - windowMs);
  const previousStart = new Date(currentStart.getTime() - windowMs);
  return {
    current: { start: currentStart.toISOString(), end: end.toISOString() },
    previous: { start: previousStart.toISOString(), end: currentStart.toISOString() },
  };
}

export function buildFlakeDigest(input) {
  const current = summarizeWorkflowRuns(input.currentRuns);
  const previous = summarizeWorkflowRuns(input.previousRuns);
  const jobs = [...new Set([...current.jobs.keys(), ...previous.jobs.keys()])]
    .map((name) => {
      const currentJob = current.jobs.get(name) ?? emptyJob(name);
      const previousJob = previous.jobs.get(name) ?? emptyJob(name);
      const breached =
        currentJob.retryCount >= input.thresholds.retryCount ||
        currentJob.flakyFailureCount >= input.thresholds.flakyFailureCount;
      return {
        name,
        retryCount: currentJob.retryCount,
        flakyFailureCount: currentJob.flakyFailureCount,
        previousRetryCount: previousJob.retryCount,
        previousFlakyFailureCount: previousJob.flakyFailureCount,
        retryTrend: currentJob.retryCount - previousJob.retryCount,
        flakyFailureTrend: currentJob.flakyFailureCount - previousJob.flakyFailureCount,
        breached,
      };
    })
    .filter((job) => job.retryCount > 0 || job.previousRetryCount > 0)
    .sort(
      (a, b) =>
        Number(b.breached) - Number(a.breached) ||
        b.retryCount + b.flakyFailureCount - (a.retryCount + a.flakyFailureCount) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, 10);
  const collection = input.collection ?? { status: "complete", reasons: [], sources: {} };
  const currentPlaywright = summarizePlaywrightReports(input.currentPlaywrightReports);
  const previousPlaywright = summarizePlaywrightReports(input.previousPlaywrightReports);
  const breaches = jobs.filter((job) => job.breached);
  const classification = collection.status === "complete" ? (breaches.length > 0 ? "breaching" : "clear") : "unknown";
  const digest = {
    schemaVersion: RELEASE_HEALTH_FLAKE_DIGEST_VERSION,
    checkedAt: input.checkedAt,
    repository: input.repository,
    window: input.windows,
    thresholds: input.thresholds,
    collection,
    classification,
    retryCount: current.retryCount,
    flakyFailureCount: current.flakyFailureCount,
    previousRetryCount: previous.retryCount,
    previousFlakyFailureCount: previous.flakyFailureCount,
    breachCount: breaches.length,
    topFlakyJobs: jobs,
    signatureFlakeCount: (input.signatureFlakes ?? []).length,
    deliverySignatureFlakes: input.signatureFlakes ?? [],
    topFlakySpecs: mergePlaywrightSpecWindows(currentPlaywright, previousPlaywright),
    playwrightSpecTelemetry: input.playwrightSpecTelemetry ?? null,
    vitestReruns: input.vitestReruns ?? null,
    issueTitle: CANONICAL_ISSUE_TITLE,
  };
  const markdown = renderFlakeDigestMarkdown(digest);
  const withMarkdown = { ...digest, markdown };
  return { ...withMarkdown, issueBody: renderFlakeDigestIssueBody(withMarkdown) };
}

export function summarizeWorkflowRuns(runs) {
  const jobs = new Map();
  let retryCount = 0;
  let flakyFailureCount = 0;
  for (const run of runs ?? []) {
    const attempts = positiveInteger(run?.run_attempt, 0);
    const retries = Math.max(0, attempts - 1);
    if (retries === 0) continue;
    const name = typeof run?.name === "string" && run.name.trim() ? run.name.trim() : "unknown";
    const previous = jobs.get(name) ?? emptyJob(name);
    previous.retryCount += retries;
    retryCount += retries;
    if (run?.conclusion === "success") {
      previous.flakyFailureCount += retries;
      flakyFailureCount += retries;
    }
    jobs.set(name, previous);
  }
  return { jobs, retryCount, flakyFailureCount };
}

export function summarizePlaywrightReports(reports) {
  const specs = new Map();
  for (const report of reports ?? []) {
    if (report?.schemaVersion !== PLAYWRIGHT_FLAKE_SCHEMA_VERSION || !Array.isArray(report.tests)) continue;
    for (const test of report?.tests ?? []) {
      if (!test || typeof test.file !== "string" || !Array.isArray(test.titlePath) || !Array.isArray(test.results))
        continue;
      if (test.titlePath.some((part) => typeof part !== "string")) continue;
      const name = playwrightSpecName(test);
      const entry = specs.get(name) ?? { name, passedOnRetryCount: 0, failedJobCount: 0, runIds: [] };
      const { passedOnRetry, failed } = playwrightFlakeTestFinding(test);
      if (passedOnRetry) entry.passedOnRetryCount += 1;
      if (failed) entry.failedJobCount += 1;
      if ((passedOnRetry || failed) && positiveIntegerValue(report.runId)) entry.runIds.push(report.runId);
      specs.set(name, entry);
    }
  }
  return [...specs.values()];
}

// Playwright reports the runner's absolute path, and most title paths repeat the file relative to its config.
function playwrightSpecName({ file, titlePath }) {
  const path = file.replace(/^.*\/work\/([^/]+)\/\1\//u, "");
  return [path, ...titlePath.filter((part) => part !== path && !path.endsWith(`/${part}`))].filter(Boolean).join(" ");
}

// Run ids grow over time, so the highest are the newest.
function newestRunIds(runIds) {
  return [...new Set(runIds)].sort((left, right) => right - left).slice(0, MAX_PLAYWRIGHT_EXAMPLE_RUNS);
}

function mergePlaywrightSpecWindows(current, previous) {
  const merged = new Map();
  for (const [windowName, specs] of [
    ["current", current],
    ["previous", previous],
  ]) {
    for (const spec of specs) {
      const entry = merged.get(spec.name) ?? {
        name: spec.name,
        passedOnRetryCount: 0,
        failedJobCount: 0,
        previousPassedOnRetryCount: 0,
        previousFailedJobCount: 0,
        exampleRunIds: [],
      };
      // The current window comes first, so the links match the counts beside them whenever it has a run.
      if (entry.exampleRunIds.length === 0) entry.exampleRunIds = newestRunIds(spec.runIds);
      if (windowName === "current") {
        entry.passedOnRetryCount += spec.passedOnRetryCount;
        entry.failedJobCount += spec.failedJobCount;
      } else {
        entry.previousPassedOnRetryCount += spec.passedOnRetryCount;
        entry.previousFailedJobCount += spec.failedJobCount;
      }
      merged.set(spec.name, entry);
    }
  }
  return [...merged.values()]
    .filter((spec) => spec.passedOnRetryCount || spec.failedJobCount || spec.previousPassedOnRetryCount)
    .sort(
      (a, b) =>
        b.passedOnRetryCount + b.failedJobCount - (a.passedOnRetryCount + a.failedJobCount) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, 20);
}

export function renderFlakeDigestMarkdown(digest) {
  const lines = [
    "## CI flake digest",
    "",
    `Window: ${digest.window.current.start} to ${digest.window.current.end}.`,
    `Collection: ${digest.collection?.status ?? "complete"}.`,
  ];
  if (digest.collection?.status === "unknown") {
    lines.push(
      `Bounded reasons: ${(digest.collection.reasons ?? []).join(", ") || "completeness-not-proven"}.`,
      "No breach lifecycle decision is authorized from this artifact.",
      "",
    );
  }
  lines.push(
    `Retries: ${digest.retryCount} (${formatSignedDelta(digest.retryCount - digest.previousRetryCount)} vs previous window). Flaky successful retries: ${digest.flakyFailureCount} (${formatSignedDelta(digest.flakyFailureCount - digest.previousFlakyFailureCount)}).`,
    `Thresholds: job retries >= ${digest.thresholds.retryCount}; job flaky successful retries >= ${digest.thresholds.flakyFailureCount}.`,
    `Delivery signature retry-pass evidence: ${digest.signatureFlakeCount ?? 0}.`,
    "",
  );
  if (digest.topFlakySpecs?.length > 0) {
    lines.push(
      "### Playwright specs",
      "",
      "| Spec | Passed on retry | Failed jobs | Newest runs |",
      "| --- | ---: | ---: | --- |",
    );
    for (const spec of digest.topFlakySpecs) {
      const runs = spec.exampleRunIds.map(
        (id) => `[${id}](https://github.com/${digest.repository}/actions/runs/${id})`,
      );
      lines.push(
        `| ${codeCell(spec.name)} | ${spec.passedOnRetryCount} | ${spec.failedJobCount} | ${runs.join(", ") || "unknown"} |`,
      );
    }
    lines.push("");
  }
  if (digest.playwrightSpecTelemetry) {
    const { status, current, retained, silentLanes, reasons } = digest.playwrightSpecTelemetry;
    lines.push(
      `Playwright spec telemetry (${status}): ${current.readReports} reports with findings read, ${current.skippedReports} skipped, ${current.invalidReports} invalid. Retained reports: ${retained.findings} with findings, ${retained.clean} clean, ${retained.empty} empty, ${retained.unreadable} unreadable.`,
    );
    if (silentLanes.length > 0) lines.push(`Lanes with no retained report: ${silentLanes.join(", ")}.`);
    if (reasons.length > 0) lines.push(`Spec telemetry gaps: ${reasons.join(", ")}.`);
    lines.push("");
  }
  if (digest.vitestReruns) lines.push(...renderVitestReruns(digest.vitestReruns));
  if (digest.topFlakyJobs.length === 0) {
    lines.push("Clean: no retried workflow runs in the current or previous window.");
    return lines.join("\n");
  }
  lines.push("| Job | Retries | Trend | Flaky successful retries | Trend | Breach |");
  lines.push("| --- | ---: | ---: | ---: | ---: | --- |");
  for (const job of digest.topFlakyJobs) {
    lines.push(
      `| ${codeCell(job.name)} | ${job.retryCount} | ${formatSignedDelta(job.retryTrend)} | ${job.flakyFailureCount} | ${formatSignedDelta(job.flakyFailureTrend)} | ${job.breached ? "yes" : "no"} |`,
    );
  }
  if (digest.collection?.status === "unknown") {
    lines.push("", "Unknown: the partial observations above do not authorize issue mutation.");
  } else if (digest.breachCount > 0) {
    lines.push("", "### Actionable work item", "", `Update canonical signal: #${CANONICAL_ISSUE_NUMBER}`);
  } else {
    lines.push("", "Clean: no job crossed the configured flake threshold.");
  }
  return lines.join("\n");
}

function renderVitestReruns({ status, reasons, candidates, rerunCount, failedJobsRead }) {
  const lines = [];
  if (candidates.length > 0) {
    lines.push(
      "### Vitest tests that failed, then passed when the run was rerun",
      "",
      "| Test | Times | Failures in that job |",
      "| --- | ---: | ---: |",
    );
    // One broken job must not crowd out the others, so each gets a few rows and a count of the rest.
    const byJob = Map.groupBy(candidates, ({ failures }) => failures[0].failedJobId);
    const shown = candidates
      .filter((candidate) =>
        byJob.get(candidate.failures[0].failedJobId).slice(0, MAX_VITEST_ROWS_PER_JOB).includes(candidate),
      )
      .slice(0, MAX_VITEST_ROWS);
    const shownByJob = Map.groupBy(shown, ({ failures }) => failures[0].failedJobId);
    for (const candidate of shown) {
      const { workspace, name, failures } = candidate;
      const [{ failedJobId, failuresInJob }] = failures;
      const shownFromJob = shownByJob.get(failedJobId);
      const hidden = byJob.get(failedJobId).length - shownFromJob.length;
      const more = hidden > 0 && candidate === shownFromJob.at(-1) ? ` and ${hidden} more from the same job` : "";
      lines.push(`| ${codeCell(`${workspace} ${name}`)}${more} | ${failures.length} | ${failuresInJob} |`);
    }
    lines.push("");
  }
  lines.push(
    `Vitest rerun evidence (${status}): ${candidates.length} candidates from ${failedJobsRead} failed jobs, across ${rerunCount} Platform PR runs with a rerun. A later pass marks a test to investigate; it does not show that the test is fine.`,
  );
  if (reasons.length > 0) {
    const more = reasons.length > 10 ? ` and ${reasons.length - 10} more` : "";
    lines.push(`Vitest evidence gaps: ${reasons.slice(0, 10).map(inlineCode).join(", ")}${more}.`);
  }
  return [...lines, ""];
}

export function renderFlakeDigestIssueBody(digest) {
  return [
    "## CI flake digest aggregate",
    "",
    `State: **${digest.classification}**.`,
    "",
    digest.markdown,
    "",
    "## Follow-up policy",
    "",
    "- Identify whether the top breached job should be fixed immediately or quarantined out of the blocking lane.",
    "- Link the fixing PR or the quarantine decision back to this issue.",
    "- This signal closes only after a later complete digest is clear; unknown evidence never changes issue state.",
    "",
    "Generated by `.github/workflows/platform-ci-flake-digest.yml` from GitHub Actions retry telemetry.",
    "",
    "Part of #4024 and epic #4016.",
  ].join("\n");
}

export function summarizeDeliverySignatureFlakes(issues, window) {
  return (issues ?? [])
    .map((issue) => ({ issue, record: parseCircuitMarker(issue?.body) }))
    .filter(({ record }) => {
      const recovered = Date.parse(record?.recoveredAt);
      return (
        record?.state === "recovered" &&
        /retry-pass/i.test(record?.recoveryReason ?? "") &&
        Number.isFinite(recovered) &&
        recovered >= Date.parse(window.start) &&
        recovered <= Date.parse(window.end)
      );
    })
    .map(({ issue, record }) => ({
      issueNumber: issue.number,
      signature: record.signature,
      lane: record.lane,
      job: record.job,
      recoveredAt: record.recoveredAt,
      recoveryReason: record.recoveryReason,
    }));
}

export async function writeReleaseHealthFlakeDigest(options) {
  const digest = await collectReleaseHealthFlakeDigest(options);
  if (options.outPath) await writeJson(options.outPath, digest);
  if (options.markdownOutPath) await writeText(options.markdownOutPath, `${digest.markdown}\n`);
  if (options.issueBodyOutPath) await writeText(options.issueBodyOutPath, `${digest.issueBody}\n`);
  if (options.githubOutputPath) {
    await writeText(
      options.githubOutputPath,
      [
        `breach_count=${digest.breachCount}`,
        `classification=${digest.classification}`,
        `collection_status=${digest.collection.status}`,
        "",
      ].join("\n"),
      { append: true },
    );
  }
  return digest;
}

async function fetchWorkflowRunsForWindow(options, window) {
  const root = await collectActionsShard(options, window, 0);
  if (root.status !== "complete") {
    const collected = uniqueByIdentity(root.values, "actions-run");
    return {
      ...root,
      values: collected.values,
      authority: {
        window,
        ...root.authority,
        uniqueCollectedCount: collected.values.length,
        sourceRunIds: collected.values.map((run) => String(run.id)).sort(numericStringCompare),
      },
    };
  }
  const unique = uniqueByIdentity(root.values, "actions-run");
  if (unique.error) return unknownSource(unique.error, root.authority, unique.values);
  const malformed = unique.values.find((run) => !validActionRun(run, window));
  if (malformed) {
    return unknownSource(`actions-run-malformed-or-outside-window:${malformed.id}`, root.authority, unique.values);
  }
  if (unique.values.length !== root.authority.reportedTotal) {
    return unknownSource(
      `union-count-mismatch:${unique.values.length}/${root.authority.reportedTotal}`,
      { ...root.authority, uniqueCollectedCount: unique.values.length },
      unique.values,
    );
  }
  return {
    status: "complete",
    reasons: [],
    values: unique.values,
    authority: {
      ...root.authority,
      uniqueCollectedCount: unique.values.length,
      sourceRunIds: unique.values.map((run) => String(run.id)).sort(numericStringCompare),
      status: "complete",
    },
  };
}

// Reads the reports each browser job publishes, by exact artifact name. Clean and empty reports are only
// counted, from one request each. Nothing here can change the digest's completeness or classification.
async function collectPlaywrightSpecTelemetry(options, windows) {
  const reasons = [];
  const retained = Object.fromEntries(PLAYWRIGHT_FLAKE_OUTCOMES.map((outcome) => [outcome, 0]));
  const silentLanes = [];
  const found = { current: [], previous: [] };
  const counts = {
    current: { readReports: 0, skippedReports: 0, invalidReports: 0 },
    previous: { readReports: 0, skippedReports: 0, invalidReports: 0 },
  };
  const reports = { current: [], previous: [] };

  await forEachConcurrently(PLAYWRIGHT_FLAKE_LANES, PLAYWRIGHT_REQUEST_CONCURRENCY, async (lane) => {
    let laneReports = 0;
    let complete = true;
    for (const outcome of PLAYWRIGHT_FLAKE_OUTCOMES) {
      const listing = await listPlaywrightArtifacts(options, lane, outcome, windows.previous.start);
      retained[outcome] += listing.totalCount;
      laneReports += listing.totalCount;
      if (listing.reason) {
        complete = false;
        reasons.push(`${lane}-${outcome}:${listing.reason}`);
      }
      if (outcome === "unreadable" && listing.totalCount > 0) reasons.push(`${lane}-unreadable-reports`);
      if (outcome !== "findings") continue;
      for (const artifact of listing.artifacts) {
        const createdAt = Date.parse(artifact.created_at);
        if (createdAt > Date.parse(windows.current.end)) continue;
        found[createdAt >= Date.parse(windows.current.start) ? "current" : "previous"].push(artifact);
      }
    }
    // Lanes after e2e-0 run only for changes that need that many E2E jobs, so their silence shows nothing.
    if (complete && laneReports === 0 && !/^e2e-[1-9]/.test(lane)) silentLanes.push(lane);
  });

  for (const name of ["current", "previous"]) {
    const newestFirst = found[name].sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
    const selected = newestFirst.slice(0, MAX_PLAYWRIGHT_DOWNLOADS_PER_WINDOW);
    counts[name].skippedReports = newestFirst.length - selected.length;
    if (counts[name].skippedReports > 0) reasons.push(`${name}-download-cap`);
    await forEachConcurrently(selected, PLAYWRIGHT_REQUEST_CONCURRENCY, async (artifact) => {
      const report = await downloadPlaywrightReport(options, artifact);
      if (!report) {
        counts[name].invalidReports += 1;
        return;
      }
      counts[name].readReports += 1;
      reports[name].push({ ...report, runId: artifact.workflow_run?.id });
    });
    if (counts[name].invalidReports > 0) reasons.push(`${name}-reports-unreadable`);
  }

  return {
    ...reports,
    telemetry: {
      status: reasons.length === 0 ? "complete" : "partial",
      reasons: reasons.sort(),
      ...counts,
      retained,
      silentLanes: silentLanes.sort(),
    },
  };
}

async function listPlaywrightArtifacts(options, lane, outcome, oldest) {
  const name = playwrightFlakeArtifactName(lane, outcome);
  const artifacts = [];
  let totalCount = 0;
  for (let page = 1; page <= MAX_PLAYWRIGHT_PAGES_PER_LANE; page += 1) {
    const url = new URL(`${API_BASE_URL}/repos/${options.repository}/actions/artifacts`);
    url.searchParams.set("name", name);
    url.searchParams.set("per_page", outcome === "findings" ? String(PAGE_SIZE) : "1");
    url.searchParams.set("page", String(page));
    const result = await fetchJsonResponse(options, url, "playwright-artifacts", {
      signal: AbortSignal.timeout(PLAYWRIGHT_REQUEST_TIMEOUT_MS),
    });
    if (result.status !== "complete") return { artifacts, totalCount, reason: result.reasons[0] };
    const { total_count: total, artifacts: values } = result.payload ?? {};
    if (!nonNegativeInteger(total) || !Array.isArray(values)) {
      return { artifacts, totalCount, reason: "payload-malformed" };
    }
    totalCount = total;
    if (outcome !== "findings") return { artifacts, totalCount, reason: null };
    if (values.some((artifact) => artifact?.name !== name || !validIso(artifact.created_at))) {
      return { artifacts, totalCount, reason: "payload-malformed" };
    }
    // GitHub lists newest first, so the first artifact older than both windows ends the search.
    const inWindow = values.filter((artifact) => Date.parse(artifact.created_at) >= Date.parse(oldest));
    artifacts.push(...inWindow);
    if (inWindow.length < values.length || values.length < PAGE_SIZE) return { artifacts, totalCount, reason: null };
  }
  return { artifacts, totalCount, reason: "page-cap" };
}

async function downloadPlaywrightReport(options, artifact) {
  if (
    artifact.expired ||
    !Number.isSafeInteger(artifact.id) ||
    !positiveIntegerValue(artifact.size_in_bytes) ||
    artifact.size_in_bytes > 10 * 1024 * 1024
  ) {
    return null;
  }
  try {
    const response = await options.fetchImpl(
      new URL(`${API_BASE_URL}/repos/${options.repository}/actions/artifacts/${artifact.id}/zip`),
      { headers: githubHeaders(options.token), signal: AbortSignal.timeout(PLAYWRIGHT_REQUEST_TIMEOUT_MS) },
    );
    if (!response?.ok) return null;
    const entries = unzipJsonEntries(Buffer.from(await response.arrayBuffer()), {
      include: (name) => name === "report.json",
      maxEntryBytes: 8 * 1024 * 1024,
    });
    if (entries.size !== 1) return null;
    const report = JSON.parse([...entries.values()][0].toString("utf8"));
    return classifyPlaywrightFlakeReport(report) === "findings" ? report : null;
  } catch {
    return null;
  }
}

// Finds tests that failed and then passed in a rerun. Only attempts of one run are compared, because they build the
// same merge commit. When a job later succeeds, every test it ran passed, so only the failed job's log is read, and
// only runs with a rerun cost any request. Like the Playwright telemetry, this cannot change the digest's
// completeness or classification.
async function collectVitestReruns(options, currentSource) {
  const reasons = currentSource.status === "complete" ? [] : ["workflow-runs-incomplete"];
  const signal = AbortSignal.timeout(VITEST_DEADLINE_MS);
  const candidates = new Map();
  let requestCount = 0;
  let failedJobsRead = 0;
  const request = async (path, read) => {
    if (requestCount >= MAX_VITEST_REQUESTS) throw new Error("request-cap");
    requestCount += 1;
    const url = new URL(`${API_BASE_URL}/repos/${options.repository}${path}`);
    const response = await options.fetchImpl(url, { headers: githubHeaders(options.token), signal });
    if (!response?.ok) throw new Error(`github-${response?.status ?? "unavailable"}`);
    return read(response);
  };

  const runs = currentSource.values.filter((run) => run?.name === PLATFORM_PR_WORKFLOW);
  const reruns = runs
    .filter(({ run_attempt: attempts }) => attempts > 1)
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));

  const readRun = async (run) => {
    const jobs = await listRunJobs(request, run.id);
    // A rerun repeats the jobs it did not run again, under new ids but with their original times.
    const seen = new Set();
    for (const job of jobs) {
      const definition = findVitestJob(job.name);
      const execution = `${job.name} ${job.started_at}`;
      if (!definition || job.conclusion !== "failure" || seen.has(execution)) continue;
      seen.add(execution);
      if (job.steps?.find(({ name }) => name === definition.step)?.conclusion !== "failure") continue;
      const passed = jobs.find(
        (other) =>
          other.name === job.name &&
          other.conclusion === "success" &&
          Date.parse(other.started_at) >= Date.parse(job.completed_at),
      );
      if (!passed) continue;
      try {
        const log = await request(`/actions/jobs/${job.id}/logs`, readBoundedLog);
        const { failures, gaps } = readVitestFailures(log, definition);
        failedJobsRead += 1;
        reasons.push(...gaps.map((gap) => `job-${job.id}:${gap}`));
        for (const { workspace, name } of failures) {
          const key = `${workspace} ${name}`;
          const entry = candidates.get(key) ?? { workspace, name, failures: [] };
          entry.failures.push({
            headSha: job.head_sha,
            runId: run.id,
            job: job.name,
            failedJobId: job.id,
            passedJobId: passed.id,
            failuresInJob: failures.length,
          });
          candidates.set(key, entry);
        }
      } catch (error) {
        reasons.push(`job-${job.id}:${boundedReason(error)}`);
      }
    }
  };
  await forEachConcurrently(reruns, VITEST_REQUEST_CONCURRENCY, async (run) => {
    try {
      await readRun(run);
    } catch (error) {
      reasons.push(`run-${run.id}:${boundedReason(error)}`);
    }
  });
  // One broken job can fail many tests at once, so a test is judged by the job where it failed with the fewest others.
  for (const { failures } of candidates.values()) {
    failures.sort((a, b) => a.failuresInJob - b.failuresInJob || a.failedJobId - b.failedJobId);
  }

  return {
    status: reasons.length === 0 ? "complete" : "partial",
    reasons: reasons.sort(),
    runCount: runs.length,
    rerunCount: reruns.length,
    failedJobsRead,
    requestCount,
    candidates: [...candidates.values()].sort(
      (a, b) =>
        b.failures.length - a.failures.length ||
        a.failures[0].failuresInJob - b.failures[0].failuresInJob ||
        a.workspace.localeCompare(b.workspace) ||
        a.name.localeCompare(b.name),
    ),
  };
}

// Counts the bytes as they arrive, because the length header can be missing or wrong. Leaving the loop early cancels
// the download.
async function readBoundedLog(response) {
  const decoder = new TextDecoder();
  let bytes = 0;
  let log = "";
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > MAX_VITEST_LOG_BYTES) throw new Error("log-too-large");
    log += decoder.decode(chunk, { stream: true });
  }
  return log + decoder.decode();
}

async function listRunJobs(request, runId) {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const payload = await request(
      `/actions/runs/${runId}/jobs?filter=all&per_page=${PAGE_SIZE}&page=${page}`,
      (response) => response.json(),
    );
    if (!nonNegativeInteger(payload?.total_count) || !Array.isArray(payload.jobs)) throw new Error("jobs-malformed");
    jobs.push(...payload.jobs);
    if (jobs.length >= payload.total_count) return jobs;
    if (payload.jobs.length === 0) throw new Error("jobs-incomplete");
  }
}

async function forEachConcurrently(values, concurrency, visit) {
  const queue = [...values];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length > 0) await visit(queue.shift());
    }),
  );
}

async function collectActionsShard(options, window, depth) {
  const firstUrl = actionsRunsUrl(options.repository, window, 1);
  const first = await fetchJsonResponse(options, firstUrl, "workflow-runs");
  if (first.status !== "complete") return first;
  const payload = first.payload;
  if (!Number.isInteger(payload?.total_count) || payload.total_count < 0 || !Array.isArray(payload.workflow_runs)) {
    return unknownSource("payload-missing-completeness", shardAuthority(window, null, 1));
  }
  const reportedTotal = payload.total_count;
  if (reportedTotal > ACTIONS_RESULT_CAP) {
    const rootSample = uniqueByIdentity(payload.workflow_runs, "actions-run");
    if (rootSample.error) return unknownSource(rootSample.error, shardAuthority(window, reportedTotal, 1));
    const startMs = Date.parse(window.start);
    const endMs = Date.parse(window.end);
    if (depth >= MAX_SHARD_DEPTH || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs <= 1) {
      return unknownSource("provider-cap-unsplittable", shardAuthority(window, reportedTotal, 1));
    }
    const midpoint = new Date(startMs + Math.floor((endMs - startMs) / 2)).toISOString();
    const children = await Promise.all([
      collectActionsShard(options, { start: window.start, end: midpoint }, depth + 1),
      collectActionsShard(options, { start: midpoint, end: window.end }, depth + 1),
    ]);
    const failed = children.find((child) => child.status !== "complete");
    const authority = {
      window,
      reportedTotal,
      pageCount: 1 + children.reduce((sum, child) => sum + (child.authority?.pageCount ?? 0), 0),
      capHit: true,
      shards: children.flatMap((child) => child.authority?.shards ?? [child.authority]).filter(Boolean),
    };
    const childValues = children.flatMap((child) => child.values ?? []);
    if (failed) return unknownSource(failed.reasons[0] ?? "shard-incomplete", authority, childValues);
    const merged = uniqueByIdentity(childValues, "actions-run");
    if (merged.error) return unknownSource(merged.error, authority, merged.values);
    // The shards are read after this sample, and some runs are always in progress. One that moved on meanwhile counts
    // in its later state. One that is gone, or came back in an earlier state, means the shards missed something.
    const mergedById = new Map(merged.values.map((run) => [String(run.id), run]));
    const lostSample = rootSample.values.find((run) => {
      const later = mergedById.get(String(run.id));
      return !later || later.run_attempt < run.run_attempt || Date.parse(later.updated_at) < Date.parse(run.updated_at);
    });
    if (lostSample) {
      return unknownSource(`moving-snapshot-sample:${lostSample.id}`, authority, merged.values);
    }
    const saturated = reportedTotal === ACTIONS_COUNT_SATURATION;
    if (saturated ? merged.values.length < reportedTotal : merged.values.length !== reportedTotal) {
      return unknownSource(`moving-snapshot:${merged.values.length}/${reportedTotal}`, authority, merged.values);
    }
    // Every leaf shard reconciled with its own exact total, so their union is the exact total here.
    return {
      status: "complete",
      reasons: [],
      values: merged.values,
      authority: saturated ? { ...authority, reportedTotal: merged.values.length, countSaturated: true } : authority,
    };
  }
  return collectActionsLeaf(options, window, first, reportedTotal);
}

async function collectActionsLeaf(options, window, first, reportedTotal) {
  const values = [];
  let result = first;
  let page = 1;
  while (true) {
    const payload = result.payload;
    if (
      !Number.isInteger(payload?.total_count) ||
      payload.total_count !== reportedTotal ||
      !Array.isArray(payload.workflow_runs)
    ) {
      return unknownSource("moving-or-malformed-page", shardAuthority(window, reportedTotal, page), values);
    }
    values.push(...payload.workflow_runs);
    const unique = uniqueByIdentity(values, "actions-run");
    if (unique.error) return unknownSource(unique.error, shardAuthority(window, reportedTotal, page), unique.values);
    const malformed = unique.values.find((run) => !validActionRun(run, window));
    if (malformed) {
      return unknownSource(
        `actions-run-malformed-or-outside-shard:${malformed.id}`,
        shardAuthority(window, reportedTotal, page),
        unique.values,
      );
    }
    const repositoryIds = [
      ...new Set(unique.values.map((run) => run?.repository?.id).filter((id) => Number.isInteger(id) && id > 0)),
    ];
    if (repositoryIds.length > 1) {
      return unknownSource(
        "actions-run-repository-conflict",
        shardAuthority(window, reportedTotal, page),
        unique.values,
      );
    }
    const canonicalPath = repositoryIds.length === 1 ? `/repositories/${repositoryIds[0]}/actions/runs` : null;
    const next = safeNextLink(result.response, actionsRunsUrl(options.repository, window, page), page, canonicalPath);
    if (next.error) return unknownSource(next.error, shardAuthority(window, reportedTotal, page), unique.values);
    if (unique.values.length >= reportedTotal) {
      if (next.url)
        return unknownSource("unexpected-next-link", shardAuthority(window, reportedTotal, page), unique.values);
      if (unique.values.length !== reportedTotal) {
        return unknownSource(
          `count-mismatch:${unique.values.length}/${reportedTotal}`,
          shardAuthority(window, reportedTotal, page),
          unique.values,
        );
      }
      const leaf = { ...shardAuthority(window, reportedTotal, page), uniqueCollectedCount: unique.values.length };
      return {
        status: "complete",
        reasons: [],
        values: unique.values,
        authority: { ...leaf, status: "complete", shards: [leaf] },
      };
    }
    if (!next.url) {
      return unknownSource(
        `missing-next-link:${unique.values.length}/${reportedTotal}`,
        shardAuthority(window, reportedTotal, page),
        unique.values,
      );
    }
    page += 1;
    if (page > Math.ceil(ACTIONS_RESULT_CAP / PAGE_SIZE)) {
      return unknownSource("provider-cap-hit", shardAuthority(window, reportedTotal, page - 1), unique.values);
    }
    result = await fetchJsonResponse(options, next.url, "workflow-runs");
    if (result.status !== "complete") {
      return unknownSource(result.reasons[0], shardAuthority(window, reportedTotal, page - 1), unique.values);
    }
  }
}

async function fetchDeliverySignatureFlakes(options, window) {
  const query = `repo:${options.repository} is:issue \"delivery-failure-signature/v1\" in:body`;
  let url = searchIssuesUrl(query, 1);
  let page = 1;
  let reportedTotal = null;
  const issues = [];
  while (true) {
    const result = await fetchJsonResponse(options, url, "delivery-signatures");
    if (result.status !== "complete") {
      return {
        ...result,
        authority: { ...searchAuthority(null, page - 1, issues.length), ...result.authority },
      };
    }
    const payload = result.payload;
    if (
      !Number.isInteger(payload?.total_count) ||
      payload.total_count < 0 ||
      payload.incomplete_results !== false ||
      !Array.isArray(payload.items)
    ) {
      return unknownSource(
        payload?.incomplete_results === true ? "incomplete-search-results" : "payload-missing-completeness",
        searchAuthority(reportedTotal, page, issues.length),
        summarizeDeliverySignatureFlakes(issues, window),
      );
    }
    reportedTotal ??= payload.total_count;
    if (payload.total_count !== reportedTotal) {
      return unknownSource("moving-search-snapshot", searchAuthority(reportedTotal, page, issues.length));
    }
    if (reportedTotal > ACTIONS_RESULT_CAP) {
      return unknownSource("search-provider-cap-hit", searchAuthority(reportedTotal, page, issues.length));
    }
    issues.push(...payload.items.filter((issue) => !issue.pull_request));
    const unique = uniqueByIdentity(issues, "issue");
    if (unique.error) return unknownSource(unique.error, searchAuthority(reportedTotal, page, unique.values.length));
    const next = safeNextLink(result.response, searchIssuesUrl(query, page), page);
    if (next.error) return unknownSource(next.error, searchAuthority(reportedTotal, page, unique.values.length));
    if (unique.values.length >= reportedTotal) {
      if (next.url)
        return unknownSource("unexpected-next-link", searchAuthority(reportedTotal, page, unique.values.length));
      if (unique.values.length !== reportedTotal) {
        return unknownSource(
          `count-mismatch:${unique.values.length}/${reportedTotal}`,
          searchAuthority(reportedTotal, page, unique.values.length),
        );
      }
      return {
        status: "complete",
        reasons: [],
        values: summarizeDeliverySignatureFlakes(unique.values, window),
        authority: { ...searchAuthority(reportedTotal, page, unique.values.length), status: "complete" },
      };
    }
    if (!next.url) {
      return unknownSource(
        `missing-next-link:${unique.values.length}/${reportedTotal}`,
        searchAuthority(reportedTotal, page, unique.values.length),
      );
    }
    page += 1;
    url = next.url;
  }
}

function actionsRunsUrl(repository, window, page) {
  const url = new URL(`${API_BASE_URL}/repos/${repository}/actions/runs`);
  url.searchParams.set("per_page", String(PAGE_SIZE));
  url.searchParams.set("page", String(page));
  url.searchParams.set("created", `${window.start}..${window.end}`);
  return url;
}

function searchIssuesUrl(query, page) {
  const url = new URL(`${API_BASE_URL}/search/issues`);
  url.searchParams.set("q", query);
  url.searchParams.set("per_page", String(PAGE_SIZE));
  url.searchParams.set("page", String(page));
  return url;
}

async function fetchJsonResponse(options, url, source, init = {}) {
  try {
    const response = await options.fetchImpl(url, { ...init, headers: githubHeaders(options.token) });
    if (!response?.ok) {
      const rateLimited =
        response?.status === 429 ||
        (response?.status === 403 && Number(response?.headers?.get?.("x-ratelimit-remaining")) === 0);
      return unknownSource(rateLimited ? "rate-limit-exhausted" : `github-${response?.status ?? "unavailable"}`, {
        source,
      });
    }
    return {
      status: "complete",
      reasons: [],
      values: [],
      payload: await response.json(),
      response,
      authority: { source },
    };
  } catch (error) {
    return unknownSource(`github-unavailable:${boundedReason(error)}`, { source });
  }
}

function safeNextLink(response, expectedUrl, page, canonicalPath = null) {
  const parts = String(response?.headers?.get?.("link") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const nextParts = parts.filter((part) => /;\s*rel="next"(?:\s*;|$)/.test(part));
  if (nextParts.length === 0) return { url: null, error: null };
  if (nextParts.length !== 1) return { url: null, error: "ambiguous-next-link" };
  const match = nextParts[0].match(/^<([^>]+)>/);
  if (!match) return { url: null, error: "unsafe-next-link" };
  let next;
  try {
    next = new URL(match[1]);
  } catch {
    return { url: null, error: "unsafe-next-link" };
  }
  const expected = new URL(expectedUrl);
  const allowedPaths = new Set([expected.pathname, ...(canonicalPath ? [canonicalPath] : [])]);
  if (
    next.origin !== API_BASE_URL ||
    !allowedPaths.has(next.pathname) ||
    Number(next.searchParams.get("page")) !== page + 1
  ) {
    return { url: null, error: "unsafe-next-link" };
  }
  const withoutPage = (value) => {
    const copy = new URL(value);
    copy.pathname = expected.pathname;
    copy.searchParams.delete("page");
    copy.searchParams.sort();
    return copy.toString();
  };
  if (withoutPage(next) !== withoutPage(expected)) return { url: null, error: "unsafe-next-link" };
  return { url: next, error: null };
}

function uniqueByIdentity(values, source) {
  const byId = new Map();
  for (const value of values ?? []) {
    const identity = value?.id;
    if ((typeof identity !== "number" && typeof identity !== "string") || String(identity).trim() === "") {
      return { values: [...byId.values()], error: `${source}-identity-missing` };
    }
    const key = String(identity);
    const existing = byId.get(key);
    if (existing && JSON.stringify(existing) !== JSON.stringify(value)) {
      return { values: [...byId.values()], error: `${source}-identity-conflict:${key}` };
    }
    byId.set(key, value);
  }
  return { values: [...byId.values()], error: null };
}

function shardAuthority(window, reportedTotal, pageCount) {
  return { window, reportedTotal, pageCount, uniqueCollectedCount: 0, capHit: false };
}

function searchAuthority(reportedTotal, pageCount, uniqueCollectedCount) {
  return { query: "delivery-failure-signature/v1", reportedTotal, pageCount, uniqueCollectedCount };
}

function unknownSource(reason, authority = {}, values = []) {
  return {
    status: "unknown",
    reasons: [reason],
    values: values ?? [],
    authority: { ...authority, status: "unknown", reasons: [reason] },
  };
}

async function collectSource(source, collect) {
  try {
    const result = await collect();
    if (!result || !["complete", "unknown"].includes(result.status) || !Array.isArray(result.values)) {
      return { source, ...unknownSource("collector-source-omitted") };
    }
    return { source, ...result };
  } catch (error) {
    return { source, ...unknownSource(`collector-unavailable:${boundedReason(error)}`) };
  }
}

export async function publishReleaseHealthFlakeDigest(options) {
  validateCollectorOptions(options);
  const frozen = await readAndValidateFrozenArtifact(options);
  if (frozen.status === "unknown") return { ...frozen, mutations: [] };
  const { digest, payloadSha256, artifact } = frozen;
  if (digest.collection.status !== "complete" || digest.classification === "unknown") {
    return {
      status: "unknown",
      reasons: digest.collection.reasons.length > 0 ? digest.collection.reasons : ["collection-not-complete"],
      artifact,
      payloadSha256,
      mutations: [],
    };
  }

  const authority = await readLegacyIssueAuthority(options);
  if (authority.status === "unknown") {
    return { ...authority, artifact, payloadSha256, mutations: [] };
  }
  const publication = publicationRecord(options, digest, payloadSha256, artifact);
  const mutations = [];
  const canonical = authority.byNumber.get(CANONICAL_ISSUE_NUMBER);
  const adoption =
    authority.dispositions.get(CANONICAL_ISSUE_NUMBER) ??
    dispositionRecord(publication, CANONICAL_ISSUE_NUMBER, "adopted-canonical");
  const canonicalBody = [
    digest.issueBody,
    renderCanonicalMarker(options.repository),
    renderDispositionBlock(adoption),
  ].join("\n\n");
  const canonicalDesired = {
    title: CANONICAL_ISSUE_TITLE,
    body: canonicalBody,
    ...(digest.classification === "breaching" ? { state: "open" } : { state: "closed", state_reason: "completed" }),
  };
  const canonicalMutation = await patchIssueIdempotently(options, canonical, canonicalDesired);
  mutations.push({ issueNumber: CANONICAL_ISSUE_NUMBER, action: canonicalMutation });

  const legacyAction = digest.classification === "breaching" ? "superseded" : "recovered";
  for (const legacy of LEGACY_ISSUES.filter((entry) => entry.number !== CANONICAL_ISSUE_NUMBER)) {
    const prior = authority.dispositions.get(legacy.number);
    if (prior) {
      mutations.push({ issueNumber: legacy.number, action: "skipped-terminal" });
      continue;
    }
    const issue = authority.byNumber.get(legacy.number);
    const record = dispositionRecord(publication, legacy.number, legacyAction);
    const desired = {
      body: appendDispositionBlock(issue.issue.body, record),
      state: "closed",
      state_reason: "completed",
    };
    const action = await patchIssueIdempotently(options, issue, desired);
    mutations.push({ issueNumber: legacy.number, action });
  }
  return {
    status: digest.classification,
    reasons: [],
    artifact,
    payloadSha256,
    issueAuthority: authority.issueAuthority,
    mutations,
  };
}

async function readAndValidateFrozenArtifact(options) {
  const payload = await validateReleaseHealthFlakeDigestPayloads(options);
  const reasons = [...payload.reasons, ...validateArtifactAuthority(options)];
  const artifact = artifactAuthority(options);
  return reasons.length > 0
    ? { ...payload, status: "unknown", reasons, artifact }
    : { ...payload, status: "valid", reasons: [], artifact };
}

export async function validateReleaseHealthFlakeDigestPayloads(options) {
  const reasons = [];
  if (!options.outPath || !options.markdownOutPath || !options.issueBodyOutPath) {
    reasons.push("required-payload-path-missing");
    return { status: "unknown", reasons };
  }
  let jsonBytes;
  let markdownBytes;
  let issueBodyBytes;
  try {
    [jsonBytes, markdownBytes, issueBodyBytes] = await Promise.all([
      readFile(options.outPath),
      readFile(options.markdownOutPath),
      readFile(options.issueBodyOutPath),
    ]);
  } catch (error) {
    return { status: "unknown", reasons: [...reasons, `required-payload-unavailable:${boundedReason(error)}`] };
  }
  if (jsonBytes.length === 0 || markdownBytes.length === 0 || issueBodyBytes.length === 0) {
    reasons.push("required-payload-empty");
  }
  let digest;
  try {
    digest = JSON.parse(jsonBytes.toString("utf8"));
  } catch {
    reasons.push("digest-json-malformed");
  }
  if (digest) reasons.push(...validateFrozenDigest(digest, options, markdownBytes, issueBodyBytes));
  return reasons.length > 0
    ? { status: "unknown", reasons, payloadSha256: sha256(jsonBytes) }
    : { status: "valid", reasons: [], digest, payloadSha256: sha256(jsonBytes) };
}

function validateArtifactAuthority(options) {
  const reasons = [];
  if (!/^\d+$/.test(String(options.artifactId ?? ""))) reasons.push("artifact-id-invalid");
  if (!/^sha256:[a-f0-9]{64}$/.test(String(options.artifactDigest ?? ""))) reasons.push("artifact-digest-invalid");
  if (options.artifactProducerOutcome !== "success") reasons.push("artifact-producer-not-successful");
  if (options.producerWorkflow !== WORKFLOW_FILE) reasons.push("artifact-producer-workflow-invalid");
  if (options.producerJob !== "digest") reasons.push("artifact-producer-job-invalid");
  if (options.producerStep !== "artifact") reasons.push("artifact-producer-step-invalid");
  if (!/^\d+$/.test(String(options.runId ?? ""))) reasons.push("run-id-invalid");
  if (!Number.isInteger(options.runAttempt) || options.runAttempt < 1) reasons.push("run-attempt-invalid");
  if (!/^[a-f0-9]{40}$/i.test(String(options.headSha ?? ""))) reasons.push("head-sha-invalid");
  return reasons;
}

function artifactAuthority(options) {
  return {
    artifactId: Number(options.artifactId),
    artifactDigest: options.artifactDigest,
    producer: {
      workflow: options.producerWorkflow,
      job: options.producerJob,
      step: options.producerStep,
      outcome: options.artifactProducerOutcome,
      runId: String(options.runId),
      runAttempt: options.runAttempt,
      headSha: String(options.headSha ?? "").toLowerCase(),
    },
  };
}

function validateFrozenDigest(digest, options, markdownBytes, issueBodyBytes) {
  const reasons = [];
  if (digest.schemaVersion !== RELEASE_HEALTH_FLAKE_DIGEST_VERSION) reasons.push("digest-schema-invalid");
  if (digest.repository !== options.repository) reasons.push("digest-repository-mismatch");
  if (!["complete", "unknown"].includes(digest.collection?.status)) reasons.push("digest-collection-status-invalid");
  if (!Array.isArray(digest.collection?.reasons) || typeof digest.collection?.sources !== "object") {
    reasons.push("digest-completeness-evidence-invalid");
  } else if (!validCollectionEvidence(digest.collection, digest.window)) {
    reasons.push("digest-completeness-evidence-invalid");
  }
  if (!["breaching", "clear", "unknown"].includes(digest.classification)) reasons.push("digest-classification-invalid");
  if (!validWindow(digest.window?.current) || !validWindow(digest.window?.previous))
    reasons.push("digest-window-invalid");
  if (
    !validIso(digest.checkedAt) ||
    digest.checkedAt !== digest.window?.current?.end ||
    digest.window?.previous?.end !== digest.window?.current?.start
  ) {
    reasons.push("digest-window-lineage-invalid");
  }
  if (typeof digest.markdown !== "string" || renderFlakeDigestMarkdown(digest) !== digest.markdown) {
    reasons.push("digest-markdown-invalid");
  }
  if (typeof digest.issueBody !== "string" || renderFlakeDigestIssueBody(digest) !== digest.issueBody) {
    reasons.push("digest-issue-body-invalid");
  }
  if (markdownBytes.toString("utf8") !== `${digest.markdown}\n`) reasons.push("markdown-payload-mismatch");
  if (issueBodyBytes.toString("utf8") !== `${digest.issueBody}\n`) reasons.push("issue-body-payload-mismatch");
  const expectedClassification =
    digest.collection?.status === "complete" ? (digest.breachCount > 0 ? "breaching" : "clear") : "unknown";
  if (digest.classification !== expectedClassification) reasons.push("digest-classification-conflict");
  return reasons;
}

function validCollectionEvidence(collection, windows) {
  const current = collection.sources?.["actions-current"];
  const previous = collection.sources?.["actions-previous"];
  const signatures = collection.sources?.["delivery-signatures"];
  if (!current || !previous || !signatures) return false;
  if (!sameWindow(current.window, windows?.current) || !sameWindow(previous.window, windows?.previous)) return false;
  if (collection.status === "unknown") {
    return (
      collection.reasons.length > 0 && [current, previous, signatures].some((source) => source.status === "unknown")
    );
  }
  return (
    collection.reasons.length === 0 &&
    validCompleteActionsAuthority(current) &&
    validCompleteActionsAuthority(previous) &&
    signatures.status === "complete" &&
    signatures.query === "delivery-failure-signature/v1" &&
    nonNegativeInteger(signatures.reportedTotal) &&
    signatures.uniqueCollectedCount === signatures.reportedTotal &&
    positiveIntegerValue(signatures.pageCount)
  );
}

function validCompleteActionsAuthority(authority) {
  return (
    authority.status === "complete" &&
    nonNegativeInteger(authority.reportedTotal) &&
    authority.uniqueCollectedCount === authority.reportedTotal &&
    positiveIntegerValue(authority.pageCount) &&
    Array.isArray(authority.sourceRunIds) &&
    authority.sourceRunIds.length === authority.uniqueCollectedCount &&
    new Set(authority.sourceRunIds).size === authority.sourceRunIds.length &&
    Array.isArray(authority.shards) &&
    authority.shards.length > 0
  );
}

function sameWindow(left, right) {
  return validWindow(left) && validWindow(right) && left.start === right.start && left.end === right.end;
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function positiveIntegerValue(value) {
  return Number.isInteger(value) && value > 0;
}

async function readLegacyIssueAuthority(options) {
  const reads = await Promise.all(
    LEGACY_ISSUES.map(async (expected) => {
      try {
        const snapshot = await githubIssueSnapshot(options, expected.number);
        return { expected, snapshot, issue: snapshot.issue };
      } catch (error) {
        return { expected, error: boundedReason(error) };
      }
    }),
  );
  const issueAuthority = {
    expectedCount: LEGACY_ISSUES.length,
    collectedCount: reads.filter((entry) => entry.issue).length,
    issueNumbers: reads
      .filter((entry) => entry.issue)
      .map((entry) => entry.issue.number)
      .sort((a, b) => a - b),
  };
  const reasons = [];
  const byNumber = new Map();
  const dispositions = new Map();
  let canonicalMode = null;
  for (const { expected, snapshot, issue, error } of reads) {
    if (error) {
      reasons.push(`issue-${expected.number}-unavailable:${error}`);
      continue;
    }
    if (issue?.number !== expected.number || issue?.node_id !== expected.nodeId) {
      reasons.push(`issue-${expected.number}-identity-conflict`);
      continue;
    }
    byNumber.set(expected.number, snapshot);
    const canonicalMarkers = parseMarkers(issue.body, CI_FLAKE_DIGEST_MARKER_VERSION);
    const dispositionMarkers = parseMarkers(issue.body, CI_FLAKE_DIGEST_DISPOSITION_VERSION);
    const dispositionBlockCount = String(issue.body ?? "").split("## CI flake digest legacy disposition").length - 1;
    if (canonicalMarkers.error) reasons.push(`issue-${expected.number}-${canonicalMarkers.error}`);
    if (dispositionMarkers.error) reasons.push(`issue-${expected.number}-${dispositionMarkers.error}`);
    if (!dispositionMarkers.error && dispositionBlockCount !== dispositionMarkers.values.length) {
      reasons.push(`issue-${expected.number}-disposition-block-conflict`);
    }
    if (
      canonicalMarkers.error ||
      dispositionMarkers.error ||
      dispositionBlockCount !== dispositionMarkers.values.length
    )
      continue;

    if (expected.number === CANONICAL_ISSUE_NUMBER) {
      if (canonicalMarkers.values.length === 0 && dispositionMarkers.values.length === 0) {
        if (!isExactLegacyCanonical(issue)) reasons.push("canonical-legacy-authority-conflict");
        else canonicalMode = "legacy-adoption";
      } else if (canonicalMarkers.values.length === 1 && dispositionMarkers.values.length === 1) {
        if (!validCanonicalMarker(canonicalMarkers.values[0], options.repository)) {
          reasons.push("canonical-marker-invalid");
        }
        if (!validDisposition(dispositionMarkers.values[0], expected.number, options.repository, "adopted-canonical")) {
          reasons.push("canonical-adoption-marker-invalid");
        } else {
          dispositions.set(expected.number, dispositionMarkers.values[0]);
        }
        canonicalMode = "adopted";
      } else {
        reasons.push("canonical-marker-pair-invalid");
      }
    } else {
      if (canonicalMarkers.values.length > 0) reasons.push(`issue-${expected.number}-conflicting-canonical-marker`);
      if (dispositionMarkers.values.length === 1) {
        const record = dispositionMarkers.values[0];
        if (!validDisposition(record, expected.number, options.repository)) {
          reasons.push(`issue-${expected.number}-disposition-invalid`);
        } else if (issue.state !== "closed" || issue.state_reason !== "completed") {
          reasons.push(`issue-${expected.number}-terminal-state-conflict`);
        } else {
          dispositions.set(expected.number, record);
        }
      }
    }
  }
  if (issueAuthority.collectedCount !== issueAuthority.expectedCount) reasons.push("issue-authority-incomplete");
  if (!canonicalMode) reasons.push("canonical-authority-missing");
  return reasons.length > 0
    ? { status: "unknown", reasons: [...new Set(reasons)], issueAuthority }
    : { status: "complete", reasons: [], issueAuthority, byNumber, dispositions, canonicalMode };
}

function parseMarkers(body, version) {
  const text = String(body ?? "");
  const prefix = new RegExp(`<!--\\s*${escapeRegExp(version)}(?:\\s|-->)`, "g");
  const pattern = new RegExp(`<!--\\s*${escapeRegExp(version)}\\s+([\\s\\S]*?)\\s*-->`, "g");
  const prefixCount = [...text.matchAll(prefix)].length;
  const matches = [...text.matchAll(pattern)];
  if (prefixCount !== matches.length) return { values: [], error: `${version}-malformed` };
  if (matches.length > 1) return { values: [], error: `${version}-duplicate` };
  const values = [];
  for (const match of matches) {
    try {
      values.push(JSON.parse(match[1]));
    } catch {
      return { values: [], error: `${version}-malformed` };
    }
  }
  return { values, error: null };
}

function validCanonicalMarker(record, repository) {
  return (
    record?.schemaVersion === CI_FLAKE_DIGEST_MARKER_VERSION &&
    record.repository === repository &&
    record.issueNumber === CANONICAL_ISSUE_NUMBER &&
    record.nodeId === CANONICAL_ISSUE_NODE_ID
  );
}

function validDisposition(record, issueNumber, repository, exactAction) {
  const allowedAction = exactAction
    ? record?.action === exactAction
    : ["superseded", "recovered"].includes(record?.action);
  return (
    record?.schemaVersion === CI_FLAKE_DIGEST_DISPOSITION_VERSION &&
    record.repository === repository &&
    record.issueNumber === issueNumber &&
    allowedAction &&
    record.canonicalIssueNumber === CANONICAL_ISSUE_NUMBER &&
    record.workflow === WORKFLOW_FILE &&
    /^\d+$/.test(String(record.runId ?? "")) &&
    Number.isInteger(record.runAttempt) &&
    record.runAttempt > 0 &&
    /^[a-f0-9]{40}$/.test(String(record.headSha ?? "")) &&
    validIso(record.checkedAt) &&
    validWindow(record.currentWindow) &&
    validWindow(record.previousWindow) &&
    /^[a-f0-9]{64}$/.test(String(record.payloadSha256 ?? "")) &&
    Number.isInteger(record.artifactId) &&
    record.artifactId > 0 &&
    /^sha256:[a-f0-9]{64}$/.test(String(record.artifactDigest ?? ""))
  );
}

function isExactLegacyCanonical(issue) {
  return (
    issue.number === CANONICAL_ISSUE_NUMBER &&
    issue.node_id === CANONICAL_ISSUE_NODE_ID &&
    issue.title === LEGACY_CANONICAL_TITLE &&
    sha256(Buffer.from(String(issue.body ?? ""), "utf8")) === LEGACY_CANONICAL_BODY_SHA256
  );
}

function publicationRecord(options, digest, payloadSha256, artifact) {
  return {
    repository: options.repository,
    workflow: WORKFLOW_FILE,
    runId: String(options.runId),
    runAttempt: options.runAttempt,
    headSha: String(options.headSha).toLowerCase(),
    checkedAt: digest.checkedAt,
    currentWindow: digest.window.current,
    previousWindow: digest.window.previous,
    payloadSha256,
    artifactId: artifact.artifactId,
    artifactDigest: artifact.artifactDigest,
  };
}

function dispositionRecord(publication, issueNumber, action) {
  return {
    schemaVersion: CI_FLAKE_DIGEST_DISPOSITION_VERSION,
    repository: publication.repository,
    issueNumber,
    action,
    canonicalIssueNumber: CANONICAL_ISSUE_NUMBER,
    workflow: publication.workflow,
    runId: publication.runId,
    runAttempt: publication.runAttempt,
    headSha: publication.headSha,
    checkedAt: publication.checkedAt,
    currentWindow: publication.currentWindow,
    previousWindow: publication.previousWindow,
    payloadSha256: publication.payloadSha256,
    artifactId: publication.artifactId,
    artifactDigest: publication.artifactDigest,
  };
}

function renderCanonicalMarker(repository) {
  return `<!-- ${CI_FLAKE_DIGEST_MARKER_VERSION} ${JSON.stringify({
    schemaVersion: CI_FLAKE_DIGEST_MARKER_VERSION,
    repository,
    issueNumber: CANONICAL_ISSUE_NUMBER,
    nodeId: CANONICAL_ISSUE_NODE_ID,
  })} -->`;
}

function renderDispositionBlock(record) {
  return [
    "## CI flake digest legacy disposition",
    "",
    `- Action: ${record.action}`,
    `- Canonical issue: #${record.canonicalIssueNumber}`,
    `- Frozen artifact: ${record.artifactId} (${record.artifactDigest})`,
    "",
    `<!-- ${CI_FLAKE_DIGEST_DISPOSITION_VERSION} ${JSON.stringify(record)} -->`,
  ].join("\n");
}

function appendDispositionBlock(body, record) {
  const current = String(body ?? "").trimEnd();
  return current ? `${current}\n\n${renderDispositionBlock(record)}` : renderDispositionBlock(record);
}

async function patchIssueIdempotently(options, issue, desired) {
  let current = issue;
  if (issueMatchesDesired(current.issue, desired)) return "already-converged";
  const fresh = await githubIssueSnapshot(options, current.issue.number);
  if (issueMatchesDesired(fresh.issue, desired)) return "already-converged";
  if (!sameIssueSnapshot(fresh.issue, current.issue)) {
    throw new Error(`issue-${current.issue.number}-authority-moved`);
  }
  current = fresh;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const saved = await githubJson(options, `/issues/${current.issue.number}`, {
        method: "PATCH",
        body: desired,
      });
      if (issueMatchesDesired(saved, desired)) return attempt === 0 ? "patched" : "patched-after-retry";
      lastError = new Error(`issue-${current.issue.number}-patch-response-ambiguous`);
    } catch (error) {
      lastError = error;
    }
    try {
      const reread = await githubIssueSnapshot(options, current.issue.number);
      if (issueMatchesDesired(reread.issue, desired)) return "reconciled-ambiguous-response";
      if (!sameIssueSnapshot(reread.issue, current.issue)) {
        throw new Error(`issue-${current.issue.number}-authority-moved`);
      }
      current = reread;
    } catch (error) {
      lastError = error;
      if (/authority-moved/.test(String(error?.message ?? ""))) throw error;
    }
  }
  throw new Error(`Issue #${current.issue.number} mutation did not reconcile: ${boundedReason(lastError)}`);
}

function issueMatchesDesired(issue, desired) {
  if (!issue || (desired.title !== undefined && issue.title !== desired.title) || issue.body !== desired.body)
    return false;
  if (desired.state !== undefined && issue.state !== desired.state) return false;
  if (desired.state_reason !== undefined && issue.state_reason !== desired.state_reason) return false;
  return true;
}

function sameIssueSnapshot(left, right) {
  return ["number", "node_id", "title", "body", "state", "state_reason"].every(
    (field) => left?.[field] === right?.[field],
  );
}

async function githubIssueSnapshot(options, issueNumber) {
  return { issue: await githubJson(options, `/issues/${issueNumber}`) };
}

async function githubJson(options, path, request = {}) {
  const response = await githubResponse(options, path, request);
  return response.status === 204 ? null : response.json();
}

async function githubResponse(options, path, request = {}) {
  const response = await options.fetchImpl(new URL(`${API_BASE_URL}/repos/${options.repository}${path}`), {
    method: request.method ?? "GET",
    headers: githubHeaders(options.token),
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  });
  if (!response?.ok) throw new Error(`GitHub issue request failed: ${response?.status ?? "unavailable"}`);
  return response;
}

function validateCollectorOptions(options) {
  if (!options.repository) throw new Error("GitHub repository is required.");
  if (typeof options.fetchImpl !== "function") throw new Error("A fetch implementation is required.");
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

function emptyJob(name) {
  return { name, retryCount: 0, flakyFailureCount: 0 };
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBoolean(value) {
  return /^(?:1|true|yes)$/i.test(String(value ?? ""));
}

function validIso(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validWindow(value) {
  return value && validIso(value.start) && validIso(value.end) && Date.parse(value.start) <= Date.parse(value.end);
}

function timestampWithin(value, window) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp >= Date.parse(window.start) && timestamp <= Date.parse(window.end);
}

function validActionRun(run, window) {
  return (
    timestampWithin(run?.created_at, window) &&
    validIso(run?.updated_at) &&
    Number.isInteger(run?.run_attempt) &&
    run.run_attempt > 0 &&
    typeof run?.name === "string" &&
    Boolean(run.name.trim())
  );
}

function formatSignedDelta(value) {
  return value > 0 ? `+${value}` : String(value);
}

// Shows a name from a pull request as inert text. In a code span GitHub renders no link, mention, image or HTML. The
// issue publisher searches the raw body, so anything it would read as its own marker or heading is also broken up.
function inlineCode(value) {
  const text =
    plainText(value)
      .trim()
      .replaceAll("<!--", "<! --")
      .replace(/#(?=#)/gu, "# ") || "(blank)";
  const longestRun = Math.max(0, ...(text.match(/`+/gu) ?? []).map(({ length }) => length));
  const fence = "`".repeat(longestRun + 1);
  return longestRun > 0 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

// A table row splits at every pipe without its own backslash, even in a code span. The space keeps a backslash that
// is already in the name from being read together with ours.
function codeCell(value) {
  return inlineCode(value).replaceAll("\\|", "\\ |").replaceAll("|", "\\|");
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function numericStringCompare(left, right) {
  return Number(left) - Number(right) || String(left).localeCompare(String(right));
}

function boundedReason(error) {
  return String(error instanceof Error ? error.message : (error ?? "unknown"))
    .replaceAll(/\s+/g, " ")
    .slice(0, 200);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeText(path, value, options = {}) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value, { flag: options.append ? "a" : "w" });
}

async function main(argv, env = process.env) {
  try {
    const options = parseReleaseHealthFlakeDigestArgs(argv, env);
    if (options.validatePayloads) {
      const result = await validateReleaseHealthFlakeDigestPayloads(options);
      if (result.status !== "valid")
        throw new Error(`Flake digest payload validation failed: ${result.reasons.join(", ")}`);
      console.log(JSON.stringify(result, null, 2));
    } else if (options.publishIssues) {
      const result = await publishReleaseHealthFlakeDigest(options);
      console.log(JSON.stringify(result, null, 2));
    } else {
      const digest = await writeReleaseHealthFlakeDigest(options);
      console.log(digest.markdown);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
