#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  assertNoActiveHelmOperation,
  assertOciIndexPlatformManifestMembership,
  buildHelmHistoryArgs,
  buildHelmValuesArgs,
  captureKubernetesRollbackTarget,
  readGitHubProductionWriterCensus,
  readHelmOperationCensus,
  selectStableDeployedHelmSource,
} from "./platform-kubernetes-deployment.mjs";
import { apiLimit } from "./github-api-limit.mjs";
import { runReleaseLockCheck } from "./release-lock.mjs";
import { assertRegistryWritable as assertDigitalOceanRegistryWritable } from "./digitalocean-registry-gc-gate.mjs";

const execute = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const productionJobName = "Deploy Production";
const markerStepName = "Mark production release";
const transitionStepName = "Verify production Kubernetes deployment transition";
// The workflow mints this short-lived App token for publication only; the default token keeps every read.
export const publisherTokenVariable = "PRODUCTION_MARKER_PUSH_TOKEN";
const publisherAuthorityMissing = "production-marker-publisher-authority-missing";
const uploadStepName = "Upload production Kubernetes deployment transition";
const deployStepName = "Deploy production Kubernetes release";
const rollbackStepName = "Roll back production Kubernetes release";
// continue-on-error support step between the upload and the marker; a cancellation may land on it.
const markerTokenStepName = "Mint production marker push token";
const requiredSteps = [
  "Verify promoted platform runtime image",
  "Capture production rollback target",
  deployStepName,
  "Verify production DOKS live hosts and certificate",
  "Production post-deploy readiness gate",
  "Smoke check",
  "Stage 1 production canary",
  transitionStepName,
  uploadStepName,
];

function requireThat(condition, reason) {
  if (!condition) throw new Error(reason);
}

function instant(value) {
  requireThat(typeof value === "string" && /^\d{4}-\d\d-\d\dT.*Z$/.test(value), "invalid authority timestamp");
  const time = Date.parse(value);
  requireThat(Number.isFinite(time), "invalid authority timestamp");
  return time;
}

function step(job, name, conclusion) {
  const matches = job.steps?.filter((item) => item.name === name) ?? [];
  requireThat(matches.length === 1, `missing or duplicate authority step: ${name}`);
  const item = matches[0];
  requireThat(item.status === "completed" && item.conclusion === conclusion, `unverified authority step: ${name}`);
  if (conclusion !== "skipped") {
    requireThat(instant(item.started_at) >= instant(job.started_at), `step starts outside job: ${name}`);
    requireThat(instant(item.completed_at) >= instant(item.started_at), `invalid step interval: ${name}`);
    requireThat(instant(item.completed_at) <= instant(job.completed_at), `step ends outside job: ${name}`);
  }
  return item;
}

export function releaseMarkerIdentity(run, commit) {
  requireThat(sha.test(commit), "invalid release commit");
  requireThat(Number.isSafeInteger(run.id) && run.id > 0, "invalid release run identity");
  instant(run.created_at);
  return `release-${run.created_at.replace(/[-:TZ]/g, "")}-${commit.slice(0, 8)}-${run.id}`;
}

export function admitPriorProductionJob(job, identity) {
  requireThat(
    job.name === productionJobName && job.run_id === identity.runId && job.run_attempt === identity.attempt,
    "mismatched production job identity",
  );
  requireThat(
    Number.isSafeInteger(job.id) && job.id > 0 && job.head_sha === identity.workflowHead,
    "mismatched production job source",
  );
  requireThat(
    job.status === "completed" && ["failure", "cancelled"].includes(job.conclusion),
    "prior production job is not terminal failure or cancellation",
  );
  requireThat(instant(job.completed_at) >= instant(job.started_at), "invalid production job interval");
  if (job.conclusion === "cancelled") return admitCancelledProductionJob(job);
  const marker = step(job, markerStepName, "failure");
  for (const name of requiredSteps) {
    const verified = step(job, name, "success");
    requireThat(
      verified.number < marker.number && instant(verified.completed_at) <= instant(marker.started_at),
      `authority step did not precede marker: ${name}`,
    );
  }
  step(job, rollbackStepName, "skipped");
  requireThat(
    job.steps.filter((item) => !["success", "skipped"].includes(item.conclusion)).length === 1,
    "failure is not confined to marker publication",
  );
  return job;
}

/**
 * How GitHub reports a step that an interruption stopped or never reached. A runner that honours the cancellation
 * (a cancelled run, a job at its timeout, a job cancelled by hand) completes the running step as `cancelled` and
 * skips later steps without always(). A runner that stops answering leaves the running step `in_progress` and later
 * steps `pending`, without conclusions, and the job is ended as `cancelled` once its timeout and grace have passed.
 */
function interruptedStep(item) {
  return item.status === "completed"
    ? ["cancelled", "skipped"].includes(item.conclusion)
    : ["in_progress", "pending", "queued"].includes(item.status) && item.conclusion == null;
}

/**
 * A cancelled job is marker authority only when the interruption came after the whole post-cutover verification had
 * passed, so the only work it left undone is the publication itself. A job interrupted earlier served a release that
 * nothing proved; its marker stays where it is. Apart from the marker's token mint, every step before the publication
 * must be recorded complete, with the rollback skipped, so an unanswering runner's missing reports cannot hide one.
 */
function admitCancelledProductionJob(job) {
  const markers = job.steps?.filter((item) => item.name === markerStepName) ?? [];
  requireThat(markers.length === 1, `missing or duplicate authority step: ${markerStepName}`);
  const marker = markers[0];
  requireThat(interruptedStep(marker), `unverified authority step: ${markerStepName}`);
  // A step that never started has no interval; one that started must have started inside the job.
  const markerStart = marker.started_at == null ? null : instant(marker.started_at);
  if (markerStart !== null) {
    requireThat(
      markerStart >= instant(job.started_at) && markerStart <= instant(job.completed_at),
      `step starts outside job: ${markerStepName}`,
    );
  }
  const cutover = requiredSteps.indexOf(deployStepName);
  for (const [index, name] of requiredSteps.entries()) {
    const matches = job.steps?.filter((item) => item.name === name) ?? [];
    requireThat(matches.length === 1, `missing or duplicate authority step: ${name}`);
    if (index > cutover) {
      requireThat(
        matches[0].status === "completed" && matches[0].conclusion === "success",
        `post-cutover verification did not finish: ${name}`,
      );
    }
    const verified = step(job, name, "success");
    requireThat(verified.number < marker.number, `authority step did not precede marker: ${name}`);
    if (markerStart !== null) {
      requireThat(instant(verified.completed_at) <= markerStart, `authority step did not precede marker: ${name}`);
    }
  }
  step(job, rollbackStepName, "skipped");
  for (const item of job.steps) {
    if (item.status === "completed" && ["success", "skipped"].includes(item.conclusion)) continue;
    requireThat(interruptedStep(item), "cancelled source carries a failed or unreadable step");
    requireThat(
      item === marker || item.name === markerTokenStepName || item.number > marker.number,
      "interruption is not confined to marker publication",
    );
  }
  return job;
}

export function validateTransitionAuthority(transition, artifact, job, identity) {
  requireThat(
    artifact.expired === false &&
      artifact.workflow_run?.id === identity.runId &&
      artifact.workflow_run?.head_sha === identity.workflowHead,
    "unavailable or mismatched transition artifact",
  );
  const upload = step(job, uploadStepName, "success");
  const created = instant(artifact.created_at);
  // Artifact timestamps have second precision, while transition timestamps include milliseconds.
  requireThat(
    created >= instant(upload.started_at) && created <= instant(upload.completed_at),
    "transition artifact is outside the exact upload step",
  );
  const owner = transition.markerIdentity;
  requireThat(
    owner?.runId === identity.runId &&
      owner.attempt === job.run_attempt &&
      owner.jobId === job.id &&
      owner.commit === identity.commit &&
      owner.digest === identity.digest &&
      owner.tag === identity.tag &&
      sha.test(owner.productionCommit),
    "transition lacks exact retained marker identity",
  );
  requireThat(
    transition.schemaVersion === "platform-kubernetes-deployment-transition/v1" &&
      transition.release === identity.release &&
      transition.namespace === identity.namespace,
    "mismatched retained deployment transition",
  );
  const verification = step(job, transitionStepName, "success");
  // The end timestamp names the whole final second, not its first millisecond.
  requireThat(
    instant(transition.checkedAt) >= instant(verification.started_at) &&
      instant(transition.checkedAt) < instant(verification.completed_at) + 1_000,
    "transition timestamp is outside the exact verification step",
  );
  requireThat(
    Number.isSafeInteger(transition.resultingHeadRevision) &&
      transition.resultingHeadRevision === transition.capturedHeadRevision + 1,
    "invalid retained transition revision",
  );
  stableRecoveryHistory(transition.observedHistory, transition.resultingHeadRevision);
  return transition;
}

function normalizedHistory(history) {
  requireThat(Array.isArray(history) && history.length > 0, "missing Helm history");
  const normalized = history
    .map(({ revision, status, description }) => ({
      revision: Number(revision),
      status,
      description,
    }))
    .sort((a, b) => a.revision - b.revision);
  requireThat(
    normalized.every(
      (entry, i) =>
        Number.isSafeInteger(entry.revision) &&
        entry.revision > 0 &&
        typeof entry.status === "string" &&
        typeof entry.description === "string" &&
        (i === 0 || entry.revision > normalized[i - 1].revision),
    ),
    "malformed Helm history",
  );
  return normalized;
}

export function stableRecoveryHistory(history, revision) {
  const normalized = normalizedHistory(history);
  const { source, historyHead } = selectStableDeployedHelmSource(normalized);
  requireThat(
    source.revision === revision && historyHead.revision === revision,
    "recovery requires the retained transition revision as sole deployed history head",
  );
  requireThat(
    normalized.every((entry) => entry === source || ["superseded", "failed"].includes(entry.status)),
    "recovery refuses conflicting Helm history",
  );
  return normalized;
}

export function assertRegistryIdentity(raw, expectedDigest) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (digest === expectedDigest) return;
  assertOciIndexPlatformManifestMembership({
    index: JSON.parse(bytes.toString("utf8")),
    indexDigest: digest,
    manifestDigest: expectedDigest,
    platform: "linux/amd64",
  });
}

export function registryManifestBytes(output, digest) {
  requireThat(digestPattern.test(digest), "invalid registry manifest digest");
  const matches = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest;
  if (matches(output)) return output;
  // buildx's display newline is not part of the registry manifest. Never accept unbound transformed bytes.
  if (output.at(-1) === 10 && matches(output.subarray(0, -1))) return output.subarray(0, -1);
  throw new Error("registry manifest bytes do not hash to the authoritative digest");
}

// Diagnostics read only a failed child's exit shape: fixed codes and signals pick an enum, never their own value.
const spawnErrorCodes = new Set(["ENOENT", "EACCES", "EPERM"]);
const exitSignals = new Set(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGPIPE", "SIGABRT"]);
function subprocessOutcome(error) {
  if (error?.killed === true && error.signal === "SIGTERM" && error.code == null) return "timeout";
  if (exitSignals.has(error?.signal)) return "signal";
  if (Number.isSafeInteger(error?.code) && error.code > 0 && error.code < 256) return "exit-nonzero";
  if (spawnErrorCodes.has(error?.code)) return "spawn-error";
  return "unknown";
}

// git and GitHub push refusal formats, each matched within one stderr line. The workflow phrase is the server detail
// GitHub recorded for the November 2 refusal; the push stderr around it was not captured, so it is not anchored.
const pushRefusalSignatures = [
  [
    "workflow-update-permission",
    /refusing to allow a GitHub App to create or update workflow `[^`]+` without `workflows` permission/,
  ],
  ["ruleset-refusal", /^remote: error: GH013: Repository rule violations found for refs\/\S+$/],
  ["authentication-refusal", /^fatal: Authentication failed for '[^']*'$/],
  ["lease-conflict", /^ ! \[rejected\] +\S+ -> \S+ \(stale info\)$/],
  [
    "transport-timeout",
    /^(?:fatal: unable to access '[^']*': (?:Operation|Connection) timed out after \d+ milliseconds|error: RPC failed; curl 28 )/,
  ],
];

// Only the push's stderr is read, in memory; an unmatched or ambiguous refusal stays unknown and no text is kept.
function pushRefusalCause(error) {
  const stderr = typeof error?.stderr === "string" || Buffer.isBuffer(error?.stderr) ? error.stderr.toString() : "";
  const lines = stderr.split(/\r\n|[\r\n]/);
  const causes = pushRefusalSignatures
    .filter(([, signature]) => lines.some((line) => signature.test(line)))
    .map(([cause]) => cause);
  return causes.length === 1 ? causes[0] : "unknown";
}

// Module-private, so injected I/O cannot forge a suboperation; errors without an entry count as an atomic push.
const gitStepFailures = new WeakMap();

function attemptRecord() {
  return {
    registry: { state: "unknown", outcome: "not-run" },
    git: { origin: "not-run", cause: "none", outcome: "not-run", readback: "not-run" },
  };
}

// marker_attempts: one enum-only record per publication iteration, written only on failure.
function formatAttempts(attempts) {
  return attempts
    .map(
      ({ registry, git }, index) =>
        `${index + 1}:registry=${registry.state}/${registry.outcome},git=${git.origin}/${git.cause}/${git.outcome}/${git.readback}`,
    )
    .join(";");
}

// All effects are supplied at this boundary; tests never inherit provider credentials or execute provider tools.
export async function publishReleaseMarker(identity, io) {
  let production = "unknown";
  let operation = "read-refs";
  const attempts = [];
  try {
    const initial = await io.readRefs();
    production = initial.production;
    requireThat(production === identity.productionCommit || production === identity.commit, "production ref moved");
    const checkRefs = async (refs) => {
      requireThat(refs.production === production || refs.production === identity.commit, "production ref moved");
      if (refs.tag) requireThat(refs.tag.commit === identity.commit && refs.tag.annotated, "conflicting release tag");
      if (initial.tag) requireThat(refs.tag?.object === initial.tag.object, "release tag moved");
      requireThat(await io.isAncestor(refs.production, identity.commit), "production-marker-non-fast-forward");
    };
    await checkRefs(initial);
    operation = "registry-identity";
    let registry = await io.readRegistry();
    if (registry !== null) assertRegistryIdentity(registry, identity.digest);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const record = attemptRecord();
      attempts.push(record);
      operation = "fresh-state";
      await io.assertFresh();
      const refs = await io.readRefs();
      await checkRefs(refs);
      production = refs.production;
      operation = "registry-identity";
      registry = await io.readRegistry();
      if (registry === null) {
        operation = "registry-publication";
        if (io.assertRegistryWritable) await io.assertRegistryWritable();
        try {
          await io.publishRegistry();
          record.registry.outcome = "returned";
        } catch (error) {
          record.registry.outcome = subprocessOutcome(error);
          if (
            error?.code === "registry-gc-read-only" ||
            error?.registryGcGate?.rootCauseCode === "registry-gc-read-only"
          ) {
            throw error;
          }
          /* The authoritative read, not the response, decides. */
        }
        registry = await io.readRegistry();
        if (registry === null) {
          record.registry.state = "written-absent";
          continue;
        }
      }
      assertRegistryIdentity(registry, identity.digest);
      record.registry.state = record.registry.outcome === "not-run" ? "present" : "written-present";
      operation = "fresh-state";
      await io.assertFresh();
      const beforePush = await io.readRefs();
      await checkRefs(beforePush);
      production = beforePush.production;
      if (beforePush.tag && production === identity.commit) {
        return {
          marker_updated: "true",
          marker_mismatch: "false",
          production_marker_commit: production,
          marker_error: "",
          marker_phase: "complete",
          release_tag: identity.tag,
        };
      }
      operation = "atomic-git-publication";
      try {
        await io.publishGit(beforePush);
        Object.assign(record.git, { origin: "atomic-push", cause: "none", outcome: "returned" });
      } catch (error) {
        Object.assign(
          record.git,
          gitStepFailures.get(error) ?? { origin: "atomic-push", cause: "unknown", outcome: subprocessOutcome(error) },
        );
        // Missing publisher authority is a fixed refusal before the push, never an unknown result to retry.
        if (error?.code === publisherAuthorityMissing) throw error;
        /* A lost response may have committed both refs. */
      }
      operation = "read-after-publication";
      let after;
      try {
        after = await io.readRefs();
        await checkRefs(after);
      } catch (error) {
        // A failed read-back decides nothing about the push, so it names itself rather than the push.
        Object.assign(record.git, {
          origin: "authoritative-readback",
          cause: "unknown",
          outcome: subprocessOutcome(error),
          readback: "unknown",
        });
        throw error;
      }
      production = after.production;
      if (after.tag && production === identity.commit) {
        record.git.readback = "complete";
        operation = "registry-identity";
        // Reached in a record only when this final identity read refuses.
        record.registry.state = "unknown";
        assertRegistryIdentity(await io.readRegistry(), identity.digest);
        return {
          marker_updated: "true",
          marker_mismatch: "false",
          production_marker_commit: production,
          marker_error: "",
          marker_phase: "complete",
          release_tag: identity.tag,
        };
      }
      record.git.readback = "not-converged";
      operation = "atomic-git-publication";
    }
    throw new Error("publication result remains unknown after three attempts");
  } catch (error) {
    error.marker = {
      marker_updated: "false",
      marker_mismatch: "true",
      production_marker_commit: production,
      marker_error: error.message,
      marker_phase: "publication",
      marker_operation: operation,
      release_commit: identity.commit,
      release_tag: identity.tag,
      marker_attempts: formatAttempts(attempts),
    };
    throw error;
  }
}

async function command(program, args, options = {}) {
  return execute(program, args, { maxBuffer: 8 * 1024 * 1024, timeout: 120_000, windowsHide: true, ...options });
}

export async function readCompletePages(api, path, field) {
  const records = [];
  let total;
  for (let page = 1; page <= 10; page += 1) {
    const result = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    requireThat(
      Number.isSafeInteger(result.total_count) && result.total_count >= 0 && Array.isArray(result[field]),
      `malformed ${field} authority page`,
    );
    total ??= result.total_count;
    requireThat(total === result.total_count, `${field} authority changed during pagination`);
    records.push(...result[field]);
    requireThat(new Set(records.map((record) => record.id)).size === records.length, `duplicate ${field} authority`);
    if (records.length === total) return records;
    requireThat(records.length < total && result[field].length > 0, `incomplete ${field} authority`);
  }
  throw new Error(`${field} authority exceeded ten-page bound`);
}

// The push token is minted just before this script starts and lives for an hour. A wait that ends within 50 minutes
// leaves it ten for the checks and the push. A limit that is still used up by then fails the step.
const apiLimitWaitMs = 50 * 60_000;

export function markerApiLimit({ sleep = delay, now, log } = {}, runCommand = command) {
  let loginAgeMs = Infinity;
  return apiLimit({
    limitMs: apiLimitWaitMs,
    now,
    log,
    sleep: async (ms) => {
      await sleep(ms);
      loginAgeMs += ms;
      if (loginAgeMs < 30 * 60_000) return;
      // The job's registry login lives for an hour too. Without a new one the registry reads below decide.
      loginAgeMs = 0;
      await runCommand("doctl", ["registry", "login", "--expiry-seconds", "3600"]).catch(() => {});
    },
  });
}

// The delays sit between the three reads; no read follows the last failure.
const authorityReadBackoffMs = [1_000, 2_000];

// Only a failure class reaches diagnostics: upstream messages can quote header values or response bodies.
function transientAuthorityFailure(error) {
  if (error?.name === "TimeoutError") return "timeout";
  if (error?.name === "AbortError") return "aborted";
  if (error instanceof TypeError && ["fetch failed", "terminated"].includes(error.message)) {
    const code = error.cause?.code;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code)
      ? `transport error (${code})`
      : "transport error";
  }
  return null;
}

async function discardBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The status already decides; an unreadable body changes nothing.
  }
}

export function githubApi(
  env,
  {
    fetch: fetchImpl = globalThis.fetch,
    sleep = delay,
    log = (line) => console.error(line),
    limit = markerApiLimit({ sleep, log }),
  } = {},
) {
  requireThat(
    env.GITHUB_TOKEN && /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY),
    "missing GitHub authority credentials",
  );
  return async (path) => {
    const reads = authorityReadBackoffMs.length + 1;
    let failure;
    for (let read = 1; read <= reads; read += 1) {
      if (read > 1) {
        log(`GitHub authority read retry ${read}/${reads} after ${path} ${failure}`);
        await sleep(authorityReadBackoffMs[read - 2]);
      }
      let response;
      try {
        do {
          response = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${path}`, {
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${env.GITHUB_TOKEN}`,
              "X-GitHub-Api-Version": "2022-11-28",
            },
            signal: AbortSignal.timeout(30_000),
          });
        } while (await limit(response));
      } catch (error) {
        failure = transientAuthorityFailure(error);
        requireThat(failure, `GitHub authority read failed: ${path} request error`);
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        failure = `HTTP ${response.status}`;
        await discardBody(response);
        continue;
      }
      if (!response.ok) {
        await discardBody(response);
        throw new Error(`GitHub authority read failed: ${path} HTTP ${response.status}`);
      }
      try {
        return await response.json();
      } catch (error) {
        failure = transientAuthorityFailure(error);
        requireThat(failure, `GitHub authority read failed: ${path} malformed JSON`);
      }
    }
    throw new Error(`GitHub authority read failed after ${reads} reads: ${path} ${failure}`);
  };
}

export async function productionJob(api, runId, attempt) {
  const jobs = await readCompletePages(api, `actions/runs/${runId}/attempts/${attempt}/jobs`, "jobs");
  const matches = jobs.filter((job) => job.name === productionJobName);
  requireThat(matches.length === 1, "missing or duplicate production job");
  return matches[0];
}

export function admitExecutorRun(run, { runId, attempt }) {
  requireThat(
    run.id === runId &&
      run.path === ".github/workflows/platform-production.yml" &&
      run.event === "workflow_dispatch" &&
      run.head_branch === "main" &&
      run.run_attempt === attempt &&
      run.status === "in_progress",
    "unverified production workflow source",
  );
  return run;
}

// Publishing the marker names a release the rollback target of every later release. That is the promotion a production
// lock stops, so marker-only recovery takes no emergency bypass: the incident owner lifts the lock first.
export const markerOnlyLockRefusal =
  "production release lock refused source: marker-only recovery does not run under a production release lock. " +
  "Make Helm match the marker, or have the incident owner lift the lock and dispatch this first " +
  "(Production Marker Recovery in docs/runbooks/doks-platform-operations.md)";

export async function admitMarkerOnlyPolicy(sourceIdentity, env, { checkLock = runReleaseLockCheck } = {}) {
  const lock = await checkLock({
    environmentName: "production",
    releaseCommit: sourceIdentity.commit,
    releaseLocked: env.PRODUCTION_RELEASE_LOCKED ?? "false",
    lockReason: env.PRODUCTION_RELEASE_LOCK_REASON ?? "",
    lockReference: env.PRODUCTION_RELEASE_LOCK_REFERENCE ?? "",
    lockExitRoute: env.PRODUCTION_RELEASE_LOCK_EXIT_ROUTE ?? "",
    lockDeadline: env.PRODUCTION_RELEASE_LOCK_DEADLINE ?? "",
    emergencyBypass: "false",
    emergencyReference: "",
    githubRepository: env.GITHUB_REPOSITORY,
    githubToken: env.GITHUB_TOKEN,
  });
  requireThat(lock.deploymentAllowed === true && !lock.errors?.length, markerOnlyLockRefusal);
  return lock;
}

export async function readPriorAuthority(api, identity) {
  for (let previous = identity.attempt - 1; previous >= 1; previous -= 1) {
    const job = await productionJob(api, identity.runId, previous);
    requireThat(
      job.run_id === identity.runId && job.run_attempt === previous && job.head_sha === identity.workflowHead,
      "mismatched intervening production job",
    );
    if (job.steps?.some((item) => item.name === markerStepName && item.conclusion === "failure")) {
      return admitPriorProductionJob(job, { ...identity, attempt: previous });
    }
    // A cancelled attempt that completed its cutover is the deployment under repair: admit it exactly or refuse.
    if (
      job.conclusion === "cancelled" &&
      job.steps?.some((item) => item.name === deployStepName && item.conclusion === "success")
    ) {
      return admitPriorProductionJob(job, { ...identity, attempt: previous });
    }
    // An intervening capture refusal is safe; an intervening deployment is not.
    requireThat(job.status === "completed" && job.conclusion === "failure", "unverified intervening attempt");
    step(job, "Capture production rollback target", "failure");
    step(job, "Deploy production Kubernetes release", "skipped");
    step(job, "Roll back production Kubernetes release", "skipped");
  }
  throw new Error("no exact prior marker-failure authority");
}

export async function rejectInterveningSourceDeployment(api, identity) {
  for (let next = identity.attempt + 1; next <= identity.latestAttempt; next += 1) {
    const job = await productionJob(api, identity.runId, next);
    requireThat(job.head_sha === identity.workflowHead, "mismatched intervening source head");
    requireThat(job.status === "completed" && job.conclusion === "failure", "unverified intervening source attempt");
    requireThat(
      job.steps?.some((item) => item.name === markerStepName && item.conclusion === "failure") !== true,
      "duplicate source marker authority",
    );
    step(job, "Capture production rollback target", "failure");
    step(job, "Deploy production Kubernetes release", "skipped");
    step(job, "Roll back production Kubernetes release", "skipped");
  }
}

export async function admitMarkerSourceRun(api, runId, sourceAttempt) {
  const sourceRun = await api(`actions/runs/${runId}/attempts/${sourceAttempt}`);
  requireThat(
    sourceRun.id === runId &&
      sourceRun.path === ".github/workflows/platform-production.yml" &&
      sourceRun.event === "workflow_dispatch" &&
      sourceRun.run_attempt === sourceAttempt &&
      sourceRun.head_branch === "main" &&
      sourceRun.status === "completed" &&
      // A run whose production job was cancelled or timed out concludes `cancelled`; the job's steps decide admission.
      ["failure", "cancelled"].includes(sourceRun.conclusion),
    "unverified marker source workflow",
  );
  const latestRun = await api(`actions/runs/${runId}`);
  requireThat(
    latestRun.id === runId &&
      latestRun.status === "completed" &&
      latestRun.head_sha === sourceRun.head_sha &&
      Number.isSafeInteger(latestRun.run_attempt) &&
      latestRun.run_attempt >= sourceAttempt &&
      latestRun.run_attempt <= 10,
    "unverified marker source latest attempt",
  );
  return { sourceRun, latestRun };
}

export async function reconcileReleaseMarker(identity, io) {
  const refs = await io.readRefs();
  if (identity.attempt === 1 || refs.production === identity.commit) return;
  const history = normalizedHistory(await io.readHistory());
  const deployed = history.filter((entry) => entry.status === "deployed");
  // An aligned failed-rollback tail remains ordinary capture's responsibility, including its healing path.
  const values = await io.readValues(deployed.length === 1 ? deployed[0].revision : history.at(-1).revision);
  if (values.global?.image?.tag === refs.production) return;
  requireThat(values.global?.image?.tag === identity.commit, "different deployed release requires host reconciliation");
  const transition = await io.readAuthority();
  requireThat(
    transition.markerIdentity.productionCommit === refs.production,
    "production ref changed since admitted deployment",
  );
  const expectedHistory = stableRecoveryHistory(transition.observedHistory, transition.resultingHeadRevision);
  const assertFresh = async () => {
    await io.assertWriters();
    requireThat(
      JSON.stringify(stableRecoveryHistory(await io.readHistory(), transition.resultingHeadRevision)) ===
        JSON.stringify(expectedHistory),
      "Helm history changed since admitted deployment",
    );
    const captured = await io.capture();
    requireThat(
      JSON.stringify(captured.preDeployHistory) === JSON.stringify(expectedHistory),
      "Helm history moved during identity capture",
    );
    await io.assertWriters();
  };
  await publishReleaseMarker({ ...identity, productionCommit: refs.production }, { ...io, assertFresh });
}

/**
 * Reconcile a retained production deployment from a separate, exact source run.
 * The executor run is deliberately not treated as deployment authority: it only
 * supplies the current writer census and the exclusive recovery admission.
 */
export async function reconcileMarkerOnly(identity, io) {
  const refs = await io.readRefs();
  requireThat(sha.test(refs.production ?? ""), "production ref unavailable");
  requireThat(
    refs.production === identity.productionCommit || refs.production === identity.commit,
    "production ref does not match retained marker identity",
  );
  const history = normalizedHistory(await io.readHistory());
  const deployed = history.filter((entry) => entry.status === "deployed");
  const values = await io.readValues(deployed.length === 1 ? deployed[0].revision : history.at(-1).revision);
  requireThat(values.global?.image?.tag === identity.commit, "live Helm identity does not match source commit");
  const expectedHistory = stableRecoveryHistory(history, identity.resultingHeadRevision);
  const assertFresh = async () => {
    await io.assertWriters();
    requireThat(
      JSON.stringify(stableRecoveryHistory(await io.readHistory(), identity.resultingHeadRevision)) ===
        JSON.stringify(expectedHistory),
      "Helm history changed during marker-only recovery",
    );
    const captured = await io.capture();
    requireThat(
      JSON.stringify(captured.preDeployHistory) === JSON.stringify(expectedHistory),
      "Helm history moved during marker-only identity capture",
    );
    await io.assertWriters();
  };
  return publishReleaseMarker({ ...identity, productionCommit: refs.production }, { ...io, assertFresh });
}

async function writeMarkerSummary(identity, result, env, phase) {
  if (typeof env.GITHUB_STEP_SUMMARY !== "string" || env.GITHUB_STEP_SUMMARY.length === 0) return;
  const marker = result?.marker ?? {};
  const lines = [
    "### Production marker recovery",
    `- source_run_id: ${identity.runId}`,
    `- source_attempt: ${identity.attempt}`,
    `- source_job_id: ${identity.sourceJobId ?? "unknown"}`,
    `- source_job_conclusion: ${identity.sourceJobConclusion ?? "unknown"}`,
    `- source_commit: ${identity.commit}`,
    `- source_tag: ${identity.tag}`,
    `- production_marker_commit: ${result?.production_marker_commit ?? marker.production_marker_commit ?? "unknown"}`,
    `- phase: ${phase}`,
    `- marker_error: ${result?.marker_error ?? marker.marker_error ?? ""}`,
    "",
  ];
  await appendFile(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

async function readTransitionArtifact(api, env, identity, job) {
  const artifacts = await readCompletePages(api, `actions/runs/${identity.runId}/artifacts`, "artifacts");
  const upload = step(job, uploadStepName, "success");
  const candidates = artifacts.filter(
    (artifact) =>
      artifact.name === "production-kubernetes-deployment-transition" &&
      instant(artifact.created_at) >= instant(upload.started_at) &&
      instant(artifact.created_at) <= instant(upload.completed_at),
  );
  requireThat(candidates.length === 1, "missing or duplicate transition artifact in source upload interval");
  const artifact = await api(`actions/artifacts/${candidates[0].id}`);
  requireThat(
    artifact.id === candidates[0].id && artifact.name === candidates[0].name,
    "mismatched transition artifact metadata",
  );
  requireThat(artifact.expired === false, "transition artifact expired");
  const directory = await mkdtemp(join(tmpdir(), "production-marker-"));
  try {
    const archive = join(directory, "transition.zip");
    // gh handles the authenticated redirect without forwarding the token to arbitrary artifact hosts.
    const { stdout } = await command(
      "gh",
      ["api", `repos/${env.GITHUB_REPOSITORY}/actions/artifacts/${artifact.id}/zip`],
      { encoding: "buffer", env: { ...env, GH_TOKEN: env.GITHUB_TOKEN } },
    );
    await writeFile(archive, stdout);
    const listing = await command("unzip", ["-Z1", archive]);
    requireThat(
      listing.stdout.trim() === "production-kubernetes-deployment-transition.json",
      "unexpected transition archive members",
    );
    const extracted = await command("unzip", ["-p", archive, "production-kubernetes-deployment-transition.json"]);
    return validateTransitionAuthority(JSON.parse(extracted.stdout), artifact, job, identity);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readRetainedTransition(api, env, runId, job) {
  const artifacts = await readCompletePages(api, `actions/runs/${runId}/artifacts`, "artifacts");
  const upload = step(job, uploadStepName, "success");
  const candidates = artifacts.filter(
    (artifact) =>
      artifact.name === "production-kubernetes-deployment-transition" &&
      instant(artifact.created_at) >= instant(upload.started_at) &&
      instant(artifact.created_at) <= instant(upload.completed_at),
  );
  requireThat(candidates.length === 1, "missing or duplicate transition artifact in source upload interval");
  const artifact = await api(`actions/artifacts/${candidates[0].id}`);
  requireThat(
    artifact.id === candidates[0].id && artifact.name === candidates[0].name,
    "mismatched transition artifact metadata",
  );
  requireThat(artifact.expired === false, "transition artifact expired");
  const directory = await mkdtemp(join(tmpdir(), "production-marker-source-"));
  try {
    const archive = join(directory, "transition.zip");
    const { stdout } = await command(
      "gh",
      ["api", `repos/${env.GITHUB_REPOSITORY}/actions/artifacts/${artifact.id}/zip`],
      { encoding: "buffer", env: { ...env, GH_TOKEN: env.GITHUB_TOKEN } },
    );
    await writeFile(archive, stdout);
    const listing = await command("unzip", ["-Z1", archive]);
    requireThat(
      listing.stdout.trim() === "production-kubernetes-deployment-transition.json",
      "unexpected transition archive members",
    );
    const extracted = await command("unzip", ["-p", archive, "production-kubernetes-deployment-transition.json"]);
    return { artifact, transition: JSON.parse(extracted.stdout) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function readOnlySpawn(program, args, options, spawnImpl = spawn) {
  requireThat(
    (program === "helm" && (args[0] === "history" || (args[0] === "get" && args[1] === "values"))) ||
      (program === "kubectl" && args[0] === "get"),
    "marker reconciliation forbids Helm/Kubernetes mutation",
  );
  return spawnImpl(program, args, options);
}

async function readHistory(options) {
  const { stdout } = await command("helm", buildHelmHistoryArgs(options));
  return normalizedHistory(JSON.parse(stdout));
}

const namedConflictLimit = 5;

// One line, because it becomes marker_error in the step output and summary.
function conflictingWriterDetail(runs = []) {
  if (runs.length === 0) return "";
  const named = runs.slice(0, namedConflictLimit).map(({ id, status, reason }) => `run ${id} (${status}): ${reason}`);
  if (runs.length > named.length) named.push(`and ${runs.length - named.length} more`);
  return `: ${named.join("; ")}`;
}

export function assertExclusiveMarkerWriter(census, currentRunId) {
  requireThat(
    census.writerRuns.length === 1 &&
      String(census.writerRuns[0].id) === currentRunId &&
      census.writerRuns[0].name === "Platform Deploy" &&
      census.writerRuns[0].status === "in_progress",
    `active or conflicting production writer${conflictingWriterDetail(census.conflictingRuns)}`,
  );
}

// How long the pages of one census may take to read when GitHub's API limit holds them up.
const writerCensusAgeMs = 5 * 60_000;

/** The writer census, read again from the start when a wait for GitHub's API limit made its first pages old. */
export async function readMarkerWriters(env, limit, { fetch: fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  for (;;) {
    const startedAt = now();
    let old = false;
    const fetch = async (...request) => {
      for (;;) {
        const response = await fetchImpl(...request);
        if (!(await limit(response))) return response;
        old = now() - startedAt > writerCensusAgeMs;
        // The census refuses this answer, which ends it.
        if (old) return response;
      }
    };
    try {
      return await readGitHubProductionWriterCensus({ env, fetch });
    } catch (error) {
      if (!old) throw error;
    }
  }
}

async function assertWriters(env, options, limit) {
  assertExclusiveMarkerWriter(await readMarkerWriters(env, limit), env.GITHUB_RUN_ID);
  assertNoActiveHelmOperation(await readHelmOperationCensus({ ...options, spawn: readOnlySpawn }));
}

async function gitRefs(identity, runCommand = command) {
  // Fetch failure is unknown, never absence. Fetch into FETCH_HEAD avoids trusting stale tracking refs.
  await runCommand("git", ["fetch", "--no-tags", "origin", "refs/heads/production"]);
  const { stdout } = await runCommand("git", [
    "ls-remote",
    "origin",
    "refs/heads/production",
    `refs/tags/${identity.tag}`,
    `refs/tags/${identity.tag}^{}`,
  ]);
  const refs = new Map(
    stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [object, ref] = line.trim().split(/\s+/);
        requireThat(sha.test(object), "malformed remote ref");
        return [ref, object];
      }),
  );
  const production = refs.get("refs/heads/production");
  requireThat(sha.test(production ?? ""), "production ref unavailable");
  const object = refs.get(`refs/tags/${identity.tag}`);
  if (object) {
    await runCommand("git", ["fetch", "--no-tags", "origin", `refs/tags/${identity.tag}`]);
    requireThat(
      (await runCommand("git", ["rev-parse", "FETCH_HEAD"])).stdout.trim() === object,
      "release tag moved during fetch",
    );
  }
  return {
    production,
    tag: object
      ? {
          object,
          commit: refs.get(`refs/tags/${identity.tag}^{}`),
          annotated: refs.has(`refs/tags/${identity.tag}^{}`),
        }
      : null,
  };
}

// Read once and removed before any read or child process can inherit it.
export function takePublisherToken(env) {
  const token = env[publisherTokenVariable];
  delete env[publisherTokenVariable];
  return token;
}

/**
 * Builds the push child's environment. The empty value under checkout's URL-scoped key resets git's extra-header
 * list, so the App header is the only Authorization header; it travels in this environment, never argv, a URL or
 * persisted config. Later command-line config could append a second header, so it is not inherited.
 */
export function publisherPushEnv(env, token) {
  if (typeof token !== "string" || !/^\S+$/.test(token)) {
    const error = new Error("production marker publisher authority unavailable");
    error.code = publisherAuthorityMissing;
    throw error;
  }
  const key = `http.${new URL(env.GITHUB_SERVER_URL || "https://github.com").origin}/.extraheader`;
  const inherited = { ...env };
  delete inherited.GIT_CONFIG_PARAMETERS;
  return {
    ...inherited,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: key,
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

export function markerIo(identity, env, assertFresh, runCommand = command, publisherToken) {
  const image = `${identity.image}:${identity.tag}`;
  const registryUnavailable = (error) => {
    const stderr = typeof error.stderr === "string" || Buffer.isBuffer(error.stderr) ? error.stderr.toString() : "";
    const excerpt = stderr
      .split(/[\r\n]/, 1)[0]
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .slice(0, 300);
    return new Error(`registry identity unavailable${excerpt ? `: ${excerpt}` : ""}`);
  };
  const io = {
    readRefs: () => gitRefs(identity, runCommand),
    isAncestor: async (from, to) => {
      try {
        await runCommand("git", ["merge-base", "--is-ancestor", from, to]);
        return true;
      } catch (error) {
        if (error.code === 1) return false;
        throw error;
      }
    },
    readRegistry: async () => {
      let topDigest;
      try {
        topDigest = (
          await runCommand("docker", ["buildx", "imagetools", "inspect", image, "--format", "{{.Manifest.Digest}}"])
        ).stdout.trim();
      } catch (error) {
        const stderr = typeof error.stderr === "string" ? error.stderr : "";
        const line = stderr.replace(/\r?\n$/, "");
        const missingTag = /^ERROR: /i.test(line) && line.slice(7) === `${image}: not found`;
        if (error.code === 1 && !error.killed && !error.signal && (missingTag || /\bmanifest unknown\b/i.test(stderr)))
          return null;
        throw registryUnavailable(error);
      }
      try {
        requireThat(digestPattern.test(topDigest), "invalid registry tag digest");
        const raw = (
          await runCommand("docker", ["buildx", "imagetools", "inspect", `${identity.image}@${topDigest}`, "--raw"], {
            encoding: "buffer",
          })
        ).stdout;
        return registryManifestBytes(raw, topDigest);
      } catch (error) {
        throw registryUnavailable(error);
      }
    },
    publishRegistry: () =>
      runCommand("docker", ["buildx", "imagetools", "create", "--tag", image, `${identity.image}@${identity.digest}`]),
    assertFresh,
    publishGit: async (refs) => {
      // The last suboperation started names a failure; only the push's own stderr may pick a cause.
      let current = { origin: "atomic-push", outcome: "not-run" };
      const suboperation = async (origin, ...gitCommand) => {
        current = { origin, outcome: "not-run" };
        try {
          const result = await runCommand("git", ...gitCommand);
          current.outcome = "returned";
          return result;
        } catch (error) {
          current.outcome = subprocessOutcome(error);
          throw error;
        }
      };
      try {
        const pushEnv = publisherPushEnv(env, publisherToken);
        let tagSource = refs.tag?.object;
        if (!tagSource) {
          const localRef = `refs/tags/${identity.tag}`;
          let local;
          try {
            local = (await suboperation("local-tag-read", ["rev-parse", "--verify", localRef])).stdout.trim();
          } catch (error) {
            requireThat(error.code === 128, "local release tag read failed");
          }
          if (local) {
            requireThat(
              (await suboperation("local-tag-verify", ["cat-file", "-t", local])).stdout.trim() === "tag" &&
                (await suboperation("local-tag-verify", ["rev-parse", `${localRef}^{commit}`])).stdout.trim() ===
                  identity.commit,
              "conflicting local release tag",
            );
          } else {
            await suboperation(
              "local-tag-create",
              [
                "-c",
                "user.name=github-actions[bot]",
                "-c",
                "user.email=41898282+github-actions[bot]@users.noreply.github.com",
                "tag",
                "-a",
                identity.tag,
                identity.commit,
                "-m",
                `Production release ${identity.tag}`,
              ],
              { env: { ...env, GIT_COMMITTER_DATE: identity.createdAt } },
            );
          }
          tagSource = (await suboperation("local-tag-read", ["rev-parse", localRef])).stdout.trim();
        }
        // The explicit lease is a compare-and-swap guard, never permission for a non-fast-forward update.
        await suboperation("ancestry", ["merge-base", "--is-ancestor", refs.production, identity.commit]);
        await suboperation(
          "atomic-push",
          [
            "push",
            "--atomic",
            `--force-with-lease=refs/heads/production:${refs.production}`,
            `--force-with-lease=refs/tags/${identity.tag}:${refs.tag?.object ?? ""}`,
            "origin",
            `${tagSource}:refs/tags/${identity.tag}`,
            `${identity.commit}:refs/heads/production`,
          ],
          { env: pushEnv },
        );
      } catch (error) {
        if (Object(error) === error) {
          gitStepFailures.set(
            error,
            error.code === publisherAuthorityMissing
              ? { origin: "atomic-push", cause: "authentication-refusal", outcome: "not-run" }
              : { ...current, cause: current.origin === "atomic-push" ? pushRefusalCause(error) : "unknown" },
          );
        }
        throw error;
      }
    },
  };
  io.assertRegistryWritable = async () => {
    const registryToken = env.DIGITALOCEAN_ACCESS_TOKEN;
    if (!registryToken) {
      const result = {
        schemaVersion: "digitalocean-registry-gc-gate/v1",
        repository: identity.image.split("/")[1],
        result: "refused",
        reason: "missing-registry-credential",
        detail: "scoped DigitalOcean registry credential is unavailable",
        active: false,
        rootCauseCode: "unknown",
      };
      if (env.REGISTRY_GC_GATE_OUT) {
        await writeFile(env.REGISTRY_GC_GATE_OUT, `${JSON.stringify(result, null, 2)}\n`);
      }
      const error = new Error(`Registry mutation refused (${result.rootCauseCode}): ${result.reason}`);
      error.code = result.rootCauseCode;
      error.registryGcGate = result;
      throw error;
    }
    const result = await assertDigitalOceanRegistryWritable(identity.image.split("/")[1], {
      commandOutput: async (program, args) =>
        (
          await runCommand(program, args, {
            env: { ...env, DIGITALOCEAN_ACCESS_TOKEN: registryToken },
          })
        ).stdout,
    });
    if (env.REGISTRY_GC_GATE_OUT) {
      await writeFile(env.REGISTRY_GC_GATE_OUT, `${JSON.stringify(result, null, 2)}\n`);
    }
    if (result.result !== "writable") {
      const error = new Error(`Registry mutation refused (${result.rootCauseCode || "unknown"}): ${result.reason}`);
      error.code = result.rootCauseCode || "registry-gc-gate-unknown";
      error.registryGcGate = result;
      throw error;
    }
  };
  return io;
}

// The authority reader is the only injected boundary; every other effect stays the production adapter.
export async function main(action, env, authorityRead = {}) {
  const publisherToken = takePublisherToken(env);
  let identity;
  let knownProduction = "unknown";
  try {
    const limit = markerApiLimit(authorityRead);
    const api = githubApi(env, { ...authorityRead, limit });
    const runId = Number(env.GITHUB_RUN_ID);
    const attempt = Number(env.GITHUB_RUN_ATTEMPT);
    requireThat(
      Number.isSafeInteger(attempt) && attempt > 0 && attempt <= 10,
      "retry attempt exceeds bounded authority window",
    );
    const run = await api(`actions/runs/${runId}`);
    admitExecutorRun(run, { runId, attempt });
    const markerOnly = action === "marker-only";
    const initialCommit = markerOnly ? "unknown" : env.RELEASE_COMMIT;
    const initialDigest = markerOnly ? `sha256:${"0".repeat(64)}` : env.RELEASE_IMAGE_DIGEST;
    const initialImage = env.RELEASE_IMAGE;
    identity = {
      runId,
      attempt,
      workflowHead: run.head_sha,
      commit: initialCommit,
      digest: initialDigest,
      image: initialImage?.replace(/:[^/:]+$/, ""),
      release: env.CHASE_SETS_HELM_RELEASE,
      namespace: env.CHASE_SETS_KUBERNETES_NAMESPACE,
      tag: markerOnly ? "unknown" : releaseMarkerIdentity(run, env.RELEASE_COMMIT),
      createdAt: run.created_at,
    };
    requireThat(
      digestPattern.test(identity.digest) &&
        /^registry\.digitalocean\.com\/[a-z0-9-]+\/chase-sets-platform$/.test(identity.image),
      "invalid release image identity",
    );
    const options = { release: identity.release, namespace: identity.namespace };
    const transitionPath = "artifacts/release-health/production-kubernetes-deployment-transition.json";
    if (action === "marker-only") {
      requireThat(
        env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF_NAME === "main",
        "marker-only recovery requires main workflow_dispatch",
      );
      requireThat(env.RECONCILE_MARKER_ONLY === "true", "marker-only recovery input is not enabled");
      const sourceRunId = Number(env.MARKER_SOURCE_RUN_ID);
      const sourceAttempt = Number(env.MARKER_SOURCE_ATTEMPT);
      requireThat(Number.isSafeInteger(sourceRunId) && sourceRunId > 0, "invalid marker source run");
      requireThat(
        Number.isSafeInteger(sourceAttempt) && sourceAttempt > 0 && sourceAttempt <= 10,
        "invalid marker source attempt",
      );
      requireThat(
        typeof env.MARKER_RECOVERY_REASON === "string" && env.MARKER_RECOVERY_REASON.trim().length > 0,
        "marker recovery reason is required",
      );
      const { sourceRun, latestRun } = await admitMarkerSourceRun(api, sourceRunId, sourceAttempt);
      const sourceJob = await productionJob(api, sourceRunId, sourceAttempt);
      identity = {
        ...identity,
        runId: sourceRunId,
        attempt: sourceAttempt,
        workflowHead: sourceRun.head_sha,
        sourceJobId: sourceJob.id,
        sourceJobConclusion: sourceJob.conclusion,
      };
      // Step evidence decides first, so an interrupted verification is named before any artifact is read.
      admitPriorProductionJob(sourceJob, identity);
      const retained = await readRetainedTransition(api, env, sourceRunId, sourceJob);
      const marker = retained.transition.markerIdentity;
      requireThat(
        marker?.runId === sourceRunId &&
          marker.attempt === sourceAttempt &&
          marker.jobId === sourceJob.id &&
          sha.test(marker.commit) &&
          digestPattern.test(marker.digest) &&
          sha.test(marker.productionCommit) &&
          typeof marker.tag === "string" &&
          marker.tag === releaseMarkerIdentity(sourceRun, marker.commit),
        "source transition lacks exact marker identity",
      );
      const sourceIdentity = {
        runId: sourceRunId,
        attempt: sourceAttempt,
        workflowHead: sourceRun.head_sha,
        commit: marker.commit,
        digest: marker.digest,
        image: identity.image,
        release: identity.release,
        namespace: identity.namespace,
        tag: marker.tag,
        productionCommit: marker.productionCommit,
        resultingHeadRevision: retained.transition.resultingHeadRevision,
        createdAt: sourceRun.created_at,
        latestAttempt: latestRun.run_attempt,
        sourceJobId: sourceJob.id,
        sourceJobConclusion: sourceJob.conclusion,
      };
      identity = sourceIdentity;
      admitPriorProductionJob(sourceJob, sourceIdentity);
      await rejectInterveningSourceDeployment(api, sourceIdentity);
      validateTransitionAuthority(retained.transition, retained.artifact, sourceJob, sourceIdentity);
      await admitMarkerOnlyPolicy(sourceIdentity, env);
      const assertFresh = () => assertWriters(env, options, limit);
      const result = await reconcileMarkerOnly(sourceIdentity, {
        ...markerIo(sourceIdentity, env, assertFresh, command, publisherToken),
        readHistory: () => readHistory(options),
        readValues: async (revision) =>
          JSON.parse((await command("helm", buildHelmValuesArgs({ ...options, revision }))).stdout),
        assertWriters: assertFresh,
        capture: () =>
          captureKubernetesRollbackTarget({
            ...options,
            registryName: sourceIdentity.image.split("/")[1],
            repository: "chase-sets-platform",
            tag: sourceIdentity.commit,
            digest: sourceIdentity.digest,
            lastKnownGoodCommit: sourceIdentity.commit,
            releaseTag: sourceIdentity.tag,
            spawn: readOnlySpawn,
          }),
      });
      await writeMarkerSummary(sourceIdentity, result, env, "complete");
      return;
    }
    if (action === "retain-identity") {
      const job = await productionJob(api, runId, attempt);
      requireThat(
        job.status === "in_progress" &&
          job.run_attempt === attempt &&
          job.run_id === runId &&
          job.head_sha === run.head_sha,
        "current production job identity unavailable",
      );
      const transition = JSON.parse(await readFile(transitionPath, "utf8"));
      const target = JSON.parse(await readFile("artifacts/release-health/production-rollback-target.json", "utf8"));
      requireThat(sha.test(target.lastKnownGoodCommit), "rollback marker identity unavailable");
      transition.markerIdentity = {
        runId,
        attempt,
        jobId: job.id,
        commit: identity.commit,
        digest: identity.digest,
        tag: identity.tag,
        productionCommit: target.lastKnownGoodCommit,
      };
      await writeFile(transitionPath, `${JSON.stringify(transition, null, 2)}\n`);
      return;
    }
    const refs = await gitRefs(identity);
    knownProduction = refs.production;
    identity.productionCommit = refs.production;
    const assertFresh = () => assertWriters(env, options, limit);
    if (action === "reconcile") {
      await reconcileReleaseMarker(identity, {
        ...markerIo(identity, env, assertFresh, command, publisherToken),
        readHistory: () => readHistory(options),
        readValues: async (revision) =>
          JSON.parse((await command("helm", buildHelmValuesArgs({ ...options, revision }))).stdout),
        readAuthority: async () => readTransitionArtifact(api, env, identity, await readPriorAuthority(api, identity)),
        assertWriters: assertFresh,
        capture: () =>
          captureKubernetesRollbackTarget({
            ...options,
            registryName: identity.image.split("/")[1],
            repository: "chase-sets-platform",
            tag: identity.commit,
            digest: identity.digest,
            lastKnownGoodCommit: identity.commit,
            releaseTag: identity.tag,
            spawn: readOnlySpawn,
          }),
      });
      return;
    } else {
      requireThat(action === "publish", "unknown production marker action");
      const transition = JSON.parse(await readFile(transitionPath, "utf8"));
      requireThat(
        transition.markerIdentity?.attempt === attempt &&
          transition.markerIdentity?.runId === runId &&
          transition.markerIdentity?.commit === identity.commit &&
          transition.markerIdentity?.digest === identity.digest,
        "current retained marker identity mismatch",
      );
      identity.productionCommit = transition.markerIdentity.productionCommit;
    }
    const result = await publishReleaseMarker(identity, markerIo(identity, env, assertFresh, command, publisherToken));
    // Recovery repairs refs only. Only the normal, freshly verified producer can claim promotion.
    if (action === "publish") await output(result, env);
  } catch (error) {
    error.marker ??= {
      marker_updated: "false",
      marker_mismatch: "true",
      marker_phase: action,
      marker_operation: "admission",
      release_commit: identity?.commit ?? env.RELEASE_COMMIT ?? "unknown",
      release_tag: identity?.tag ?? "unknown",
      production_marker_commit: knownProduction,
      marker_error: error.message,
    };
    if (identity?.sourceJobId) {
      try {
        await writeMarkerSummary(identity, { marker: error.marker }, env, "refused");
      } catch {
        // Preserve the original refusal when the runner summary is unavailable.
      }
    }
    throw error;
  }
}

// The CLI's only serializer for marker fields, exported so its exact bytes are testable without running the CLI.
export async function output(fields, env) {
  const lines = Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value).replace(/[\r\n]/g, " ")}`)
    .join("\n");
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `${lines}\n`);
  if (env.GITHUB_STEP_SUMMARY)
    await appendFile(env.GITHUB_STEP_SUMMARY, `## Production release marker\n\n\`\`\`text\n${lines}\n\`\`\`\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv[2], process.env).catch(async (error) => {
    await output(
      error.marker ?? {
        marker_updated: "false",
        marker_mismatch: "true",
        marker_phase: process.argv[2],
        marker_operation: "admission",
        release_commit: process.env.RELEASE_COMMIT ?? "unknown",
        production_marker_commit: "unknown",
        marker_error: error.message,
      },
      process.env,
    );
    console.error(error.message);
    process.exitCode = 1;
  });
}
