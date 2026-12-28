#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { classifyDeploymentRootCause, redactDeployDiagnosticText } from "./platform-deploy-incident.mjs";
import { readEnv, readOption, readRepeatedOptions } from "./lib/cli-options.mjs";
import { isValidTimingRecord, TIMING_RECORD_PREFIX } from "./provider-browser-install-timing.mjs";
import {
  currentPlatformDeployJobs,
  platformDeployRunScope,
  stagingRecoveryEvidence,
} from "./release-dispatch-contract.mjs";

export const DELIVERY_FAILURE_SIGNATURE_VERSION = "delivery-failure-signature/v1";
export const MERGE_GROUP_FAILURE_SIGNATURES_VERSION = DELIVERY_FAILURE_SIGNATURE_VERSION;
export const DEFAULT_WINDOW_DAYS = 7;
export const DEFAULT_MAX_RUNS = 100;
export const DEFAULT_RECENT_DEPLOYS = 100;
// Each pass reads the jobs of at most this many unsettled deploys and as many successful ones.
const MAX_DEPLOY_READS = 30;
const MAX_DEPLOY_JOBS = 300;
// GitHub ends a job at its time limit as "cancelled". Keep these equal to platform-production.yml.
export const DEPLOY_STAGE_LIMIT_MINUTES = Object.freeze({
  "Deploy Staging": 180,
  "Record Staging Release Health": 10,
  "Deploy Production": 180,
});
export const DEFAULT_MAX_JOBS = 30;
export const DEFAULT_MAX_LOG_BYTES = 128 * 1024;
export const ACTIVE_CIRCUIT_STATES = Object.freeze(["observed", "holding", "repairing"]);
export const DELIVERY_LANES = Object.freeze([
  "merge-group",
  "release-dispatch",
  "staging",
  "production",
  "ephemeral-verification",
]);

const CIRCUIT_TITLE_PREFIX = "[Delivery circuit]";
const READ_RETRY_DELAY_MS = 250;
const DEPLOY_WORKFLOW_FILE = "platform-production.yml";
const CIRCUIT_ISSUE_CREATOR = "github-actions[bot]";
const CIRCUIT_ISSUE_PAGE_SIZE = 100;
// Past this many pages the scan refuses instead of deciding from part of the list.
const CIRCUIT_ISSUE_PAGE_LIMIT = 50;
const MARKER_PATTERN = /<!--\s*delivery-failure-signature\/v1\s+([\s\S]*?)\s*-->/g;
const SUMMARY_PATTERN = /<!-- delivery-circuit-summary:start -->[\s\S]*?<!-- delivery-circuit-summary:end -->/;
const BROWSER_AUTHORITY_PREFIX = "provider-browser-install-authority-observation ";
const BROWSER_INSTALL_STEP = "Install provider browser boundary";

export function parseMergeGroupFailureSignaturesArgs(argv, env = process.env) {
  const repeatedLanes = readRepeatedOptions(argv, "--lane");
  const checkedAt = readOption(argv, "--checked-at");
  return {
    command: readOption(argv, "--command") ?? "reconcile",
    repository: readOption(argv, "--repository") ?? readEnv("GITHUB_REPOSITORY", env),
    token: readOption(argv, "--token") ?? readEnv("GH_TOKEN", env) ?? readEnv("GITHUB_TOKEN", env),
    checkedAt: checkedAt ?? new Date().toISOString(),
    now: () => checkedAt ?? new Date().toISOString(),
    windowDays: positiveInteger(readOption(argv, "--window-days"), DEFAULT_WINDOW_DAYS),
    sourceRunId: readOption(argv, "--source-run-id") ?? readEnv("SOURCE_WORKFLOW_RUN_ID", env),
    workflowRunId: readOption(argv, "--workflow-run-id") ?? readEnv("GITHUB_RUN_ID", env),
    sourceWorkflow: readOption(argv, "--source-workflow") ?? readEnv("SOURCE_WORKFLOW_NAME", env),
    baseSha: readOption(argv, "--base-sha") ?? readEnv("DELIVERY_CIRCUIT_BASE_SHA", env),
    candidateSha: readOption(argv, "--candidate-sha") ?? readEnv("DELIVERY_CIRCUIT_CANDIDATE_SHA", env),
    actor: readOption(argv, "--actor") ?? readEnv("GITHUB_TRIGGERING_ACTOR", env) ?? readEnv("GITHUB_ACTOR", env),
    automatic: parseBoolean(readOption(argv, "--automatic") ?? "false"),
    circuitIssueNumber: optionalInteger(
      readOption(argv, "--circuit-issue-number") ?? readEnv("DELIVERY_CIRCUIT_ISSUE_NUMBER", env),
    ),
    circuitReason: readOption(argv, "--circuit-reason") ?? readEnv("DELIVERY_CIRCUIT_REASON", env) ?? "",
    lanes: (repeatedLanes.length > 0 ? repeatedLanes : [readOption(argv, "--lane")]).filter(Boolean),
    enforcement: parseBoolean(
      readOption(argv, "--enforcement") ?? readEnv("DELIVERY_FAILURE_CIRCUIT_ENFORCEMENT", env) ?? "false",
    ),
    mutate: parseBoolean(readOption(argv, "--mutate") ?? "true"),
    maxRuns: positiveInteger(readOption(argv, "--max-runs"), DEFAULT_MAX_RUNS),
    recentDeploys: DEFAULT_RECENT_DEPLOYS,
    maxJobs: positiveInteger(readOption(argv, "--max-jobs"), DEFAULT_MAX_JOBS),
    maxLogBytes: positiveInteger(readOption(argv, "--max-log-bytes"), DEFAULT_MAX_LOG_BYTES),
    outPath: readOption(argv, "--out") ?? readEnv("MERGE_GROUP_FAILURE_SIGNATURES_OUT", env),
    markdownOutPath: readOption(argv, "--markdown-out") ?? readEnv("MERGE_GROUP_FAILURE_SIGNATURES_MARKDOWN_OUT", env),
    githubOutputPath: readOption(argv, "--github-output") ?? readEnv("GITHUB_OUTPUT", env),
    githubSummaryPath: readOption(argv, "--github-summary") ?? readEnv("GITHUB_STEP_SUMMARY", env),
    fetchImpl: globalThis.fetch,
    apiBaseUrl: "https://api.github.com",
  };
}

export function normalizeFailureFingerprint(value) {
  return redactDeployDiagnosticText(String(value ?? ""))
    .normalize("NFKC")
    .replaceAll(/\u001B\[[0-?]*[ -\/]*[@-~]/g, "")
    .replaceAll(/\b\d{4}-\d{2}-\d{2}[T ][0-2]\d:[0-5]\d:[0-5]\d(?:\.\d+)?Z?\b/gi, "<timestamp>")
    .replaceAll(/\b[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d+)?\b/g, "<time>")
    .replaceAll(/\b(?:run(?:[_ -]?id)?|attempt)[=: #]+\d+\b/gi, "$1=<number>")
    .replaceAll(/\/actions\/runs\/\d+(?:\/attempts\/\d+)?/gi, "/actions/runs/<run>")
    .replaceAll(/\b(revision)\s+\d+\b/gi, "$1 <number>")
    .replaceAll(/(?:[A-Za-z]:\\|\/)(?:tmp|temp)(?:[\\/][^\s:'\"]+)+/gi, "<temp-path>")
    .replaceAll(/\/home\/runner\/work\/(?:[^\s:'\"]+\/)+/gi, "<runner-path>/")
    .replaceAll(/\bchase-sets-(?:pr|verify)-[a-z0-9-]+\b/gi, "<namespace>")
    .replaceAll(/\b(?:namespace|ns)[=: ]+[a-z0-9][a-z0-9-]{7,}\b/gi, "$1=<namespace>")
    .replaceAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replaceAll(/\b[0-9a-f]{40,64}\b/gi, "<sha>")
    .replaceAll(/\b(?:port[=: ]+|localhost:|127\.0\.0\.1:)(\d{2,5})\b/gi, (match) => match.replace(/\d{2,5}/, "<port>"))
    .replaceAll(/\b\d{6,}\b/g, "<number>")
    .replaceAll(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 500);
}

export function buildDeliveryFailureSignature(input) {
  const lane = DELIVERY_LANES.includes(input.lane) ? input.lane : "release-dispatch";
  const errorShape = normalizeFailureFingerprint(input.errorText || input.providerReason || "unknown failure");
  const rootCauseFingerprint = rootCauseFingerprintFor(input);
  const identity = {
    lane,
    workflow: boundedIdentifier(input.workflow || "unknown-workflow"),
    job: boundedIdentifier(input.job || "unknown-job"),
    step: boundedIdentifier(input.step || "unknown-step"),
    testFile: input.testFile ? normalizePath(input.testFile) : null,
    testTitle: input.testTitle ? boundedIdentifier(input.testTitle) : null,
    rootCauseCode: input.rootCauseCode || null,
    rootCauseFingerprint,
    errorFingerprint: digest(errorShape || "unknown failure", 20),
  };
  return {
    schemaVersion: DELIVERY_FAILURE_SIGNATURE_VERSION,
    signature: digest(
      JSON.stringify(
        input.browserEvidence?.length ? { ...identity, browserEvidence: input.browserEvidence } : identity,
      ),
      24,
    ),
    ...identity,
    errorShape: errorShape || "unknown failure",
    rootCauseSignature: input.rootCauseSignature || null,
    blocking: input.blocking !== false,
  };
}

export function extractFailureSignatures(log, context = {}) {
  const output = failedStepOutputFromLog(log, context);
  const step = context.stepName || "unknown-step";
  const browser =
    output !== null && step === BROWSER_INSTALL_STEP ? collectBrowserEvidence(output, context.jobId) : null;
  const failedStepOutput = browser?.output ?? output;
  const test = failedStepOutput === null ? null : extractTestIdentity(failedStepOutput);
  const semanticError = semanticFailureLine(failedStepOutput);
  let rootCause = null;
  if (test === null) {
    const failedStep = {
      phase: context.lane || "unknown",
      steps: [{ name: step, componentName: context.jobName || "unknown-job", phase: "failure" }],
    };
    rootCause =
      failedStepOutput === null
        ? classifyDeploymentRootCause({})
        : classifyDeploymentRootCause({
            ...failedStep,
            logs: [{ output: failedStepOutput }],
          });
    if (rootCause.rootCauseCode === "unknown" && failedStepOutput !== null) {
      rootCause = classifyDeploymentRootCause({
        ...failedStep,
        logs: [{ output: normalizeFailureFingerprint(semanticError) }],
      });
    }
  }
  const delivery = buildDeliveryFailureSignature({
    lane: context.lane || "merge-group",
    workflow: context.workflow || "Platform PR",
    job: context.jobName,
    step,
    testFile: test?.testFile,
    testTitle: test?.testTitle,
    rootCauseCode: rootCause?.rootCauseCode,
    rootCauseSignature: rootCause?.rootCauseSignature,
    providerReason: rootCause?.providerReason,
    errorText: test?.assertionShape || semanticError,
    blocking: rootCause?.blocking ?? true,
    browserEvidence: browser?.records,
  });
  return [
    {
      ...delivery,
      testName: delivery.testTitle,
      assertionShape: test?.assertionShape ?? delivery.errorShape,
      failureClass: test ? "test" : "infrastructure",
      jobName: delivery.job,
      jobId: Number.isInteger(context.jobId) ? context.jobId : null,
    },
  ];
}

export function thresholdForObservations(observations, checkedAt) {
  const now = Date.parse(checkedAt);
  const valid = observations
    .filter((entry) => Number.isFinite(Date.parse(entry.observedAt)) && Date.parse(entry.observedAt) <= now)
    .sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
  for (const endpoint of valid) {
    const end = Date.parse(endpoint.observedAt);
    const within30 = valid.filter(
      (entry) => end - Date.parse(entry.observedAt) >= 0 && end - Date.parse(entry.observedAt) <= 30 * 60 * 1000,
    );
    const distinct30 = new Set(within30.map((entry) => entry.candidateSha).filter(Boolean)).size;
    if (distinct30 >= 2) {
      return {
        crossed: true,
        reason: "same deterministic signature on 2 distinct candidates within 30 minutes",
        observedAt: endpoint.observedAt,
      };
    }
    const within6h = valid.filter(
      (entry) => end - Date.parse(entry.observedAt) >= 0 && end - Date.parse(entry.observedAt) <= 6 * 60 * 60 * 1000,
    );
    if (within6h.length >= 3) {
      return {
        crossed: true,
        reason: "same deterministic signature observed 3 times within 6 hours",
        observedAt: endpoint.observedAt,
      };
    }
  }
  return { crossed: false, reason: null, observedAt: null };
}

// Written by the pass that first sees the repeat, so Delivery Health can measure how late that was.
function thresholdCrossing(previous, previousObservations, threshold, checkedAt) {
  const stored = previous.thresholdCrossing ?? null;
  // The last measurement stands until the failure repeats again, even after a recovery.
  if (!threshold.crossed) return stored;
  const recoveredAt = previous.state === "recovered" ? previous.recoveredAt : previous.lastRecoveredAt;
  if (stored && !(Date.parse(stored.observedAt) <= Date.parse(recoveredAt))) {
    // An earlier failure can be recorded late. Never move forward: old observations are dropped from the marker.
    return Date.parse(threshold.observedAt) < Date.parse(stored.observedAt)
      ? { ...stored, observedAt: threshold.observedAt }
      : stored;
  }
  // A marker that crossed before this field existed cannot say when it was noticed.
  if (thresholdForObservations(previousObservations, checkedAt).crossed) return stored;
  return { observedAt: threshold.observedAt, detectedAt: checkedAt };
}

/**
 * Find PRs that are safe candidates for advisory repeated-failure handling.
 * A merge-group commit is eligible only when GitHub attributes it to exactly
 * one PR. Batched commits and missing attribution are deliberately ignored so
 * an innocent PR cannot be blamed for another PR's failure.
 */
export function repeatedFailureEjectionCandidates(observations, { threshold = 2 } = {}) {
  const minimum = Number.isSafeInteger(threshold) && threshold >= 2 ? threshold : 2;
  const byPullRequest = new Map();
  for (const observation of observations ?? []) {
    const pullRequestNumbers = observation?.pullRequestNumbers;
    if (!Array.isArray(pullRequestNumbers) || pullRequestNumbers.length !== 1) continue;
    const [pullRequestNumber] = pullRequestNumbers;
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) continue;
    const signature = observation.signature ?? observation.signatureId;
    if (typeof signature !== "string" || signature.length === 0) continue;
    const entry = {
      ...observation,
      pullRequestNumber,
      signature,
      runKey: `${observation.runId ?? "unknown"}:${observation.runAttempt ?? 1}`,
    };
    const entries = byPullRequest.get(pullRequestNumber) ?? [];
    entries.push(entry);
    byPullRequest.set(pullRequestNumber, entries);
  }

  const candidates = [];
  for (const [pullRequestNumber, entries] of byPullRequest) {
    entries.sort((left, right) => Date.parse(left.observedAt ?? 0) - Date.parse(right.observedAt ?? 0));
    let streak = [];
    for (const entry of entries) {
      if (streak.length === 0 || entry.signature === streak[0].signature) {
        if (!streak.some((previous) => previous.runKey === entry.runKey)) streak.push(entry);
      } else {
        streak = [entry];
      }
      if (streak.length >= minimum) {
        candidates.push({
          pullRequestNumber,
          signature: entry.signature,
          occurrences: streak.slice(-minimum),
          threshold: minimum,
        });
        break;
      }
    }
  }
  return candidates.sort((left, right) => left.pullRequestNumber - right.pullRequestNumber);
}

export function mergeCircuitRecord(existing, signature, observations, checkedAt) {
  const previous = existing ?? {};
  const startsFreshWindow = previous.state === "recovered";
  const recoveryBoundary = startsFreshWindow ? Date.parse(previous.recoveredAt ?? 0) : Number.NEGATIVE_INFINITY;
  const previousObservations = startsFreshWindow ? [] : (previous.observations ?? []);
  const currentObservations = observations.filter(
    (entry) => !startsFreshWindow || Date.parse(entry.observedAt) > recoveryBoundary,
  );
  const previousKeys = new Set(previousObservations.map(observationKey));
  const addedCount = currentObservations.filter((entry) => !previousKeys.has(observationKey(entry))).length;
  const keyed = new Map(
    [...previousObservations, ...currentObservations].map((entry) => [observationKey(entry), entry]),
  );
  const allObservations = [...keyed.values()].sort(
    (left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt),
  );
  const threshold = thresholdForObservations(allObservations, checkedAt);
  const candidates = new Set(
    [
      ...(startsFreshWindow ? [] : (previous.candidateShas ?? [])),
      ...allObservations.map((entry) => entry.candidateSha),
    ].filter(Boolean),
  );
  const first = allObservations[0];
  const last = allObservations.at(-1);
  const state =
    previous.state === "repairing"
      ? "repairing"
      : threshold.crossed && signature.blocking !== false
        ? "holding"
        : previous.state === "holding"
          ? "holding"
          : "observed";
  return {
    ...previous,
    schemaVersion: DELIVERY_FAILURE_SIGNATURE_VERSION,
    signature: signature.signature,
    lane: signature.lane,
    workflow: signature.workflow,
    job: signature.job,
    step: signature.step,
    testIdentity: signature.testFile ? { file: signature.testFile, title: signature.testTitle } : null,
    rootCauseCode: signature.rootCauseCode,
    rootCauseSignature: signature.rootCauseSignature,
    errorFingerprint: signature.errorFingerprint,
    errorShape: signature.errorShape,
    blocking: signature.blocking !== false,
    baseSha: last?.baseSha ?? previous.baseSha ?? null,
    candidateSha: last?.candidateSha ?? previous.candidateSha ?? null,
    runId: last?.runId ?? previous.runId ?? null,
    runAttempt: last?.runAttempt ?? previous.runAttempt ?? 1,
    firstObservedAt: startsFreshWindow
      ? (first?.observedAt ?? checkedAt)
      : (previous.firstObservedAt ?? first?.observedAt ?? checkedAt),
    lastObservedAt: last?.observedAt ?? previous.lastObservedAt ?? checkedAt,
    occurrenceCount: startsFreshWindow
      ? allObservations.length
      : Math.max(allObservations.length, (previous.occurrenceCount ?? 0) + addedCount),
    distinctCandidateCount: candidates.size,
    candidateShas: [...candidates].slice(-100),
    state,
    canonicalIssueNumber: previous.canonicalIssueNumber ?? null,
    holdReason: state === "holding" ? previous.holdReason || threshold.reason || "active deterministic failure" : null,
    recoveryCriteria:
      previous.recoveryCriteria ||
      "An authorized repair must pass the complete affected battery and the actual release/verification, or the lane must record 3 consecutive successes.",
    consecutiveSuccesses: addedCount > 0 ? 0 : (previous.consecutiveSuccesses ?? 0),
    successfulRunKeys: startsFreshWindow ? [] : (previous.successfulRunKeys ?? []),
    recoveredAt: state === "recovered" ? previous.recoveredAt : null,
    // A later pass can read failures from before the last recovery again. Keep them out of this window.
    ...(startsFreshWindow ? { lastRecoveredAt: previous.recoveredAt ?? null } : {}),
    recoveryReason: state === "recovered" ? previous.recoveryReason : null,
    thresholdCrossing: thresholdCrossing(previous, previousObservations, threshold, checkedAt),
    observations: allObservations.slice(-100),
  };
}

export function advanceCircuitRecovery(record, success, checkedAt) {
  if (success.stagingRecoveryOnly && record.lane !== "staging") return null;
  const successfulRunKey = `${success.runId}:${success.runAttempt}`;
  if ((record.successfulRunKeys ?? []).includes(successfulRunKey)) return null;
  const retryPass =
    success.runAttempt > 1 &&
    (success.workflow !== "Platform Deploy" || success.lanes.includes(record.lane)) &&
    (record.observations ?? []).some(
      (entry) => String(entry.runId) === String(success.runId) && entry.runAttempt < success.runAttempt,
    );
  const repairBatteryPass =
    record.state === "repairing" &&
    record.lane === "merge-group" &&
    success.workflow === "Platform PR" &&
    success.lanes.includes("merge-group") &&
    repairPrMatches(record, success);
  const mergeGroupRepairRelease =
    record.state === "repairing" &&
    record.lane === "merge-group" &&
    Boolean(record.repairBatteryPassedAt) &&
    success.workflow === "Platform Deploy" &&
    success.lanes.includes("production") &&
    repairPrMatches(record, success);
  const laneRepairRelease =
    record.state === "repairing" &&
    record.lane !== "merge-group" &&
    success.candidateSha === record.repairCandidateSha &&
    success.lanes.includes(record.lane);
  const repairRelease = mergeGroupRepairRelease || laneRepairRelease;
  const affectedLane = record.state !== "repairing" && success.lanes.includes(record.lane);
  if (!retryPass && !repairBatteryPass && !repairRelease && !affectedLane) return null;
  // A pass can read an older success, or an older retry, after a newer failure. It says nothing about that failure.
  if (Date.parse(success.observedAt) <= Date.parse(record.lastObservedAt)) return null;

  // Use the success's own time, so a failure between it and this pass still counts as new.
  const recoveredAt = success.observedAt ?? checkedAt;
  const next = { ...record };
  next.successfulRunKeys = [...(record.successfulRunKeys ?? []), successfulRunKey].slice(-100);
  if (retryPass) {
    next.state = "recovered";
    next.recoveryReason = "retry-pass evidence classified this occurrence as a flake";
    next.recoveredAt = recoveredAt;
    return { record: next, flake: true };
  }
  if (repairBatteryPass) {
    next.repairBatteryPassedAt = checkedAt;
    next.repairBatteryRunId = success.runId;
    next.repairBatteryCandidateSha = success.candidateSha ?? null;
    next.consecutiveSuccesses = 1;
    return { record: next, flake: false };
  }
  if (repairRelease) {
    next.state = "recovered";
    next.recoveryReason = "repairing circuit passed the actual release and verification";
    next.recoveredAt = recoveredAt;
    return { record: next, flake: false };
  }
  next.consecutiveSuccesses = (next.consecutiveSuccesses ?? 0) + 1;
  next.lastSuccessfulRunId = success.runId;
  if (next.consecutiveSuccesses >= 3) {
    next.state = "recovered";
    next.recoveryReason = "affected lane recorded 3 consecutive successes";
    next.recoveredAt = recoveredAt;
  }
  return { record: next, flake: false };
}

export function parseCircuitMarker(body) {
  let canonical = null;
  for (const match of String(body ?? "").matchAll(MARKER_PATTERN)) {
    try {
      const record = JSON.parse(match[1]);
      if (record?.schemaVersion === DELIVERY_FAILURE_SIGNATURE_VERSION) canonical = record;
    } catch {
      // Continue so a malformed stale marker cannot hide a later canonical marker.
    }
  }
  return canonical;
}

export function renderCircuitMarker(record) {
  return `<!-- ${DELIVERY_FAILURE_SIGNATURE_VERSION} ${JSON.stringify(record)} -->`;
}

export function renderCircuitSummary(record) {
  const identity = record.testIdentity
    ? `${record.testIdentity.file} > ${record.testIdentity.title || "unknown test"}`
    : `${record.job} / ${record.step}`;
  const recent = (record.observations ?? [])
    .slice(-5)
    .reverse()
    .map(
      (entry) =>
        `- [Run ${entry.runId}, attempt ${entry.runAttempt}](${entry.url}) — candidate \`${shortSha(entry.candidateSha)}\` at ${entry.observedAt}`,
    );
  return [
    "<!-- delivery-circuit-summary:start -->",
    "## Delivery circuit state",
    "",
    `- State: \`${record.state}\``,
    `- Lane: \`${record.lane}\``,
    `- Identity: ${identity}`,
    `- Root cause: \`${record.rootCauseCode || "not-available"}\``,
    `- Occurrences: ${record.occurrenceCount}; distinct candidates: ${record.distinctCandidateCount}`,
    `- Hold reason: ${record.holdReason || "threshold not crossed"}`,
    `- Recovery: ${record.recoveryCriteria}`,
    "",
    "### Recent redacted evidence",
    "",
    ...(recent.length > 0 ? recent : ["- No run links are available."]),
    "",
    renderCircuitMarker(record),
    "<!-- delivery-circuit-summary:end -->",
  ].join("\n");
}

export function evaluateCircuitGuardDecision(input) {
  const holds = (input.circuits ?? []).filter(
    (circuit) =>
      ["holding", "repairing"].includes(circuit.state) &&
      circuit.blocking !== false &&
      input.lanes.includes(circuit.lane) &&
      circuit.baseCovered !== false,
  );
  if (holds.length === 0) return { decision: "allow", holds: [], reason: "no active circuit covers the lane" };
  if (input.automatic) {
    return { decision: "block", holds, reason: "automatic execution is held by an active delivery circuit" };
  }
  const selected = holds.find((circuit) => circuit.canonicalIssueNumber === input.circuitIssueNumber);
  if (!selected) {
    return { decision: "block", holds, reason: "manual recovery must reference an active canonical circuit issue" };
  }
  if (
    selected.state === "repairing" &&
    ((selected.repairPrNumber && selected.repairPrNumber !== input.repairPrNumber) ||
      (!selected.repairPrNumber && selected.repairCandidateSha && selected.repairCandidateSha !== input.candidateSha))
  ) {
    return { decision: "block", holds, reason: "another repair PR already owns the circuit repair escape" };
  }
  if (!String(input.circuitReason ?? "").trim()) {
    return { decision: "block", holds, reason: "manual recovery requires an audited reason" };
  }
  if (input.actorAuthorized !== true) {
    return { decision: "block", holds, reason: "manual recovery actor does not have write permission" };
  }
  if (input.lanes.includes("merge-group") && input.repairPrValid !== true) {
    return {
      decision: "block",
      holds,
      reason: "merge-group escape requires one ci-circuit-repair PR with a Repairs link",
    };
  }
  const unrelated = holds.filter((circuit) => circuit.canonicalIssueNumber !== selected.canonicalIssueNumber);
  if (unrelated.length > 0) {
    return { decision: "block", holds, reason: "another active circuit still holds the requested lane" };
  }
  return { decision: "escape", holds: [selected], reason: "authorized audited recovery escape" };
}

export async function collectMergeGroupFailureSignatures(options) {
  validateOptions(options);
  if (options.command === "guard") return evaluateDeliveryCircuitGuard(options);

  await ensureRepairLabel(options);
  // Read the runs first. A deploy files its incident before its attempt ends, so every finished
  // attempt in this list already has its incident in the issues read after it.
  const selectedRuns = options.sourceRunId
    ? [await githubJson(options, `/actions/runs/${options.sourceRunId}`)]
    : await fetchEligibleRuns(options);
  const deploys = options.recentDeploys ? await fetchRecentDeployRuns(options) : [];
  const issues = await fetchCircuitIssues(options);
  const records = issues.map((issue) => parseCircuitMarker(issue.body)).filter(Boolean);
  const recorded = new Set(records.flatMap((record) => record.observations ?? []).map(failureKey));
  const runs = new Map(
    [
      ...selectedRuns.slice(0, options.maxRuns ?? DEFAULT_MAX_RUNS),
      ...unsettledDeployRuns(deploys).slice(0, MAX_DEPLOY_READS),
    ].map((run) => [run.id, run]),
  );
  const analyses = [];
  for (const run of runs.values()) analyses.push(...(await analyzeRun(options, run, recorded)));
  const successes = uncountedDeploySuccesses(deploys, records, analyses).filter((run) => !runs.has(run.id));
  for (const run of successes.slice(0, MAX_DEPLOY_READS)) analyses.push(...(await analyzeRun(options, run, recorded)));
  analyses.sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));

  const issueBySignature = new Map();
  const latestIssues = new Map(issues.map((issue) => [issue.number, issue]));
  const claimedIssueNumbers = new Set();
  for (const issue of issues) {
    const marker = parseCircuitMarker(issue.body);
    if (!marker?.signature) continue;
    claimedIssueNumbers.add(issue.number);
    const known = parseCircuitMarker(issueBySignature.get(marker.signature)?.body);
    if (!known || Date.parse(marker.lastObservedAt) > Date.parse(known.lastObservedAt)) {
      issueBySignature.set(marker.signature, issue);
    }
  }
  const updated = [];
  const flakeEvidence = [];
  const pullRequestsByCandidate = new Map();
  for (const analysis of analyses) {
    for (const observation of analysis.failures) {
      let issue = issueBySignature.get(observation.signature.signature);
      if (!issue) {
        issue = issues.find(
          (candidate) =>
            !claimedIssueNumbers.has(candidate.number) &&
            String(candidate.title ?? "").includes(`[${observation.signature.signature.slice(0, 12)}]`),
        );
      }
      // The deploy files a new incident when the last one for this failure is closed. The circuit
      // moves to it, because an open incident without a marker leaves the P0 signal unknown.
      const incident =
        analysis.workflow === "Platform Deploy"
          ? issues.find(
              (candidate) =>
                !claimedIssueNumbers.has(candidate.number) &&
                String(candidate.title).startsWith("Incident: Platform Deploy ") &&
                String(candidate.body ?? "").includes(`/actions/runs/${observation.occurrence.runId}`),
            )
          : undefined;
      const replaced = incident ? issue : undefined;
      issue = incident ?? issue;
      if (!issue && observation.signature.rootCauseSignature) {
        issue = issues.find(
          (candidate) =>
            !claimedIssueNumbers.has(candidate.number) &&
            String(candidate.title).includes(`[${observation.signature.rootCauseSignature}]`),
        );
      }
      let previous = parseCircuitMarker((replaced ?? issue)?.body);
      // A recovered circuit keeps its own measurement, so its next incident starts without one.
      if (replaced && previous?.state === "recovered") previous = { ...previous, thresholdCrossing: null };
      const failedAt = Date.parse(observation.occurrence.observedAt);
      const key = observationKey(observation.occurrence);
      if (failedAt <= Date.parse(previous?.recoveredAt ?? previous?.lastRecoveredAt)) continue;
      if (previous?.observations?.some((entry) => observationKey(entry) === key)) continue;
      // A failure can end after the pass started. Judge it by the time it is written down.
      const recordedAt = options.now?.() ?? options.checkedAt;
      let record = mergeCircuitRecord(previous, observation.signature, [observation.occurrence], recordedAt);
      if (issue) record.canonicalIssueNumber = issue.number;
      // A successful production deploy closes its incidents. Only a later failure opens one again.
      const reopen = record.state === "holding" || !(failedAt <= Date.parse(issue?.closed_at));
      const creating = !issue && options.mutate !== false;
      issue = await upsertCircuitIssue(options, issue, record, { reopen });
      if (creating && issue.user?.login !== CIRCUIT_ISSUE_CREATOR) {
        throw new Error(
          `Circuit issue ${issue.number} was not created by ${CIRCUIT_ISSUE_CREATOR}, so the guard cannot see it. ` +
            "Run the Platform Delivery Failure Signatures workflow instead.",
        );
      }
      record = { ...record, canonicalIssueNumber: issue.number };
      if (parseCircuitMarker(issue.body)?.canonicalIssueNumber !== issue.number && options.mutate !== false) {
        issue = await updateCircuitIssue(options, issue, record);
      }
      issueBySignature.set(record.signature, issue);
      latestIssues.set(issue.number, issue);
      claimedIssueNumbers.add(issue.number);
      updated.push(record);
    }

    for (const success of analysis.successes) {
      for (const issue of [...issueBySignature.values()]) {
        const record = parseCircuitMarker(issue.body);
        if (!record || !ACTIVE_CIRCUIT_STATES.includes(record.state)) continue;
        const recoverySuccess =
          record.state === "repairing" && record.lane === "merge-group" && success.candidateSha
            ? {
                ...success,
                pullRequestNumbers: await cachedPullRequestNumbers(
                  options,
                  success.candidateSha,
                  pullRequestsByCandidate,
                ),
              }
            : success;
        const transition = advanceCircuitRecovery(record, recoverySuccess, options.checkedAt);
        if (!transition) continue;
        const next = transition.record;
        if (transition.flake) {
          flakeEvidence.push({ signature: record.signature, issueNumber: issue.number, runId: success.runId });
        }
        // The same deploy closed its incident. One success does not lift a hold, so the issue stays open.
        const updatedIssue = await updateCircuitIssue(options, issue, next, {
          close: next.state === "recovered",
          reopen: next.state === "holding",
        });
        issueBySignature.set(next.signature, updatedIssue);
        latestIssues.set(updatedIssue.number, updatedIssue);
        updated.push(next);
      }
    }
  }

  // One issue holds each circuit. Left active, an older copy would count as an open hold forever.
  for (const issue of latestIssues.values()) {
    const copy = parseCircuitMarker(issue.body);
    const canonical = issueBySignature.get(copy?.signature);
    if (!canonical || canonical.number === issue.number || !ACTIVE_CIRCUIT_STATES.includes(copy.state)) continue;
    const moved = {
      ...copy,
      state: "recovered",
      recoveredAt: options.checkedAt,
      recoveryReason: `circuit continues in #${canonical.number}`,
      thresholdCrossing: null,
    };
    await updateCircuitIssue(options, issue, moved, { close: true });
  }

  for (const [signatureId, issue] of issueBySignature.entries()) {
    const current = parseCircuitMarker(issue.body);
    if (!current) continue;
    const missingCanonicalLink = current.canonicalIssueNumber !== issue.number;
    const recoveredButOpen = current.state === "recovered" && issue.state !== "closed";
    if (!missingCanonicalLink && !recoveredButOpen) continue;
    const repaired = { ...current, canonicalIssueNumber: issue.number };
    const repairedIssue = await updateCircuitIssue(options, issue, repaired, { close: current.state === "recovered" });
    issueBySignature.set(signatureId, repairedIssue);
  }

  const circuits = [
    ...new Map(
      [...issueBySignature.values()].map((issue) => {
        const record = parseCircuitMarker(issue.body);
        return [record?.signature, record];
      }),
    ).values(),
  ].filter(Boolean);
  const record = buildReport(options, analyses, circuits, flakeEvidence);
  return { record, markdown: renderDeliveryFailureSignatureMarkdown(record) };
}

async function analyzeRun(options, run, recorded) {
  const workflow = run.name || options.sourceWorkflow;
  if (!isEligibleRun(options, workflow, run)) return [];
  if (workflow !== "Platform Deploy") {
    const jobs = (await fetchRunJobs(options, run.id)).slice(0, options.maxJobs ?? DEFAULT_MAX_JOBS);
    return [await analyzeAttempt(options, run, jobs, jobs.filter(isFailedJob))];
  }
  const latest = run.run_attempt ?? 1;
  // An attempt that is still running may not have filed its incident yet. The next pass reads it.
  const finished = run.conclusion ? latest : latest - 1;
  if (finished === 0) return [];
  const jobs = (await fetchDeployJobs(options, run.id)).filter((job) => attemptOf(job) <= finished);
  const failed = failedDeployJobs(jobs).filter(
    (job) => !recorded.has(failureKey({ runId: run.id, runAttempt: attemptOf(job), jobId: job.id })),
  );
  const analyses = [];
  for (let attempt = 1; attempt <= finished; attempt += 1) {
    const attemptFailures = failed.filter((job) => attemptOf(job) === attempt);
    const succeeded = attempt === latest && run.conclusion === "success";
    if (attemptFailures.length === 0 && !succeeded) continue;
    const attemptJobs = jobs.filter((job) => attemptOf(job) === attempt);
    // A partial rerun deploys the release that an earlier attempt resolved.
    if (!attemptJobs.some((job) => job.name === "Resolve Release")) {
      attemptJobs.push(...jobs.filter((job) => job.name === "Resolve Release" && attemptOf(job) < attempt).slice(-1));
    }
    const analysis = await analyzeAttempt(options, { ...run, run_attempt: attempt }, attemptJobs, attemptFailures);
    analyses.push(attempt === latest ? analysis : { ...analysis, successes: [] });
  }
  return analyses;
}

async function analyzeAttempt(options, run, jobs, failedJobs) {
  const workflow = run.name || options.sourceWorkflow;
  const deployScope = workflow === "Platform Deploy" ? platformDeployRunScope(run, jobs) : "full";
  const recovery = deployScope === "staging-only" ? stagingRecoveryEvidence(run, jobs) : null;
  const scopedJobs = deployScope === "full" ? jobs : recovery ? [recovery.job] : [];
  const jobLogs = new Map();
  const readJobLog = async (job) => {
    if (!jobLogs.has(job.id)) jobLogs.set(job.id, await fetchJobLog(options, job.id));
    return jobLogs.get(job.id);
  };
  const baseSha = workflow === "Platform PR" ? await mergeGroupBaseSha(options, run.head_sha) : run.head_sha;
  let candidateSha = deployScope === "staging-only" ? null : (run.head_sha ?? null);
  let releasedNothing = false;
  if (workflow === "Platform Deploy" && scopedJobs.length > 0) {
    const resolveJob = deployScope === "full" ? jobs.find((job) => job.name === "Resolve Release") : recovery?.resolver;
    // A marker-only run skips the resolver. It succeeds without a release, so it cannot recover a circuit.
    releasedNothing = resolveJob?.conclusion === "skipped";
    if (resolveJob?.conclusion === "success")
      candidateSha = releaseCommitFromLog(await readJobLog(resolveJob)) ?? candidateSha;
  } else if (workflow === "Platform Ephemeral Verification") {
    const verificationJob = jobs.find((job) => /Verify Release in Ephemeral Namespace/i.test(job.name ?? ""));
    if (verificationJob) candidateSha = releaseCommitFromLog(await readJobLog(verificationJob)) ?? candidateSha;
  }
  const observedAt = run.updated_at ?? run.run_started_at ?? run.created_at ?? options.checkedAt;
  const runUrl = run.html_url ?? `https://github.com/${options.repository}/actions/runs/${run.id}`;
  const failures = [];
  for (const job of scopedJobs.filter((candidate) => failedJobs.includes(candidate))) {
    const lane = laneForJob(workflow, job.name);
    const stepEnds = job.conclusion === "failure" ? ["failure"] : ["failure", "timed_out", "cancelled"];
    // Later failed steps are usually evidence uploads that fail because the first one did.
    const failedStep = (job.steps ?? []).find((step) => stepEnds.includes(step.conclusion));
    const log = failedStep ? await fetchFailedStepLog(options, job.id, failedStep) : "";
    const [extracted] = extractFailureSignatures(log, {
      lane,
      workflow,
      jobName: job.name,
      stepName: failedStep?.name,
      failedStepStartedAt: failedStep?.started_at,
      failedStepCompletedAt: failedStep?.completed_at,
      jobId: job.id,
    });
    failures.push({
      signature: extracted,
      occurrence: {
        runId: run.id,
        runAttempt: run.run_attempt ?? 1,
        observedAt: (workflow === "Platform Deploy" && job.completed_at) || observedAt,
        url: runUrl,
        baseSha,
        candidateSha,
        jobId: job.id,
      },
    });
  }
  const successJobs = workflow === "Platform Deploy" ? currentPlatformDeployJobs(run, scopedJobs) : scopedJobs;
  const jobsByLane = Map.groupBy(successJobs, (job) => laneForJob(workflow, job.name));
  const successfulLanes = new Set(
    [...jobsByLane.entries()]
      .filter(
        ([, laneJobs]) =>
          laneJobs.some((job) => job.conclusion === "success") &&
          laneJobs.every((job) => ["success", "skipped", "neutral"].includes(job.conclusion)),
      )
      .map(([lane]) => lane),
  );
  const hasSuccess = (workflow !== "Platform Deploy" && run.conclusion === "success") || successfulLanes.size > 0;
  return {
    runId: run.id,
    workflow,
    observedAt: failures.at(-1)?.occurrence.observedAt ?? observedAt,
    failures,
    successes:
      hasSuccess && !releasedNothing
        ? [
            {
              runId: run.id,
              runAttempt: run.run_attempt ?? 1,
              workflow,
              observedAt,
              candidateSha,
              lanes: [...successfulLanes],
              ...(recovery ? { stagingRecoveryOnly: true } : {}),
            },
          ]
        : [],
  };
}

async function evaluateDeliveryCircuitGuard(options) {
  const lanes = options.lanes.filter((lane) => DELIVERY_LANES.includes(lane));
  if (lanes.length === 0) throw new Error("At least one valid --lane is required for guard evaluation.");
  const issues = await fetchCircuitIssues(options);
  const circuits = [];
  for (const issue of issues) {
    const record = parseCircuitMarker(issue.body);
    if (
      !record ||
      !lanes.includes(record.lane) ||
      !["holding", "repairing"].includes(record.state) ||
      record.blocking === false
    ) {
      continue;
    }
    record.canonicalIssueNumber = issue.number;
    record.baseCovered = await circuitCoversBase(options, record, options.baseSha);
    circuits.push(record);
  }
  const covered = circuits.filter((record) => record.baseCovered !== false);
  const repair = lanes.includes("merge-group")
    ? await validateRepairPullRequest(options, circuits, options.candidateSha)
    : { valid: true, issueNumber: options.circuitIssueNumber, reason: options.circuitReason, actor: options.actor };
  const recoveryActor = repair.actor || options.actor;
  const actorAuthorized =
    covered.length === 0 || options.automatic ? false : await actorHasWritePermission(options, recoveryActor);
  const issueNumber = options.circuitIssueNumber ?? repair.issueNumber;
  const decision = evaluateCircuitGuardDecision({
    circuits,
    lanes,
    automatic: options.automatic,
    circuitIssueNumber: issueNumber,
    circuitReason: options.circuitReason || repair.reason,
    actorAuthorized,
    repairPrValid: repair.valid,
    repairPrNumber: repair.prNumber,
    candidateSha: options.candidateSha,
  });
  if (decision.decision === "escape" && options.mutate !== false) {
    const selectedIssue = issues.find((issue) => issue.number === issueNumber);
    const selected = parseCircuitMarker(selectedIssue?.body);
    if (selectedIssue && selected) {
      const repairing = {
        ...selected,
        state: "repairing",
        repairActor: recoveryActor,
        repairReason: boundedIdentifier(options.circuitReason || repair.reason),
        repairCandidateSha: options.candidateSha ?? null,
        repairPrNumber: repair.prNumber ?? selected.repairPrNumber ?? null,
        repairHeadSha: repair.headSha ?? selected.repairHeadSha ?? null,
        repairHeadShas: [...(selected.repairHeadShas ?? []), ...(repair.headSha ? [repair.headSha] : [])]
          .filter((sha, index, values) => values.indexOf(sha) === index)
          .slice(-20),
        repairAttempts: [
          ...(selected.repairAttempts ?? []),
          {
            candidateSha: options.candidateSha ?? null,
            headSha: repair.headSha ?? null,
            workflowRunId: options.workflowRunId ?? null,
            startedAt: options.checkedAt,
            actor: recoveryActor,
          },
        ].slice(-20),
        repairWorkflowRunId: options.workflowRunId ?? null,
        repairStartedAt:
          selected.state === "repairing" ? (selected.repairStartedAt ?? options.checkedAt) : options.checkedAt,
        ...(selected.state !== "repairing" ||
        (repair.headSha && selected.repairHeadSha && repair.headSha !== selected.repairHeadSha)
          ? { repairBatteryPassedAt: null, repairBatteryRunId: null, repairBatteryCandidateSha: null }
          : {}),
        canonicalIssueNumber: selectedIssue.number,
      };
      await updateCircuitIssue(options, selectedIssue, repairing, { reopen: true });
    }
  }
  const record = {
    schemaVersion: DELIVERY_FAILURE_SIGNATURE_VERSION,
    checkedAt: options.checkedAt,
    command: "guard",
    enforcement: options.enforcement,
    decision: decision.decision,
    reason: decision.reason,
    holds: decision.holds.map((hold) => ({
      issueNumber: hold.canonicalIssueNumber,
      lane: hold.lane,
      signature: hold.signature,
      state: hold.state,
    })),
  };
  return { record, markdown: renderGuardMarkdown(record), blocked: decision.decision === "block" };
}

async function validateRepairPullRequest(options, circuits, candidateSha) {
  if (!candidateSha) return { valid: false, issueNumber: null, reason: "", actor: null, prNumber: null };
  const candidates = await githubJson(options, `/commits/${candidateSha}/pulls?per_page=100`);
  const repairs = (Array.isArray(candidates) ? candidates : []).filter((pr) => {
    const labels = (pr.labels ?? []).map((label) => (typeof label === "string" ? label : label.name));
    return labels.includes("ci-circuit-repair") && /(?:^|\s)Repairs\s+#\d+\b/i.test(pr.body ?? "");
  });
  if (repairs.length !== 1)
    return { valid: false, issueNumber: null, reason: "", actor: null, prNumber: null, headSha: null };
  const match = repairs[0].body.match(/(?:^|\s)Repairs\s+#(\d+)\b/i);
  const issueNumber = Number(match?.[1]);
  const active = circuits.some(
    (record) => record.canonicalIssueNumber === issueNumber && ["holding", "repairing"].includes(record.state),
  );
  return {
    valid: active,
    issueNumber,
    reason: `Repair PR #${repairs[0].number} declares Repairs #${issueNumber}`,
    actor: repairs[0].user?.login ?? null,
    prNumber: repairs[0].number,
    headSha: repairs[0].head?.sha ?? null,
  };
}

async function pullRequestNumbersForCommit(options, candidateSha) {
  const candidates = await githubJson(options, `/commits/${candidateSha}/pulls?per_page=100`);
  return (Array.isArray(candidates) ? candidates : [])
    .map((candidate) => candidate.number)
    .filter((number) => Number.isInteger(number));
}

async function cachedPullRequestNumbers(options, candidateSha, cache) {
  if (!cache.has(candidateSha)) cache.set(candidateSha, pullRequestNumbersForCommit(options, candidateSha));
  return cache.get(candidateSha);
}

async function actorHasWritePermission(options, actor) {
  if (!actor) return false;
  const result = await githubJson(options, `/collaborators/${encodeURIComponent(actor)}/permission`);
  return ["admin", "maintain", "write"].includes(result?.permission);
}

async function circuitCoversBase(options, record, baseSha) {
  if (record.lane !== "merge-group") return true;
  if (!baseSha || !record.baseSha || record.baseSha === baseSha) return true;
  const comparison = await githubJson(
    options,
    `/compare/${encodeURIComponent(record.baseSha)}...${encodeURIComponent(baseSha)}`,
  );
  return ["ahead", "identical"].includes(comparison?.status);
}

async function fetchEligibleRuns(options) {
  const window = buildWindow(options.checkedAt, options.windowDays);
  const url = new URL(`${options.apiBaseUrl}/repos/${options.repository}/actions/runs`);
  url.searchParams.set("created", `${window.start}..${window.end}`);
  url.searchParams.set("per_page", "100");
  const runs = await fetchPaginated(options, url, (body) => body?.workflow_runs, options.maxRuns);
  return runs.filter((run) => isEligibleRun(options, run.name, run));
}

/**
 * Deploys whose failures can still matter to a circuit. Three later successful deploys would recover
 * any circuit an older failure opened. Deploys run one at a time, so start order is their order.
 * A cancelled, running or retried deploy can hide a failed stage, so only a first-try success is left out.
 * A run can succeed without deploying anything; a caller that has the jobs should pass `deployed`.
 */
export function unsettledDeployRuns(runs, deployed = () => true) {
  const startedAt = (run) => Date.parse(run.run_started_at ?? run.created_at);
  const successes = runs
    .filter((run) => run.conclusion === "success" && platformDeployRunScope(run, []) === "full" && deployed(run))
    .map(startedAt);
  return runs.filter(
    (run) =>
      (run.conclusion !== "success" || run.run_attempt > 1) &&
      successes.filter((success) => success > startedAt(run)).length < 3,
  );
}

function attemptOf(job) {
  return job.run_attempt ?? 1;
}

function isFailedJob(job) {
  if (["failure", "timed_out"].includes(job.conclusion)) return true;
  const ranFor = Date.parse(job.completed_at) - Date.parse(job.started_at);
  return job.conclusion === "cancelled" && ranFor >= DEPLOY_STAGE_LIMIT_MINUTES[job.name] * 60_000;
}

/**
 * Failed jobs from every attempt of one deploy run, except those a later attempt passed. A partial
 * rerun lists the jobs it keeps again under a new id and attempt; the unchanged start time shows it.
 */
export function failedDeployJobs(jobs) {
  return jobs.filter(
    (job) =>
      isFailedJob(job) &&
      !jobs.some(
        (other) =>
          other.name === job.name &&
          ((attemptOf(other) > attemptOf(job) && other.conclusion === "success") ||
            (attemptOf(other) < attemptOf(job) && job.started_at && other.started_at === job.started_at)),
      ),
  );
}

/**
 * Automatic deploys are dispatched with GITHUB_TOKEN, so GitHub sends no workflow_run event for
 * them. Every pass therefore reads the newest deploys itself.
 */
async function fetchRecentDeployRuns(options) {
  const url = new URL(
    `${options.apiBaseUrl}/repos/${options.repository}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs`,
  );
  url.searchParams.set("per_page", String(options.recentDeploys));
  return fetchPaginated(options, url, (body) => body?.workflow_runs, options.recentDeploys);
}

// Successes that a failure found in this pass, or an active circuit, has not counted yet.
function uncountedDeploySuccesses(deploys, records, analyses) {
  const failures = analyses.flatMap((analysis) => (analysis.workflow === "Platform Deploy" ? analysis.failures : []));
  const waiting = records.filter(
    (record) =>
      ACTIVE_CIRCUIT_STATES.includes(record.state) &&
      (["release-dispatch", "staging", "production"].includes(record.lane) || record.state === "repairing"),
  );
  return deploys.filter(
    (run) =>
      run.conclusion === "success" &&
      (failures.some(({ occurrence }) => Date.parse(run.updated_at) > Date.parse(occurrence.observedAt)) ||
        waiting.some(
          (record) =>
            !(Date.parse(run.updated_at) <= Date.parse(record.lastObservedAt)) &&
            !(record.successfulRunKeys ?? []).includes(`${run.id}:${run.run_attempt ?? 1}`),
        )),
  );
}

async function fetchDeployJobs(options, runId) {
  const url = new URL(`${options.apiBaseUrl}/repos/${options.repository}/actions/runs/${runId}/jobs`);
  url.searchParams.set("filter", "all");
  url.searchParams.set("per_page", "100");
  return fetchPaginated(options, url, (body) => body?.jobs, MAX_DEPLOY_JOBS);
}

// Any branch can carry a workflow with one of these names, so the name alone does not identify a run.
const ELIGIBLE_WORKFLOWS = new Map([
  ["Platform PR", { path: ".github/workflows/platform-pr.yml", event: "merge_group" }],
  ["Platform Deploy", { path: ".github/workflows/platform-production.yml", event: "workflow_dispatch" }],
  [
    "Platform Ephemeral Verification",
    { path: ".github/workflows/platform-ephemeral-verification.yml", event: "workflow_dispatch" },
  ],
]);

function isEligibleRun(options, workflow, run) {
  const expected = ELIGIBLE_WORKFLOWS.get(workflow);
  return (
    expected !== undefined &&
    run.path === expected.path &&
    run.event === expected.event &&
    run.head_repository?.full_name === options.repository
  );
}

export function laneForJob(workflow, jobName) {
  if (workflow === "Platform PR") return "merge-group";
  if (workflow === "Platform Ephemeral Verification") return "ephemeral-verification";
  if (/^(?:Deploy Staging|Record Staging Release Health)$/i.test(jobName ?? "")) return "staging";
  if (/^Deploy Production$/i.test(jobName ?? "")) return "production";
  return "release-dispatch";
}

async function mergeGroupBaseSha(options, headSha) {
  if (!headSha) return null;
  const commit = await githubJson(options, `/commits/${headSha}`);
  return commit?.parents?.[0]?.sha ?? headSha;
}

async function fetchRunJobs(options, runId) {
  const url = new URL(`${options.apiBaseUrl}/repos/${options.repository}/actions/runs/${runId}/jobs`);
  url.searchParams.set("filter", "latest");
  url.searchParams.set("per_page", "100");
  return fetchPaginated(options, url, (body) => body?.jobs, options.maxJobs);
}

async function fetchJobLog(options, jobId) {
  const maxBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  return requestJobLog(options, jobId, { Range: `bytes=0-${maxBytes - 1}` }, async (response) => {
    const log = (await readBoundedResponse(response, maxBytes)).toString("utf8");
    refuseHtmlPage(log);
    return log;
  });
}

// GitHub keeps no log for a job that never ran, and deletes old ones. That is an empty log, not a failed read.
function requestJobLog(options, jobId, headers, read) {
  return githubFetch(options, `/actions/jobs/${jobId}/logs`, { headers, allowStatuses: [404, 410] }, (response) =>
    [404, 410].includes(response.status) ? "" : read(response),
  );
}

function refuseHtmlPage(text) {
  if (/^\s*<(?:!doctype|html)\b/i.test(text)) throw new Error("GitHub returned an HTML page instead of a job log.");
}

async function fetchFailedStepLog(options, jobId, failedStep) {
  const window = failedStepWindow({
    failedStepStartedAt: failedStep?.started_at,
    failedStepCompletedAt: failedStep?.completed_at,
  });
  if (!window) return "";
  return requestJobLog(options, jobId, {}, (response) =>
    readTimestampWindow(response, window, options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES),
  );
}

// Workflows create every circuit, so a circuit is an issue by CIRCUIT_ISSUE_CREATOR and no other issue counts. Anyone
// can remove a label from an active hold; nobody can change its creator.
async function fetchCircuitIssues(options) {
  const url = new URL(`${options.apiBaseUrl}/repos/${options.repository}/issues`);
  url.searchParams.set("state", "all");
  // Creation order is fixed, so an issue updated during the read cannot move to a page already read.
  url.searchParams.set("sort", "created");
  url.searchParams.set("direction", "asc");
  url.searchParams.set("per_page", String(CIRCUIT_ISSUE_PAGE_SIZE));
  url.searchParams.set("creator", CIRCUIT_ISSUE_CREATOR);
  const issues = [];
  let page = url;
  for (let count = 1; page; count += 1) {
    if (count > CIRCUIT_ISSUE_PAGE_LIMIT) {
      throw new Error(`Circuit issues exceed ${CIRCUIT_ISSUE_PAGE_LIMIT} pages, so the scan cannot be complete.`);
    }
    const { values, next, linked } = await fetchPage(options, page, (body) => body);
    // Only the last page may be short, and a full page without any Link header does not say whether more follow.
    if (next ? values.length !== CIRCUIT_ISSUE_PAGE_SIZE : values.length >= CIRCUIT_ISSUE_PAGE_SIZE && !linked) {
      throw new Error(`Circuit issue page ${count} has ${values.length} issues, which contradicts its Link header.`);
    }
    issues.push(...values.filter((issue) => issue?.user?.login === CIRCUIT_ISSUE_CREATOR));
    page = next;
  }
  // GitHub answers an unknown creator with an empty list, which must not read as "no holds".
  if (issues.length === 0) {
    throw new Error(`GitHub returned no issue created by ${CIRCUIT_ISSUE_CREATOR}, so circuit holds are unknown.`);
  }
  return issues
    .filter(isCircuitIssue)
    .sort((left, right) => Date.parse(right.updated_at ?? 0) - Date.parse(left.updated_at ?? 0));
}

async function ensureRepairLabel(options) {
  if (options.mutate === false) return;
  const response = await githubFetch(options, "/labels/ci-circuit-repair", { allowStatuses: [404] });
  if (response.status !== 404) return;
  await githubJson(options, "/labels", {
    method: "POST",
    body: {
      name: "ci-circuit-repair",
      color: "B60205",
      description: "Authorized full-battery repair for one active delivery circuit",
    },
  });
}

async function upsertCircuitIssue(options, issue, record, { reopen }) {
  if (issue) return updateCircuitIssue(options, issue, record, { reopen });
  if (options.mutate === false) {
    return {
      number: record.canonicalIssueNumber ?? 0,
      title: circuitTitle(record),
      body: renderCircuitSummary(record),
    };
  }
  const created = await githubJson(options, "/issues", {
    method: "POST",
    body: {
      title: circuitTitle(record),
      body: renderCircuitSummary(record),
      type: "Bug",
      labels: ["kind:ops", "area:infrastructure", "priority:p1"],
    },
  }).catch((cause) => {
    const error = new Error("ISSUE_CREATION_FAILED: native Bug create request failed.", { cause });
    error.code = "ISSUE_CREATION_FAILED";
    throw error;
  });
  if (created?.type?.name !== "Bug" || created.type.is_enabled !== true) {
    const error = new Error("ISSUE_CREATION_TYPE_MISMATCH: expected enabled native Bug in create response.");
    error.code = "ISSUE_CREATION_TYPE_MISMATCH";
    throw error;
  }
  return created;
}

async function updateCircuitIssue(options, issue, record, { close = false, reopen = false } = {}) {
  const body = mergeCircuitSummary(issue.body, record);
  if (options.mutate === false) return { ...issue, body, state: close ? "closed" : reopen ? "open" : issue.state };
  return githubJson(options, `/issues/${issue.number}`, {
    method: "PATCH",
    body: {
      body,
      ...(close
        ? { state: "closed", state_reason: "completed" }
        : reopen && issue.state === "closed"
          ? { state: "open" }
          : {}),
    },
  });
}

function mergeCircuitSummary(body, record) {
  const summary = renderCircuitSummary(record);
  const current = String(body ?? "");
  if (SUMMARY_PATTERN.test(current)) return current.replace(SUMMARY_PATTERN, summary);
  return current.trim() ? `${current.trim()}\n\n${summary}` : summary;
}

function circuitTitle(record) {
  return `${CIRCUIT_TITLE_PREFIX} ${record.lane}: ${record.job} / ${record.step} [${record.signature.slice(0, 12)}]`;
}

function buildReport(options, analyses, circuits, flakeEvidence) {
  const holding = circuits.filter((record) => record.state === "holding").length;
  const repairing = circuits.filter((record) => record.state === "repairing").length;
  return {
    schemaVersion: DELIVERY_FAILURE_SIGNATURE_VERSION,
    checkedAt: options.checkedAt,
    mode: options.sourceRunId ? "event" : "reconciliation",
    repository: options.repository,
    sourceRunId: options.sourceRunId ?? null,
    counts: {
      evaluatedRuns: analyses.length,
      activeSignatures: circuits.filter((record) => ACTIVE_CIRCUIT_STATES.includes(record.state)).length,
      holding,
      repairing,
      flakeEvidence: flakeEvidence.length,
    },
    circuits,
    flakeEvidence,
  };
}

export function renderDeliveryFailureSignatureMarkdown(record) {
  const lines = [
    "## Delivery failure signatures",
    "",
    `- Mode: ${record.mode}`,
    `- Evaluated runs: ${record.counts.evaluatedRuns}`,
    `- Active signatures: ${record.counts.activeSignatures}; holding: ${record.counts.holding}; repairing: ${record.counts.repairing}`,
    `- Retry-pass flake evidence: ${record.counts.flakeEvidence}`,
    "",
  ];
  const active = record.circuits.filter((circuit) => ACTIVE_CIRCUIT_STATES.includes(circuit.state));
  if (active.length === 0) {
    lines.push("No active delivery failure circuits.");
    return lines.join("\n");
  }
  lines.push("| State | Lane | Signature | Occurrences | Issue |", "| --- | --- | --- | ---: | ---: |");
  for (const circuit of active) {
    lines.push(
      `| ${circuit.state} | ${circuit.lane} | \`${circuit.signature.slice(0, 12)}\` | ${circuit.occurrenceCount} | #${circuit.canonicalIssueNumber ?? "pending"} |`,
    );
  }
  return lines.join("\n");
}

export function renderMergeGroupFailureSignatureMarkdown(record) {
  return renderDeliveryFailureSignatureMarkdown(record);
}

function renderGuardMarkdown(record) {
  const lines = [
    "## Known Failure Guard",
    "",
    `- Decision: **${record.decision}**`,
    `- Enforcement: ${record.enforcement ? "enabled" : "advisory"}`,
    `- Reason: ${record.reason}`,
  ];
  for (const hold of record.holds) lines.push(`- Circuit: #${hold.issueNumber} (${hold.lane}, ${hold.state})`);
  return lines.join("\n");
}

export function buildWindow(checkedAt, windowDays = DEFAULT_WINDOW_DAYS) {
  const end = new Date(checkedAt);
  if (Number.isNaN(end.getTime())) throw new Error("checkedAt must be an ISO date.");
  const start = new Date(end.getTime() - Math.max(1, Math.floor(windowDays)) * 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

function extractTestIdentity(log) {
  const lines = String(log ?? "").split(/\r?\n/);
  const fileLine = lines.find((line) => testFileFromText(line));
  const testFile = testFileFromText(fileLine ?? "");
  const title =
    fileLine?.match(/[>›]\s+([^>›]+?)\s*$/)?.[1] ??
    lines.find((line) => /^\s*[×✖]\s+/.test(line))?.replace(/^\s*[×✖]\s+/, "");
  if (!testFile && !title) return null;
  const assertion = lines.find((line) => /(?:AssertionError|TypeError|expected\s+.+\s+to\s+)/i.test(line));
  return {
    testFile: testFile ?? "unknown-test-file",
    testTitle: boundedIdentifier(title ?? "unknown-test"),
    assertionShape: normalizeAssertion(assertion ?? "assertion failed"),
  };
}

function testFileFromText(line) {
  const match = String(line).match(/((?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?::\d+)?/i);
  return match ? normalizePath(match[1]) : null;
}

function normalizeAssertion(value) {
  const normalized = String(value).trim();
  const matcher = normalized.match(/\bto\s+.+$/i)?.[0] ?? normalized.replace(/^\w*Error:\s*/i, "");
  return boundedIdentifier(
    matcher
      .replace(/\b\d+(?:\.\d+)?\b/g, "<number>")
      .replace(/(['"])(?:\\.|(?!\1).)*\1/g, "<value>")
      .replace(/\{[^}]*\}|\[[^\]]*\]/g, "<value>"),
  );
}

function browserRecordKind(line) {
  const token = line.trimStart().split(/\s/, 1)[0];
  if (token === TIMING_RECORD_PREFIX.trimEnd()) return "timing";
  if (token === BROWSER_AUTHORITY_PREFIX.trimEnd()) return "authority";
  return null;
}

function collectBrowserEvidence(output, jobId) {
  const records = [];
  const lines = output.split("\n").map((line) => {
    const kind = browserRecordKind(line);
    if (!kind) return line;
    const timing = kind === "timing";
    const prefix = timing ? TIMING_RECORD_PREFIX : BROWSER_AUTHORITY_PREFIX;
    const record = parseBrowserRecord(line, prefix, timing ? 2048 : 512);
    const facts = timing ? browserTimingFacts(record, jobId) : browserAuthorityFacts(record);
    if (!facts) {
      records.push({ kind, invalidDigest: digest(redactDeployDiagnosticText(line.trim()), 64) });
      return `${prefix}<invalid record>`;
    }
    records.push({ kind, facts });
    return `${prefix}${JSON.stringify(facts)}`;
  });
  return { records, output: lines.join("\n") };
}

function parseBrowserRecord(line, prefix, maxLength) {
  if (!line.startsWith(prefix) || line.length > maxLength) return null;
  const payload = line.slice(prefix.length);
  try {
    const record = JSON.parse(payload);
    // Both producers emit compact JSON.stringify output. Round-tripping rejects duplicate members.
    return JSON.stringify(record) === payload ? record : null;
  } catch {
    return null;
  }
}

function browserTimingFacts(record, jobId) {
  if (
    !Number.isSafeInteger(jobId) ||
    jobId <= 0 ||
    !isValidTimingRecord(record) ||
    record.jobId !== String(jobId) ||
    Object.keys(record).join(" ") !==
      "runId runAttempt jobId headSha step startedAt endedAt elapsedMs phase source cache retryCount terminalOutcome"
  )
    return null;
  const { phase, source, cache, retryCount, terminalOutcome } = record;
  return { phase, source, cache, retryCount, terminalOutcome };
}

function browserAuthorityFacts(observation) {
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) return null;
  const { reason, observation: count, elapsedMs, jobCount, ...facts } = observation;
  if (
    !["authority-resolved", "pending-visibility"].includes(reason) ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 37 ||
    !Number.isSafeInteger(jobCount) ||
    jobCount < 0 ||
    jobCount > 100 ||
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs < 0
  ) {
    return null;
  }

  const base = { reason, observation: count, elapsedMs, jobCount, candidateCount: facts.candidateCount };
  let canonical;
  if (facts.candidateCount === 0 && reason === "pending-visibility") {
    canonical = base;
  } else if (facts.candidateCount === 1 && jobCount > 0) {
    const { status, runnerMatch, runnerPending } = facts;
    const runnerKnown = runnerMatch === true && runnerPending === false;
    const runnerUnassigned = runnerMatch === false && runnerPending === true;
    const resolved = status === "in_progress" && runnerKnown;
    const pending =
      (status === "queued" && runnerKnown) || ((status === "queued" || status === "in_progress") && runnerUnassigned);
    if (reason === "authority-resolved" ? !resolved : !pending) return null;
    canonical = {
      ...base,
      status,
      runMatch: true,
      attemptMatch: true,
      headMatch: true,
      runnerMatch,
      runnerPending,
      validJobId: true,
    };
  }
  if (!canonical || JSON.stringify(observation) !== JSON.stringify(canonical)) return null;
  const { elapsedMs: _elapsedMs, ...nonTimeFacts } = canonical;
  return nonTimeFacts;
}

function semanticFailureLine(log) {
  const line = String(log ?? "")
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .reverse()
    .find(
      (entry) =>
        entry &&
        !/^(?:##\[[^\]]+\]|::[a-z0-9_-]+(?: [^:]*)?::)/i.test(entry) &&
        !/\u001B\[[0-?]*[ -/]*[@-~]/.test(entry) &&
        !/^[\[\]{},]+$/.test(entry) &&
        !/^"(?:\\.|[^"\\])*"\s*:\s*[\[{]\s*,?$/.test(entry),
    );
  if (!line) return "unknown failure";
  if (/^"(?:\\.|[^"\\])*",?$/.test(line)) {
    try {
      return JSON.parse(line.replace(/,$/, ""));
    } catch {
      return line;
    }
  }
  return line;
}

function failedStepOutputFromLog(log, context) {
  const window = failedStepWindow(context);
  if (!window) return null;
  const preserveBrowserRecords = context.stepName === BROWSER_INSTALL_STEP;
  const candidates = [];
  let lastTimestamp = null;
  let candidate = null;
  for (const rawLine of String(log ?? "").split(/\r?\n/)) {
    const parsed = logLine(rawLine, lastTimestamp, preserveBrowserRecords);
    lastTimestamp = parsed.timestamp ?? lastTimestamp;
    if (!lastTimestamp || lastTimestamp < window.start || lastTimestamp >= window.end) continue;
    if (/^##\[group\]Run(?:\s|$)/i.test(parsed.message)) {
      candidate = { commandClosed: false, output: [] };
      continue;
    }
    if (!candidate) continue;
    if (!candidate.commandClosed) {
      if (/^##\[endgroup\]$/i.test(parsed.message)) candidate.commandClosed = true;
      continue;
    }
    if (
      /^##\[error\](?:Process completed with exit code|The operation was canceled|The action .* timed out)/i.test(
        parsed.message,
      )
    ) {
      candidates.push(candidate.output.join("\n"));
      candidate = null;
      continue;
    }
    candidate.output.push(parsed.message);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function failedStepWindow(context) {
  const start = Date.parse(context.failedStepStartedAt ?? "");
  const completed = Date.parse(context.failedStepCompletedAt ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(completed) || completed < start) return null;
  return { start, end: completed + 1000 };
}

function logLine(line, inheritedTimestamp = null, preserveBrowserRecords = false) {
  const match = String(line).match(/^(\d{4}-\d{2}-\d{2}T\S+Z)(\s+)(.*)$/);
  if (!match) return { timestamp: inheritedTimestamp, message: String(line) };
  const [, iso, separator, message] = match;
  const timestamp = Date.parse(iso);
  return {
    timestamp: Number.isFinite(timestamp) ? timestamp : inheritedTimestamp,
    // GitHub's single space separates the timestamp; further whitespace belongs to the wire record.
    message: preserveBrowserRecords && browserRecordKind(message) ? separator.replace(/^ /, "") + message : message,
  };
}

function releaseCommitFromLog(log) {
  return (
    String(log ?? "").match(/\bResolved release commit ([0-9a-f]{40})\b/i)?.[1] ??
    String(log ?? "").match(/\bVerifying release ([0-9a-f]{40})\b/i)?.[1] ??
    null
  );
}

async function fetchPaginated(options, initialUrl, select, limit = Number.POSITIVE_INFINITY) {
  const values = [];
  let url = initialUrl;
  while (url && values.length < limit) {
    const page = await fetchPage(options, url, select);
    values.push(...page.values);
    url = page.next;
  }
  return values.slice(0, limit);
}

async function fetchPage(options, url, select) {
  const { body, link } = await githubFetch(options, url, {}, async (response) => ({
    body: await response.json(),
    link: response.headers?.get?.("link"),
  }));
  const values = select(body);
  if (!Array.isArray(values)) throw new Error(`GitHub API returned a malformed page for ${url}.`);
  return { values, next: nextLink(link), linked: Boolean(link) };
}

async function githubJson(options, path, request = {}) {
  return githubFetch(options, path, request, (response) => (response.status === 204 ? null : response.json()));
}

// A read is tried once more after a 5xx answer or a body that cannot be read, such as an HTML error page. A write
// is never repeated, because GitHub may have applied it.
async function githubFetch(options, pathOrUrl, request = {}, read = (response) => response) {
  const isRead = (request.method ?? "GET") === "GET";
  for (let attempt = 0; ; attempt += 1) {
    const retry = isRead && attempt === 0;
    const response = await sendGithubRequest(options, pathOrUrl, request, retry);
    if (response) {
      try {
        return await read(response);
      } catch (error) {
        if (!retry) throw error;
      }
    }
    await delay(READ_RETRY_DELAY_MS);
  }
}

// Returns null for a 5xx answer that the caller will retry.
async function sendGithubRequest(options, pathOrUrl, request, retry) {
  const url = String(pathOrUrl).startsWith("http")
    ? String(pathOrUrl)
    : `${options.apiBaseUrl ?? "https://api.github.com"}/repos/${options.repository}${pathOrUrl}`;
  const response = await options.fetchImpl(url, {
    method: request.method ?? "GET",
    headers: {
      Accept: "application/vnd.github+json",
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      "X-GitHub-Api-Version": "2022-11-28",
      ...(request.headers ?? {}),
    },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  });
  if (retry && response.status >= 500) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.ok && !(request.allowStatuses ?? []).includes(response.status)) {
    throw new Error(`GitHub API request failed for ${url}: ${response.status}`);
  }
  const remainingHeader = response.headers?.get?.("x-ratelimit-remaining");
  const remaining = remainingHeader === null || remainingHeader === undefined ? null : Number(remainingHeader);
  if (Number.isFinite(remaining) && remaining < 20)
    throw new Error(`GitHub API rate limit is too low (${remaining} remaining).`);
  return response;
}

function nextLink(linkHeader) {
  const next = String(linkHeader ?? "")
    .split(",")
    .find((part) => part.includes('rel="next"'));
  if (!next) return null;
  const start = next.indexOf("<");
  const end = next.indexOf(">");
  if (start < 0 || end <= start) throw new Error("GitHub API returned an unreadable next page link.");
  return new URL(next.slice(start + 1, end));
}

function validateOptions(options) {
  if (!options.repository) throw new Error("GitHub repository is required.");
  if (typeof options.fetchImpl !== "function") throw new Error("A fetch implementation is required.");
}

function observationKey(entry) {
  return [entry.runId, entry.runAttempt, entry.jobId ?? "", entry.candidateSha ?? ""].join(":");
}

export function failureKey(entry) {
  return [entry.runId, entry.runAttempt, entry.jobId].join(":");
}

function normalizePath(value) {
  return String(value ?? "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .toLowerCase();
}

function rootCauseFingerprintFor(input) {
  const providerReason = normalizeFailureFingerprint(input.providerReason);
  const rootCauseSignature = String(input.rootCauseSignature ?? "")
    .normalize("NFKC")
    .replaceAll(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!providerReason && !rootCauseSignature) return null;
  return digest(JSON.stringify({ providerReason, rootCauseSignature }), 20);
}

function repairPrMatches(record, success) {
  return Number.isInteger(record.repairPrNumber) && (success.pullRequestNumbers ?? []).includes(record.repairPrNumber);
}

function isCircuitIssue(issue) {
  return (
    !issue.pull_request &&
    (parseCircuitMarker(issue.body) ||
      String(issue.title ?? "").startsWith(CIRCUIT_TITLE_PREFIX) ||
      String(issue.title ?? "").startsWith("Incident: Platform Deploy "))
  );
}

async function readTimestampWindow(response, window, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = Buffer.from(await response.arrayBuffer()).toString("utf8");
    refuseHtmlPage(text);
    return boundedTimestampWindow(text, window, maxBytes);
  }

  const decoder = new TextDecoder();
  const selected = [];
  let selectedBytes = 0;
  let pending = "";
  let lastTimestamp = null;
  let complete = false;
  let overflowed = false;
  const consumeLine = (line) => {
    const parsed = logLine(line, lastTimestamp);
    lastTimestamp = parsed.timestamp ?? lastTimestamp;
    if (!lastTimestamp || lastTimestamp < window.start) return;
    if (lastTimestamp >= window.end) {
      complete = true;
      return;
    }
    const rendered = `${line}\n`;
    selectedBytes += Buffer.byteLength(rendered);
    if (selectedBytes > maxBytes) {
      overflowed = true;
      return;
    }
    selected.push(rendered);
  };

  try {
    while (!complete && !overflowed) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      if (lastTimestamp === null) refuseHtmlPage(pending);
      let newline = pending.indexOf("\n");
      while (newline >= 0 && !complete && !overflowed) {
        consumeLine(pending.slice(0, newline).replace(/\r$/, ""));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (pending.length > maxBytes) {
        overflowed = true;
      }
    }
    if (!complete && !overflowed) {
      pending += decoder.decode();
      if (pending) consumeLine(pending.replace(/\r$/, ""));
    }
    if (complete || overflowed) await reader.cancel();
  } finally {
    reader.releaseLock?.();
  }
  return overflowed ? "" : selected.join("");
}

function boundedTimestampWindow(log, window, maxBytes) {
  const selected = [];
  let selectedBytes = 0;
  let lastTimestamp = null;
  for (const line of String(log ?? "").split(/\r?\n/)) {
    const parsed = logLine(line, lastTimestamp);
    lastTimestamp = parsed.timestamp ?? lastTimestamp;
    if (!lastTimestamp || lastTimestamp < window.start) continue;
    if (lastTimestamp >= window.end) break;
    const rendered = `${line}\n`;
    selectedBytes += Buffer.byteLength(rendered);
    if (selectedBytes > maxBytes) return "";
    selected.push(rendered);
  }
  return selected.join("");
}

async function readBoundedResponse(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.subarray(0, maxBytes);
  }

  const chunks = [];
  let received = 0;
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      const bounded = chunk.subarray(0, maxBytes - received);
      chunks.push(bounded);
      received += bounded.byteLength;
      if (bounded.byteLength < chunk.byteLength || received >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, received);
}

function boundedIdentifier(value) {
  return redactDeployDiagnosticText(String(value ?? "unknown"))
    .replaceAll(/\s+/g, " ")
    .replaceAll(/https?:\/\/[^\s)]+/gi, "<url>")
    .trim()
    .slice(0, 240);
}

function digest(value, length) {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function shortSha(value) {
  return value ? String(value).slice(0, 12) : "unknown";
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function optionalInteger(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseBoolean(value) {
  return /^(?:1|true|yes)$/i.test(String(value ?? ""));
}

async function writeOutputs(options, result) {
  if (options.outPath) {
    await mkdir(dirname(options.outPath), { recursive: true });
    await writeFile(options.outPath, `${JSON.stringify(result.record, null, 2)}\n`);
  }
  if (options.markdownOutPath) {
    await mkdir(dirname(options.markdownOutPath), { recursive: true });
    await writeFile(options.markdownOutPath, `${result.markdown}\n`);
  }
  if (options.githubSummaryPath) await appendFile(options.githubSummaryPath, `${result.markdown}\n`);
  if (options.githubOutputPath) {
    await appendFile(
      options.githubOutputPath,
      [
        `decision=${result.record.decision ?? "evaluated"}`,
        `blocked=${result.blocked ? "true" : "false"}`,
        `holding_count=${result.record.counts?.holding ?? result.record.holds?.length ?? 0}`,
        "",
      ].join("\n"),
    );
  }
}

export async function main(argv, env = process.env) {
  const options = parseMergeGroupFailureSignaturesArgs(argv, env);
  try {
    const result = await collectMergeGroupFailureSignatures(options);
    await writeOutputs(options, result);
    if (!options.githubSummaryPath) console.log(result.markdown);
    return result.blocked && options.enforcement ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    const advisory = !options.enforcement;
    if (advisory && options.githubSummaryPath) {
      await appendFile(
        options.githubSummaryPath,
        `## Delivery failure signatures\n\nAdvisory evaluation unavailable: ${message}\n`,
      );
    }
    return advisory && !["ISSUE_CREATION_TYPE_MISMATCH", "ISSUE_CREATION_FAILED"].includes(error?.code) ? 0 : 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
