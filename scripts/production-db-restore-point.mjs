#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isCommitSha, readEnv, readOption, readRepeatedOptions } from "./lib/cli-options.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";
import {
  DEFAULT_MIN_AGE_HOURS,
  DEFAULT_RESTORE_POINT_PREFIX,
  SECOND_RESTORE_POINT_SUFFIX,
  listDatabaseClusters,
  selectRestorePointCleanupCandidates,
} from "./production-db-restore-point-cleanup.mjs";

const execFile = promisify(execFileCallback);

export const PRODUCTION_DB_RESTORE_POINT_VERSION = "production-db-restore-point/v1";
export const DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS = 75 * 60 * 1000;
export const DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_POLL_INTERVAL_MS = 30 * 1000;
// Also the most that may be asked for. A deploy job can need the fork it reused for up to three hours, and the cleanup
// deletes forks at DEFAULT_MIN_AGE_HOURS. Two hours leaves the job its full time and an operator an hour to hold the fork.
export const DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS = 2;

const HELM_HISTORY_TIMEOUT_MS = 60 * 1000;
const DATABASE_AVAILABLE_STATUSES = new Set(["online"]);
const DATABASE_FAILURE_STATUSES = new Set(["error", "errored", "failed"]);
const SAFE_DATABASE_SUMMARY_FORMAT = "ID,Name,Status,Created";
const FORK_LOOKUP_WINDOW_MS = 2 * 60 * 1000;
const FORK_LOOKUP_INTERVAL_MS = 10 * 1000;
// doctl makes up to 5 retries per API request. Its waits between them are at most 30 s each, so at most 150 s. A fork is
// two requests, a read of the source and the create, so waiting can take 5 minutes. The limit is twice that, which
// leaves about 25 s for each of the 12 tries. doctl itself sets no limit on a try.
const FORK_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
// One request, whose waits normally add up to 31 s (1, 2, 4, 8 and 16).
const DATABASE_READ_TIMEOUT_MS = 60 * 1000;
const MAX_CONSECUTIVE_STATUS_READ_FAILURES = 10;
const RESTORE_POINT_CLEANUP_WORKFLOW = ".github/workflows/platform-production-restore-point-cleanup.yml";
const RESTORE_POINT_CLEANUP_HELPER =
  "node ./scripts/production-db-restore-point-cleanup.mjs --out artifacts/release-health/production-db-restore-point-cleanup.json";

export function parseProductionDbRestorePointArgs(argv, env = process.env) {
  return {
    outPath: readOption(argv, "--out") ?? readEnv("PRODUCTION_DB_RESTORE_POINT_OUT", env),
    githubOutputPath: readOption(argv, "--github-output") ?? readEnv("GITHUB_OUTPUT", env),
    sourceClusterId: readOption(argv, "--source-cluster-id") ?? readEnv("PRODUCTION_DATABASE_CLUSTER_ID", env),
    releaseCommit: readOption(argv, "--release-commit") ?? readEnv("RELEASE_COMMIT", env),
    preMigrateStateKey:
      readOption(argv, "--pre-migrate-state-key") ??
      readEnv("PRODUCTION_DB_RESTORE_POINT_PRE_MIGRATE_STATE_KEY", env) ??
      readEnv("PRODUCTION_DB_RESTORE_POINT_STATE_KEY", env),
    productionMarkerCommit: readOption(argv, "--production-marker-commit") ?? readEnv("PRODUCTION_MARKER_COMMIT", env),
    helmRelease: readOption(argv, "--helm-release") ?? readEnv("CHASE_SETS_HELM_RELEASE", env),
    helmNamespace: readOption(argv, "--helm-namespace") ?? readEnv("CHASE_SETS_KUBERNETES_NAMESPACE", env),
    workflowRunId: readOption(argv, "--workflow-run-id") ?? readEnv("GITHUB_RUN_ID", env),
    workflowRunAttempt: readOption(argv, "--workflow-run-attempt") ?? readEnv("GITHUB_RUN_ATTEMPT", env),
    releaseMode: readOption(argv, "--release-mode") ?? readEnv("RELEASE_MODE", env) ?? "normal",
    emergencyReference: readOption(argv, "--emergency-reference") ?? readEnv("EMERGENCY_RELEASE_REFERENCE", env),
    bypass: parseBoolean(
      readOption(argv, "--bypass") ?? readEnv("PRODUCTION_DB_RESTORE_POINT_BYPASS", env) ?? "false",
      "PRODUCTION_DB_RESTORE_POINT_BYPASS",
    ),
    skip: parseBoolean(
      readOption(argv, "--skip") ?? readEnv("PRODUCTION_DB_RESTORE_POINT_SKIP", env) ?? "false",
      "PRODUCTION_DB_RESTORE_POINT_SKIP",
    ),
    skipReason: readOption(argv, "--skip-reason") ?? readEnv("PRODUCTION_DB_RESTORE_POINT_SKIP_REASON", env),
    forkTimeoutMs: parsePositiveSecondsAsMs(
      readOption(argv, "--fork-timeout-seconds") ??
        readEnv("PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_SECONDS", env) ??
        String(DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS / 1000),
      "PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_SECONDS",
    ),
    forkPollIntervalMs: parsePositiveSecondsAsMs(
      readOption(argv, "--fork-poll-seconds") ??
        readEnv("PRODUCTION_DB_RESTORE_POINT_FORK_POLL_SECONDS", env) ??
        String(DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_POLL_INTERVAL_MS / 1000),
      "PRODUCTION_DB_RESTORE_POINT_FORK_POLL_SECONDS",
    ),
    doctlPath: readOption(argv, "--doctl") ?? readEnv("DOCTL_PATH", env) ?? "doctl",
    preflightPrefix:
      readOption(argv, "--preflight-prefix") ??
      readEnv("PRODUCTION_DB_RESTORE_POINT_PREFLIGHT_PREFIX", env) ??
      DEFAULT_RESTORE_POINT_PREFIX,
    preflightMinAgeHours: parseNumber(
      readOption(argv, "--preflight-min-age-hours") ??
        readEnv("PRODUCTION_DB_RESTORE_POINT_PREFLIGHT_MIN_AGE_HOURS", env) ??
        String(DEFAULT_MIN_AGE_HOURS),
      "PRODUCTION_DB_RESTORE_POINT_PREFLIGHT_MIN_AGE_HOURS",
    ),
    reuseFreshnessHours: parseNumber(
      readOption(argv, "--reuse-freshness-hours") ??
        readEnv("PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS", env) ??
        String(DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS),
      "PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS",
    ),
    preflightHoldNames: parseHoldNames([
      ...readRepeatedOptions(argv, "--preflight-hold-name"),
      readEnv("PRODUCTION_DB_RESTORE_POINT_PREFLIGHT_HOLD_NAMES", env),
      readEnv("PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES", env),
    ]),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
  };
}

export function buildRestorePointName(input) {
  const fingerprint = buildPreMigrateStateFingerprint(input.preMigrateStateKey ?? input.releaseCommit ?? "unknown");
  return `cs-prod-rp-${fingerprint}-${input.workflowRunId ?? "run"}-${input.workflowRunAttempt ?? "1"}`;
}

export function buildPreMigrateStateFingerprint(preMigrateStateKey) {
  return createHash("sha256")
    .update(String(preMigrateStateKey ?? "").trim())
    .digest("hex")
    .slice(0, 16);
}

// The marker moves only after a release succeeds, but migrations run in a Helm hook before that. Helm records a
// revision before it runs hooks, so the revision separates a database that a failed release may have migrated from
// the one its restore point was taken from. An operator's fixed key replaces only the marker, never the revision.
async function resolvePreMigrateStateKey(options, exec) {
  const markerCommit = emptyToNull(options.productionMarkerCommit);
  const state = emptyToNull(options.preMigrateStateKey) ?? (markerCommit && `production-marker:${markerCommit}`);
  if (!state) {
    return { key: null, errors: [] };
  }
  let problem = "Helm returned no usable production release history";
  try {
    const { stdout } = await exec(
      "helm",
      ["history", options.helmRelease, "--namespace", options.helmNamespace, "--output", "json"],
      { maxBuffer: 1024 * 1024 * 4, timeout: HELM_HISTORY_TIMEOUT_MS },
    ).catch((error) => {
      const code = readErrorField(error, "code");
      const outcome = code === null ? `signal ${readErrorField(error, "signal") ?? "unknown"}` : `exit code ${code}`;
      problem = `Production Helm history could not be read (helm ${outcome})`;
      throw error;
    });
    const revisions = JSON.parse(stdout).map((entry) => entry.revision);
    if (revisions.length > 0 && revisions.every((revision) => Number.isSafeInteger(revision) && revision > 0)) {
      return { key: `${state}/helm-revision:${Math.max(...revisions)}`, errors: [] };
    }
  } catch {
    // Helm errors can quote release values, so the record gets only the exit code or signal.
  }
  return {
    key: null,
    errors: [`${problem}, so the pre-migrate state is unknown.`],
  };
}

export async function createDigitalOceanDatabaseFork(options, exec) {
  const args = ["databases", "fork", options.forkName, "--restore-from-cluster-id", options.sourceClusterId];
  if (options.wait !== false) {
    args.push("--wait", "--output", "json");
  }
  const { stdout } = await exec(options.doctlPath ?? "doctl", args, {
    maxBuffer: 1024 * 1024 * 4,
  });
  if (options.wait === false) {
    return await readDigitalOceanDatabaseClusterByName(
      {
        doctlPath: options.doctlPath,
        forkName: options.forkName,
      },
      exec,
    );
  }
  const fork = parseDoctlDatabaseSummaryOutput(stdout);
  return summarizeDigitalOceanDatabase(fork, options.forkName);
}

export async function readDigitalOceanDatabaseCluster(options, exec) {
  const { stdout } = await exec(
    options.doctlPath ?? "doctl",
    ["databases", "get", options.clusterId, "--format", SAFE_DATABASE_SUMMARY_FORMAT, "--no-header"],
    {
      maxBuffer: 1024 * 1024 * 4,
      ...(options.readTimeoutMs ? { timeout: options.readTimeoutMs } : {}),
    },
  );
  const summary = summarizeDigitalOceanDatabase(parseDoctlDatabaseSummaryOutput(stdout), options.forkName);
  return { ...summary, clusterId: summary.clusterId ?? options.clusterId };
}

export async function readDigitalOceanDatabaseClusterByName(options, exec) {
  const { stdout } = await exec(
    options.doctlPath ?? "doctl",
    ["databases", "list", "--format", SAFE_DATABASE_SUMMARY_FORMAT, "--no-header"],
    {
      maxBuffer: 1024 * 1024 * 4,
    },
  );
  const summaries = parseDoctlDatabaseSummaryListOutput(stdout).map((database) =>
    summarizeDigitalOceanDatabase(database, options.forkName),
  );
  return (
    summaries.find((database) => database.name === options.forkName) ?? {
      clusterId: null,
      name: options.forkName,
      status: null,
      createdAt: null,
    }
  );
}

export async function waitForDigitalOceanDatabaseForkAvailability(options, dependencies = {}) {
  const exec = dependencies.execFile ?? execFile;
  const now = dependencies.now ?? (() => Date.now());
  const delay = dependencies.sleep ?? sleep;
  const readCluster = dependencies.readCluster ?? readDigitalOceanDatabaseCluster;
  const maxConsecutiveReadFailures = options.maxConsecutiveReadFailures ?? Number.POSITIVE_INFINITY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_POLL_INTERVAL_MS;
  const startedAtMs = now();
  const deadlineMs = startedAtMs + timeoutMs;
  let latest = options.initialFork ?? {
    clusterId: options.clusterId,
    name: options.forkName,
    status: null,
    createdAt: null,
  };
  let statusReadAttemptCount = 0;
  let consecutiveReadFailures = 0;
  let statusReadFailure = null;

  const result = (outcome, completedAtMs) => ({
    outcome,
    fork: latest,
    elapsedMs: completedAtMs - startedAtMs,
    ...(statusReadFailure
      ? {
          statusReadFailure: {
            ...statusReadFailure,
            attemptCount: statusReadAttemptCount,
            elapsedMs: completedAtMs - startedAtMs,
          },
        }
      : {}),
  });

  if (isDatabaseAvailable(latest.status)) {
    return result("available", startedAtMs);
  }

  while (true) {
    const beforeReadMs = now();
    if (beforeReadMs >= deadlineMs) {
      return result("timeout", beforeReadMs);
    }

    statusReadAttemptCount += 1;
    try {
      latest = await readCluster(
        {
          doctlPath: options.doctlPath,
          clusterId: options.clusterId,
          forkName: options.forkName,
        },
        exec,
      );
      consecutiveReadFailures = 0;
    } catch (error) {
      if (typeof dependencies.classifyStatusReadFailure !== "function") {
        throw error;
      }
      const classified = dependencies.classifyStatusReadFailure(error);
      if (!classified || !["transient", "permanent", "unknown"].includes(classified.classification)) {
        throw error;
      }
      statusReadFailure = {
        ...classified,
        lastKnownStatus: latest.status ?? null,
      };
      const failedAtMs = now();
      consecutiveReadFailures += 1;
      if (classified.classification !== "transient" || consecutiveReadFailures >= maxConsecutiveReadFailures) {
        return result("status-read-failed", failedAtMs);
      }
      const remainingAfterFailureMs = deadlineMs - failedAtMs;
      if (remainingAfterFailureMs <= 0) {
        return result("timeout", failedAtMs);
      }
      await delay(Math.min(pollIntervalMs, remainingAfterFailureMs));
      continue;
    }

    if (isDatabaseAvailable(latest.status)) {
      return result("available", now());
    }
    if (isDatabaseFailure(latest.status)) {
      return result("failed", now());
    }

    const afterReadMs = now();
    const remainingMs = deadlineMs - afterReadMs;
    if (remainingMs <= 0) {
      return result("timeout", afterReadMs);
    }

    await delay(Math.min(pollIntervalMs, remainingMs));
  }
}

export async function runProductionDbRestorePoint(options, dependencies = {}) {
  const result = await createProductionDbRestorePoint(options, dependencies);

  if (options.outPath) {
    await writeJsonRecord(options.outPath, result.record);
  }
  if (options.githubOutputPath) {
    await appendGitHubOutputs(options.githubOutputPath, githubOutputsForRecord(result.record));
  }

  return result;
}

export async function createProductionDbRestorePoint(options, dependencies = {}) {
  const normalizedDependencies = normalizeDependencies(dependencies);
  const exec = normalizedDependencies.execFile;
  const preMigrateState = await resolvePreMigrateStateKey(options, exec);
  const preMigrateStateKey = preMigrateState.key;
  const errors = validateOptions({ ...options, preMigrateStateKey, preMigrateStateErrors: preMigrateState.errors });
  const preMigrateStateFingerprint = preMigrateStateKey ? buildPreMigrateStateFingerprint(preMigrateStateKey) : null;
  const baseRecord = {
    schemaVersion: PRODUCTION_DB_RESTORE_POINT_VERSION,
    checkedAt: options.checkedAt,
    environment: "production",
    releaseCommit: options.releaseCommit ?? "",
    workflowRunId: options.workflowRunId ?? "",
    workflowRunAttempt: options.workflowRunAttempt ?? "",
    sourceClusterId: options.sourceClusterId ?? "",
    preMigrateState: {
      key: preMigrateStateKey,
      fingerprint: preMigrateStateFingerprint,
    },
    restorePoint: {
      type: "digitalocean-database-fork",
      clusterId: null,
      name: null,
      status: null,
      createdAt: null,
    },
    restorePointReuse: restorePointReuseNotAttempted(options, preMigrateStateFingerprint),
    restorePointCleanup: restorePointCleanupNotRequired(),
    restorePointPreflight: restorePointPreflightNotAttempted(options),
    skip: {
      requested: Boolean(options.skip),
      reason: emptyToNull(options.skipReason),
    },
    bypass: {
      requested: Boolean(options.bypass),
      allowed: false,
      releaseMode: options.releaseMode ?? "normal",
      emergencyReference: emptyToNull(options.emergencyReference),
    },
    result: "failure",
    errors,
  };

  if (errors.length > 0) {
    return { record: baseRecord, passesRestorePointGate: false };
  }

  if (options.bypass) {
    const record = {
      ...baseRecord,
      bypass: {
        ...baseRecord.bypass,
        allowed: true,
      },
      result: "bypassed",
      errors: [],
    };
    return { record, passesRestorePointGate: true };
  }

  if (options.skip) {
    const record = {
      ...baseRecord,
      restorePoint: {
        ...baseRecord.restorePoint,
        type: "digitalocean-managed-pitr",
        status: "not-created",
      },
      result: "skipped",
      errors: [],
    };
    return { record, passesRestorePointGate: true };
  }

  let restorePointName = buildRestorePointName({ ...options, preMigrateStateKey });
  const reuse = await findReusableRestorePointFork(
    {
      doctlPath: options.doctlPath,
      prefix: options.preflightPrefix ?? DEFAULT_RESTORE_POINT_PREFIX,
      preMigrateStateFingerprint,
      checkedAt: options.checkedAt,
      freshnessHours: options.reuseFreshnessHours ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS,
    },
    exec,
  );

  if (reuse.record.status === "failed") {
    return {
      record: {
        ...baseRecord,
        restorePoint: {
          ...baseRecord.restorePoint,
          name: restorePointName,
          status: "reuse-check-failed",
        },
        restorePointReuse: reuse.record,
        errors: reuse.record.errors,
      },
      passesRestorePointGate: false,
    };
  }

  if (reuse.fork) {
    return {
      record: {
        ...baseRecord,
        restorePoint: {
          type: "digitalocean-database-fork",
          clusterId: reuse.fork.id,
          name: reuse.fork.name,
          status: reuse.fork.status,
          createdAt: reuse.fork.createdAt,
        },
        restorePointReuse: reuse.record,
        result: "success",
        errors: [],
      },
      passesRestorePointGate: true,
    };
  }

  let restorePointBaseRecord = { ...baseRecord, restorePointReuse: reuse.record };
  const preflight = await preflightRestorePointForkLifecycle(options, exec);
  if (preflight.status !== "pass") {
    return {
      record: {
        ...restorePointBaseRecord,
        restorePoint: {
          ...baseRecord.restorePoint,
          name: restorePointName,
          status: "preflight-failed",
        },
        restorePointPreflight: preflight,
        remediation: restorePointCleanupRemediation(),
        errors:
          preflight.status === "cleanup-required"
            ? [
                `Restore-point preflight found ${preflight.cleanupCandidates.length} old ${preflight.prefix} fork(s) eligible for the default ${preflight.minAgeHours}-hour cleanup guard.`,
                restorePointCleanupRemediation().summary,
              ]
            : ["Restore-point preflight could not inspect existing restore-point forks.", ...preflight.errors],
      },
      passesRestorePointGate: false,
    };
  }

  const creation = await createRestorePointFork(
    {
      doctlPath: options.doctlPath,
      sourceClusterId: options.sourceClusterId,
      forkName: restorePointName,
    },
    normalizedDependencies,
  );
  let fork = creation.fork;
  restorePointName = fork.name;
  restorePointBaseRecord = { ...restorePointBaseRecord, restorePointCreate: creation.record };
  if (!fork.clusterId || creation.error) {
    await recordUnusedForks(creation.record, fork.clusterId, options, exec);
  }
  if (creation.error) {
    const error = creation.error;
    const quotaFailure = isLikelyDigitalOceanQuotaFailure(error);
    return {
      record: {
        ...restorePointBaseRecord,
        restorePointPreflight: preflight,
        restorePoint: {
          ...baseRecord.restorePoint,
          clusterId: fork.clusterId,
          name: restorePointName,
          status: "create-failed",
          createdAt: fork.createdAt,
        },
        failure: quotaFailure
          ? {
              type: "restore-point-quota-limit",
              restorePointName,
              clusterId: fork.clusterId,
              status: "create-failed",
            }
          : undefined,
        remediation: quotaFailure ? restorePointCleanupRemediation() : undefined,
        errors: quotaFailure
          ? [...describeDoctlFailure(error), restorePointCleanupRemediation().summary]
          : [...describeDoctlFailure(error), ...creation.errors],
      },
      passesRestorePointGate: false,
    };
  }

  if (!fork.clusterId) {
    const cleanup = await cleanupFailedRestorePointFork(
      {
        doctlPath: options.doctlPath,
        fork,
        forkName: restorePointName,
      },
      exec,
    );
    return {
      record: {
        ...restorePointBaseRecord,
        restorePointPreflight: preflight,
        restorePoint: {
          ...baseRecord.restorePoint,
          name: fork.name ?? restorePointName,
          status: fork.status ?? "create-failed",
        },
        restorePointCleanup: cleanup,
        errors: ["doctl database fork output did not include a forked cluster id.", ...cleanup.errors],
      },
      passesRestorePointGate: false,
    };
  }

  let availability;
  let lastReadError = null;
  try {
    availability = await waitForDigitalOceanDatabaseForkAvailability(
      {
        doctlPath: options.doctlPath,
        clusterId: fork.clusterId,
        forkName: restorePointName,
        initialFork: fork,
        timeoutMs: options.forkTimeoutMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS,
        pollIntervalMs: options.forkPollIntervalMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_POLL_INTERVAL_MS,
        maxConsecutiveReadFailures: MAX_CONSECUTIVE_STATUS_READ_FAILURES,
      },
      {
        ...normalizedDependencies,
        readCluster: async (request, execRead) => {
          const cluster = await readForkStatus(request, execRead);
          lastReadError = null;
          return cluster;
        },
        // A refusal stays unclassified, so the wait throws it and stops at once.
        classifyStatusReadFailure: (error) => {
          lastReadError = error;
          return isTransientReadFailure(error) ? { classification: "transient" } : null;
        },
      },
    );
  } catch (error) {
    const cleanup = await cleanupFailedRestorePointFork(
      {
        doctlPath: options.doctlPath,
        fork,
        forkName: restorePointName,
      },
      exec,
    );
    return {
      record: {
        ...restorePointBaseRecord,
        restorePointPreflight: preflight,
        restorePoint: {
          type: "digitalocean-database-fork",
          clusterId: fork.clusterId,
          name: fork.name ?? restorePointName,
          status: "status-check-failed",
          createdAt: fork.createdAt,
        },
        restorePointCleanup: cleanup,
        errors: describeDoctlFailure(
          error,
          "doctl database fork status check failed before the restore-point cluster became available.",
        ).concat(cleanup.errors),
      },
      passesRestorePointGate: false,
    };
  } finally {
    // Every record built from here on refers to this same object.
    await recordUnusedForks(creation.record, fork.clusterId, options, exec);
  }

  if (availability.outcome !== "available" && lastReadError) {
    return {
      record: {
        ...restorePointBaseRecord,
        restorePointPreflight: preflight,
        restorePoint: {
          type: "digitalocean-database-fork",
          clusterId: fork.clusterId,
          name: restorePointName,
          status: "status-check-failed",
          createdAt: fork.createdAt,
        },
        restorePointCleanup: {
          attempted: false,
          clusterId: fork.clusterId,
          name: restorePointName,
          status: "kept",
          errors: [],
        },
        errors: [
          ...describeDoctlFailure(
            lastReadError,
            `The status of restore-point fork '${restorePointName}' could not be read, so the release stopped.`,
          ),
          "The fork was kept because nothing shows that it failed. The age-based cleanup removes it.",
        ],
      },
      passesRestorePointGate: false,
    };
  }

  if (availability.outcome === "timeout") {
    const latest = availability.fork ?? fork;
    const cleanup = await cleanupFailedRestorePointFork(
      {
        doctlPath: options.doctlPath,
        fork: latest,
        forkName: restorePointName,
      },
      exec,
    );
    const failure = restorePointFailure("restore-point-fork-timeout", {
      restorePointName,
      fork: latest,
      timeoutMs: options.forkTimeoutMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS,
      pollIntervalMs: options.forkPollIntervalMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_POLL_INTERVAL_MS,
      elapsedMs: availability.elapsedMs,
    });
    return {
      record: {
        ...restorePointBaseRecord,
        restorePointPreflight: preflight,
        restorePoint: {
          type: "digitalocean-database-fork",
          clusterId: latest.clusterId,
          name: latest.name ?? restorePointName,
          status: latest.status,
          createdAt: latest.createdAt,
        },
        restorePointCleanup: cleanup,
        failure,
        errors: [
          `Timed out waiting for restore-point fork '${restorePointName}' to become online.`,
          `last observed cluster id: ${latest.clusterId ?? "unknown"}`,
          `last observed status: ${latest.status ?? "unknown"}`,
          ...cleanup.errors,
        ],
      },
      passesRestorePointGate: false,
    };
  }

  if (availability.outcome === "failed") {
    const latest = availability.fork ?? fork;
    const cleanup = await cleanupFailedRestorePointFork(
      {
        doctlPath: options.doctlPath,
        fork: latest,
        forkName: restorePointName,
      },
      exec,
    );
    const failure = restorePointFailure("restore-point-fork-failed-status", {
      restorePointName,
      fork: latest,
      timeoutMs: options.forkTimeoutMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS,
      pollIntervalMs: options.forkPollIntervalMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_POLL_INTERVAL_MS,
      elapsedMs: availability.elapsedMs,
    });
    return {
      record: {
        ...restorePointBaseRecord,
        restorePointPreflight: preflight,
        restorePoint: {
          type: "digitalocean-database-fork",
          clusterId: latest.clusterId,
          name: latest.name ?? restorePointName,
          status: latest.status,
          createdAt: latest.createdAt,
        },
        restorePointCleanup: cleanup,
        failure,
        errors: [
          `Restore-point fork '${restorePointName}' entered failed status '${latest.status ?? "unknown"}'.`,
          ...cleanup.errors,
        ],
      },
      passesRestorePointGate: false,
    };
  }

  fork = availability.fork;
  const record = {
    ...restorePointBaseRecord,
    restorePointPreflight: preflight,
    restorePoint: {
      type: "digitalocean-database-fork",
      clusterId: fork.clusterId,
      name: fork.name,
      status: fork.status,
      createdAt: fork.createdAt,
    },
    result: "success",
    errors: [],
  };

  if (!record.restorePoint.clusterId) {
    record.result = "failure";
    record.errors = ["doctl database fork output did not include a forked cluster id."];
  }

  return { record, passesRestorePointGate: record.errors.length === 0 };
}

function describeDoctlFailure(
  error,
  summary = "doctl database fork failed before a restore-point cluster id was returned.",
) {
  const details = [summary];
  const code = readErrorField(error, "code");
  const signal = readErrorField(error, "signal");
  const stderr = diagnosticSnippet(readErrorField(error, "stderr"));
  const stdout = diagnosticSnippet(readErrorField(error, "stdout"));

  if (code !== null) {
    details.push(`exit code: ${code}`);
  }
  if (signal !== null) {
    details.push(`signal: ${signal}`);
  }
  if (stderr) {
    details.push(`stderr: ${stderr}`);
  }
  if (stdout) {
    details.push(`stdout: ${stdout}`);
  }

  return details;
}

async function preflightRestorePointForkLifecycle(options, exec) {
  const prefix = options.preflightPrefix ?? DEFAULT_RESTORE_POINT_PREFIX;
  const minAgeHours = options.preflightMinAgeHours ?? DEFAULT_MIN_AGE_HOURS;
  const base = {
    attempted: true,
    status: "unknown",
    prefix,
    minAgeHours,
    cutoff: null,
    observed: [],
    held: [],
    cleanupCandidates: [],
    remediation: restorePointCleanupRemediation(),
    errors: [],
  };

  if (!isNonEmptyString(prefix)) {
    return {
      ...base,
      status: "failed",
      errors: ["PRODUCTION_DB_RESTORE_POINT_PREFLIGHT_PREFIX is required."],
    };
  }
  if (!Number.isFinite(minAgeHours) || minAgeHours < 0) {
    return {
      ...base,
      status: "failed",
      errors: ["PRODUCTION_DB_RESTORE_POINT_PREFLIGHT_MIN_AGE_HOURS must be zero or greater."],
    };
  }

  try {
    const cutoff = new Date(new Date(options.checkedAt).getTime() - minAgeHours * 60 * 60 * 1000);
    const observed = (await listDatabaseClusters(options.doctlPath, exec)).filter((cluster) =>
      cluster.name.startsWith(prefix),
    );
    const holdNames = options.preflightHoldNames ?? [];
    const holds = new Set(holdNames);
    const held = observed.filter((cluster) => holds.has(cluster.id) || holds.has(cluster.name));
    const cleanupCandidates = selectRestorePointCleanupCandidates(observed, {
      prefix,
      cutoff,
      holdNames,
    });
    return {
      ...base,
      status: cleanupCandidates.length > 0 ? "cleanup-required" : "pass",
      cutoff: cutoff.toISOString(),
      observed: observed.map(toRestorePointSummary),
      held: held.map(toRestorePointSummary),
      cleanupCandidates: cleanupCandidates.map(toRestorePointSummary),
    };
  } catch (error) {
    return {
      ...base,
      status: "failed",
      errors: describeDoctlFailure(error, "doctl database list failed during restore-point preflight."),
    };
  }
}

export function parseDoctlForkOutput(stdout) {
  const parsed = JSON.parse(stdout || "{}");
  if (Array.isArray(parsed)) {
    return parsed[0] ?? {};
  }
  if (Array.isArray(parsed.databases)) {
    return parsed.databases[0] ?? {};
  }
  if (parsed.database && typeof parsed.database === "object") {
    return parsed.database;
  }
  return parsed;
}

export function parseDoctlDatabaseSummaryOutput(stdout) {
  return parseDoctlDatabaseSummaryListOutput(stdout)[0] ?? {};
}

export function parseDoctlDatabaseSummaryListOutput(stdout) {
  const value = String(stdout ?? "").trim();
  if (!value) {
    return [];
  }
  if (value.startsWith("{") || value.startsWith("[")) {
    const parsed = JSON.parse(value || "{}");
    if (Array.isArray(parsed)) {
      return parsed;
    }
    if (Array.isArray(parsed.databases)) {
      return parsed.databases;
    }
    if (parsed.database && typeof parsed.database === "object") {
      return [parsed.database];
    }
    return [parsed];
  }

  return value
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(parseDoctlDatabaseSummaryLine)
    .filter((entry) => Object.keys(entry).length > 0);
}

function parseDoctlDatabaseSummaryLine(line) {
  if (!line) {
    return {};
  }

  const tabParts = line.split(/\t+/);
  if (tabParts.length >= 4) {
    return {
      id: tabParts[0],
      name: tabParts[1],
      status: tabParts[2],
      created_at: tabParts.slice(3).join(" "),
    };
  }

  const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
  if (!match) {
    return {};
  }
  return {
    id: match[1],
    name: match[2],
    status: match[3],
    created_at: match[4],
  };
}

function validateOptions(options) {
  const errors = [];
  if (!isCommitSha(options.releaseCommit)) {
    errors.push("RELEASE_COMMIT must be a 40-character Git commit SHA.");
  }
  if (!isNonEmptyString(options.workflowRunId)) {
    errors.push("GITHUB_RUN_ID is required.");
  }
  if (!isNonEmptyString(options.workflowRunAttempt)) {
    errors.push("GITHUB_RUN_ATTEMPT is required.");
  }
  if (!options.bypass && !options.skip && !isNonEmptyString(options.sourceClusterId)) {
    errors.push("PRODUCTION_DATABASE_CLUSTER_ID is required.");
  }
  if (!options.bypass && !options.skip && !isNonEmptyString(options.preMigrateStateKey)) {
    // After a failed Helm read, asking for the key would mislead: a fixed one needs the revision too.
    errors.push(
      ...(options.preMigrateStateErrors?.length
        ? options.preMigrateStateErrors
        : ["The production marker did not resolve and PRODUCTION_DB_RESTORE_POINT_PRE_MIGRATE_STATE_KEY is not set."]),
    );
  }
  if (options.bypass && options.skip) {
    errors.push("PRODUCTION_DB_RESTORE_POINT_BYPASS and PRODUCTION_DB_RESTORE_POINT_SKIP cannot both be true.");
  }
  if (options.bypass && options.releaseMode !== "emergency") {
    errors.push("PRODUCTION_DB_RESTORE_POINT_BYPASS requires RELEASE_MODE=emergency.");
  }
  if (options.bypass && !isNonEmptyString(options.emergencyReference)) {
    errors.push("PRODUCTION_DB_RESTORE_POINT_BYPASS requires EMERGENCY_RELEASE_REFERENCE.");
  }
  if (options.skip && !isNonEmptyString(options.skipReason)) {
    errors.push("PRODUCTION_DB_RESTORE_POINT_SKIP requires PRODUCTION_DB_RESTORE_POINT_SKIP_REASON.");
  }
  if (!isPositiveNumber(options.forkTimeoutMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS)) {
    errors.push("PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_SECONDS must be greater than zero.");
  }
  if (!isPositiveNumber(options.forkPollIntervalMs ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_POLL_INTERVAL_MS)) {
    errors.push("PRODUCTION_DB_RESTORE_POINT_FORK_POLL_SECONDS must be greater than zero.");
  }
  const reuseFreshnessHours = options.reuseFreshnessHours ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS;
  if (!(reuseFreshnessHours >= 0 && reuseFreshnessHours <= DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS)) {
    errors.push(
      `PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS must be from 0 to ${DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS}, so that cleanup cannot delete a fork its release still needs.`,
    );
  }
  return errors;
}

function githubOutputsForRecord(record) {
  return {
    restore_point_result: record.result,
    restore_point_type: record.restorePoint.type,
    restore_point_cluster_id: record.restorePoint.clusterId ?? "",
    restore_point_name: record.restorePoint.name ?? "",
    restore_point_status: record.restorePoint.status ?? "",
    restore_point_created_at: record.restorePoint.createdAt ?? "",
    restore_point_cleanup_status: record.restorePointCleanup?.status ?? "",
    restore_point_preflight_status: record.restorePointPreflight?.status ?? "",
    restore_point_remediation: record.remediation?.summary ?? record.restorePointPreflight?.remediation?.summary ?? "",
    restore_point_bypassed: String(record.bypass.allowed),
    restore_point_pre_migrate_state_key: record.preMigrateState?.key ?? "",
    restore_point_pre_migrate_state_fingerprint: record.preMigrateState?.fingerprint ?? "",
    restore_point_reused: String(Boolean(record.restorePointReuse?.reused)),
    restore_point_reused_cluster_id: record.restorePointReuse?.reusedClusterId ?? "",
  };
}

async function appendGitHubOutputs(path, values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${String(value ?? "")}`);
  await appendFile(path, `${lines.join("\n")}\n`);
}

function readField(record, ...names) {
  for (const name of names) {
    const value = record?.[name];
    if (isNonEmptyString(value)) {
      return value.trim();
    }
  }
  return null;
}

function summarizeDigitalOceanDatabase(database, fallbackName) {
  return {
    clusterId: readField(database, "id", "ID") ?? null,
    name: readField(database, "name", "Name") ?? fallbackName,
    status: readField(database, "status", "Status") ?? null,
    createdAt: readField(database, "created_at", "createdAt", "CreatedAt", "Created At") ?? null,
  };
}

async function cleanupFailedRestorePointFork(options, exec) {
  const clusterId = options.fork?.clusterId ?? null;
  const name = options.fork?.name ?? options.forkName ?? null;
  if (!isNonEmptyString(clusterId)) {
    return {
      attempted: false,
      clusterId: null,
      name,
      status: "not-attempted",
      errors: ["restore-point cleanup skipped because no fork cluster id was available."],
    };
  }

  try {
    await exec(options.doctlPath ?? "doctl", ["databases", "delete", clusterId, "--force"], {
      maxBuffer: 1024 * 1024,
    });
    return {
      attempted: true,
      clusterId,
      name,
      status: "deleted",
      errors: [],
    };
  } catch (error) {
    return {
      attempted: true,
      clusterId,
      name,
      status: "delete-failed",
      errors: describeDoctlFailure(error, "doctl database delete failed for the failed restore-point fork."),
    };
  }
}

function restorePointCleanupNotRequired() {
  return {
    attempted: false,
    clusterId: null,
    name: null,
    status: "not-required",
    errors: [],
  };
}

function restorePointPreflightNotAttempted(options = {}) {
  return {
    attempted: false,
    status: "not-attempted",
    prefix: options.preflightPrefix ?? DEFAULT_RESTORE_POINT_PREFIX,
    minAgeHours: options.preflightMinAgeHours ?? DEFAULT_MIN_AGE_HOURS,
    cutoff: null,
    observed: [],
    held: [],
    cleanupCandidates: [],
    remediation: restorePointCleanupRemediation(),
    errors: [],
  };
}

function restorePointReuseNotAttempted(options = {}, preMigrateStateFingerprint = null) {
  return {
    attempted: false,
    status: "not-attempted",
    reused: false,
    reusedClusterId: null,
    prefix: options.preflightPrefix ?? DEFAULT_RESTORE_POINT_PREFIX,
    preMigrateStateFingerprint,
    freshnessHours: options.reuseFreshnessHours ?? DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS,
    cutoff: null,
    candidates: [],
    errors: [],
  };
}

function restorePointCleanupRemediation() {
  return {
    summary:
      "Run the Platform Production Restore Point Cleanup workflow or dry-run/apply scripts before retrying production deploy; the cleanup helper keeps the default 6-hour guard unless an operator explicitly overrides it.",
    workflow: RESTORE_POINT_CLEANUP_WORKFLOW,
    helper: RESTORE_POINT_CLEANUP_HELPER,
    applyHelper:
      "node ./scripts/production-db-restore-point-cleanup.mjs --min-age-hours 6 --apply --out artifacts/release-health/production-db-restore-point-cleanup.json",
  };
}

async function findReusableRestorePointFork(options, exec) {
  const base = {
    attempted: true,
    status: "unknown",
    reused: false,
    reusedClusterId: null,
    prefix: options.prefix,
    preMigrateStateFingerprint: options.preMigrateStateFingerprint,
    freshnessHours: options.freshnessHours,
    cutoff: null,
    candidates: [],
    errors: [],
  };

  if (!isNonEmptyString(options.preMigrateStateFingerprint)) {
    return {
      record: {
        ...base,
        status: "failed",
        errors: ["Restore-point reuse requires a pre-migrate state fingerprint."],
      },
      fork: null,
    };
  }

  try {
    const cutoff = new Date(new Date(options.checkedAt).getTime() - options.freshnessHours * 60 * 60 * 1000);
    const namePrefix = `${options.prefix}${options.preMigrateStateFingerprint}-`;
    const clusters = await listDatabaseClusters(options.doctlPath, exec);
    const listedNames = new Set(clusters.map((cluster) => cluster.name));
    // After two requests, the fork that the release did not use can hold data from after its migration began. The
    // listing does not show which one that is, so neither is reused, and nor is a second fork on its own. A first fork
    // on its own looks like any other restore point, so the cleanup keeps the second one while the first is recent.
    const isFromTwoRequests = ({ name }) =>
      name.endsWith(SECOND_RESTORE_POINT_SUFFIX) || listedNames.has(`${name}${SECOND_RESTORE_POINT_SUFFIX}`);
    const candidates = clusters
      .filter((cluster) => cluster.name.startsWith(namePrefix))
      .filter((cluster) => !isFromTwoRequests(cluster))
      .filter((cluster) => isDatabaseAvailable(cluster.status))
      .filter((cluster) => {
        const createdAt = Date.parse(cluster.createdAt);
        return Number.isFinite(createdAt) && createdAt >= cutoff.getTime();
      })
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    const fork = candidates[0] ?? null;
    return {
      record: {
        ...base,
        status: fork ? "reused" : "none",
        reused: Boolean(fork),
        reusedClusterId: fork?.id ?? null,
        cutoff: cutoff.toISOString(),
        candidates: candidates.map(toRestorePointSummary),
      },
      fork,
    };
  } catch (error) {
    return {
      record: {
        ...base,
        status: "failed",
        errors: describeDoctlFailure(error, "doctl database list failed during restore-point reuse lookup."),
      },
      fork: null,
    };
  }
}

function toRestorePointSummary(cluster) {
  return {
    id: cluster.id,
    name: cluster.name,
    status: cluster.status ?? null,
    createdAt: cluster.createdAt ?? null,
  };
}

function readErrorField(error, fieldName) {
  if (typeof error === "object" && error !== null && fieldName in error) {
    const value = error[fieldName];
    if (typeof value === "string" || typeof value === "number") {
      return String(value);
    }
  }
  return null;
}

function diagnosticSnippet(value) {
  if (!isNonEmptyString(value)) {
    return null;
  }

  return redactDiagnostic(value).replace(/\s+/g, " ").trim().slice(0, 1000);
}

// doctl repeats a create request whose answer was lost, so an error does not prove that no fork exists. Only a cluster
// listed under an exact requested name counts as the fork, because an id in error text can be a request id.
async function createRestorePointFork(options, dependencies) {
  const record = { attempts: [], unusedForks: [] };
  const errors = [];
  const names = [options.forkName, `${options.forkName}${SECOND_RESTORE_POINT_SUFFIX}`];
  for (const [index, name] of names.entries()) {
    let error = null;
    try {
      await dependencies.execFile(
        options.doctlPath ?? "doctl",
        ["databases", "fork", name, "--restore-from-cluster-id", options.sourceClusterId],
        { maxBuffer: 1024 * 1024 * 4, timeout: FORK_REQUEST_TIMEOUT_MS },
      );
    } catch (caught) {
      error = caught;
    }
    const outcome = error ? classifyForkCreateFailure(error) : "accepted";
    // The first name stays in the second lookup, because its fork can appear late.
    const lookup = await findForkByExactName(
      {
        ...options,
        names: names.slice(0, index + 1).reverse(),
        windowMs: outcome === "refused" ? 0 : FORK_LOOKUP_WINDOW_MS,
      },
      dependencies,
    );
    record.attempts.push({
      name,
      outcome,
      lookup: lookup.status,
      foundName: lookup.fork?.name ?? null,
      errors: error ? describeDoctlFailure(error) : [],
    });
    const fork = lookup.fork ?? { clusterId: null, name, status: null, createdAt: null };
    if (outcome === "refused" && fork.name === name) {
      return { fork, error, errors, record };
    }
    if (lookup.status === "found" || outcome === "accepted") {
      return { fork, error: null, errors, record };
    }
    errors.push(
      lookup.status === "absent"
        ? `No database cluster named '${name}' appeared after the failed create.`
        : `Could not prove whether a database cluster named '${name}' exists, so no further fork was requested.`,
    );
    if (outcome === "limited" || lookup.status !== "absent" || index === names.length - 1) {
      return { fork, error, errors, record };
    }
    dependencies.log(`Restore-point fork '${name}' was not created. Requesting '${names[index + 1]}' instead.`);
  }
}

// "refused" means that DigitalOcean or doctl itself declined. A 5xx, a lost answer, or a refusal of this run's own
// unique name leaves open whether an earlier try made the fork. So does "limited", a quota or rate limit that the fork
// itself may have used up, but a second request would only meet the same limit.
function classifyForkCreateFailure(error) {
  const text = doctlFailureText(error);
  if (/cluster name is not available/i.test(text)) {
    return "unknown";
  }
  if (doctlFailureStatus(text) === 429 || isLikelyDigitalOceanQuotaFailure(error)) {
    return "limited";
  }
  return isLostAnswer(error) ? "unknown" : "refused";
}

function doctlFailureStatus(text) {
  return Number(
    /\bstatus\s+(\d{3})\b/i.exec(text)?.[1] ?? /\b(?:GET|POST) https?:\/\/\S+: (\d{3})\b/.exec(text)?.[1] ?? 0,
  );
}

function isLostAnswer(error) {
  const text = doctlFailureText(error);
  const status = doctlFailureStatus(text);
  if (status > 0) {
    return status >= 500 || status === 408;
  }
  return (
    readErrorField(error, "signal") !== null ||
    /\b(?:Get|Post) "https?:\/\//.test(text) ||
    /\bEOF\b|connection reset|broken pipe|i\/o timeout|deadline exceeded|\bhttp2:/i.test(text)
  );
}

class UnreadableForkStatusError extends Error {}

async function readForkStatus(request, exec) {
  let cluster;
  try {
    cluster = await readDigitalOceanDatabaseCluster({ ...request, readTimeoutMs: DATABASE_READ_TIMEOUT_MS }, exec);
  } catch (error) {
    throw error instanceof SyntaxError ? new UnreadableForkStatusError() : error;
  }
  if (cluster.clusterId !== request.clusterId || !cluster.status) {
    throw new UnreadableForkStatusError();
  }
  return cluster;
}

function isTransientReadFailure(error) {
  return (
    error instanceof UnreadableForkStatusError ||
    doctlFailureStatus(doctlFailureText(error)) === 429 ||
    isLostAnswer(error)
  );
}

// Reads at once and for the last time at the end of the window. A listing proves absence only when it also shows the
// source cluster, so an empty or cut-off listing does not.
async function findForkByExactName(options, dependencies) {
  const deadlineMs = dependencies.now() + options.windowMs;
  while (true) {
    const isLastRead = dependencies.now() >= deadlineMs;
    let status = "unknown";
    try {
      const clusters = await listDatabaseClusterSummaries(options.doctlPath, dependencies.execFile);
      const fork = options.names
        .map((name) => clusters.find((cluster) => cluster.clusterId && cluster.name === name))
        .find(Boolean);
      if (fork) {
        return { status: "found", fork };
      }
      status = clusters.some((cluster) => cluster.clusterId === options.sourceClusterId) ? "absent" : "unknown";
    } catch {
      // The create failure stays the reported error. An unreadable listing leaves the lookup unknown.
    }
    if (isLastRead) {
      return { status, fork: null };
    }
    await dependencies.sleep(Math.max(0, Math.min(FORK_LOOKUP_INTERVAL_MS, deadlineMs - dependencies.now())));
  }
}

async function listDatabaseClusterSummaries(doctlPath, exec) {
  const { stdout } = await exec(
    doctlPath ?? "doctl",
    ["databases", "list", "--format", SAFE_DATABASE_SUMMARY_FORMAT, "--no-header"],
    { maxBuffer: 1024 * 1024 * 4, timeout: DATABASE_READ_TIMEOUT_MS },
  );
  return parseDoctlDatabaseSummaryListOutput(stdout).map((database) => summarizeDigitalOceanDatabase(database, null));
}

// After two requests, both forks can exist. The one not used is recorded, not deleted: its name has the restore-point
// prefix, so the age-based cleanup removes it. Null means that the last listing could not be read.
async function recordUnusedForks(record, usedClusterId, options, exec) {
  if (record.attempts.length < 2) {
    return;
  }
  const names = record.attempts.map((attempt) => attempt.name);
  try {
    const clusters = await listDatabaseClusterSummaries(options.doctlPath, exec);
    record.unusedForks = clusters.filter(
      (cluster) => names.includes(cluster.name) && cluster.clusterId !== usedClusterId,
    );
  } catch {
    record.unusedForks = null;
  }
}

function doctlFailureText(error) {
  return [readErrorField(error, "stdout"), readErrorField(error, "stderr"), error instanceof Error ? error.message : ""]
    .filter(isNonEmptyString)
    .join("\n");
}

function isLikelyDigitalOceanQuotaFailure(error) {
  const text = doctlFailureText(error).toLowerCase();
  return /\b412\b/.test(text) || /reached their limit/.test(text) || /quota/.test(text);
}

function parseBoolean(value, name) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  throw new Error(`${name} must be true or false.`);
}

function parsePositiveSecondsAsMs(value, name) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be greater than zero.`);
  }
  return parsed * 1000;
}

function parseNumber(value, name) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a number.`);
  }
  return parsed;
}

function parseHoldNames(values) {
  return Array.from(
    new Set(
      values
        .filter(isNonEmptyString)
        .flatMap((value) => value.split(/[,\n]/g))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  );
}

function normalizeDependencies(dependencies) {
  if (typeof dependencies === "function") {
    return {
      execFile: dependencies,
      now: () => Date.now(),
      sleep,
      log: console.error,
    };
  }
  return {
    execFile: dependencies.execFile ?? execFile,
    now: dependencies.now ?? (() => Date.now()),
    sleep: dependencies.sleep ?? sleep,
    log: dependencies.log ?? console.error,
  };
}

function restorePointFailure(type, input) {
  return {
    type,
    restorePointName: input.restorePointName,
    clusterId: input.fork?.clusterId ?? null,
    status: input.fork?.status ?? null,
    timeoutMs: input.timeoutMs,
    pollIntervalMs: input.pollIntervalMs,
    elapsedMs: input.elapsedMs,
  };
}

function isDatabaseAvailable(status) {
  return DATABASE_AVAILABLE_STATUSES.has(
    String(status ?? "")
      .trim()
      .toLowerCase(),
  );
}

function isDatabaseFailure(status) {
  return DATABASE_FAILURE_STATUSES.has(
    String(status ?? "")
      .trim()
      .toLowerCase(),
  );
}

function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function redactDiagnostic(value) {
  return String(value)
    .replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s]+(@)/gi, "$1[redacted]$2")
    .replace(/([?&](?:password|pass|token|access_token|secret|api_key)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/("(?:password|token|secret|access_token|api_key)"\s*:\s*")[^"]+"/gi, '$1[redacted]"')
    .replace(/\b(password|token|secret|access[_-]?token|api[_-]?key)\b\s*[:=]\s*[^\s,}]+/gi, "$1=[redacted]");
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function emptyToNull(value) {
  return isNonEmptyString(value) ? value.trim() : null;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

async function main(argv, env = process.env) {
  try {
    const result = await runProductionDbRestorePoint(parseProductionDbRestorePointArgs(argv, env));
    console.log(JSON.stringify(result.record, null, 2));
    return result.passesRestorePointGate ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
