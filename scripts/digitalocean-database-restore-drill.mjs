#!/usr/bin/env node
import { execFile as execFileCallback } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { readEnv, readOption } from "./lib/cli-options.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";
import { postgresClientConfig, postgresFailureFields, safeFailureFields } from "./lib/postgres-connection.mjs";
import {
  createDigitalOceanDatabaseFork,
  waitForDigitalOceanDatabaseForkAvailability,
} from "./production-db-restore-point.mjs";
import {
  fetchDigitalOceanManagedPostgresCa,
  managedPostgresConnectionUrl,
  writeManagedPostgresCa,
} from "./terraform-state-database-urls.mjs";

const execFile = promisify(execFileCallback);
const { Client } = pg;

export const DIGITALOCEAN_DATABASE_RESTORE_DRILL_VERSION = "digitalocean-database-restore-drill/v1";
export const STAGING_RESTORE_DRILL_PREFIX = "cs-stg-drill-";
export const DEFAULT_STAGING_RESTORE_DRILL_FORK_TIMEOUT_MS = 75 * 60 * 1000;
export const DEFAULT_STAGING_RESTORE_DRILL_FORK_POLL_INTERVAL_MS = 30 * 1000;
// Terraform names every context database chase_sets_<environment>_<context token>.
const CONTEXT_DATABASE_PREFIXES = Object.freeze({
  staging: "chase_sets_staging_",
  production: "chase_sets_production_",
});
const DATABASE_CONTEXT_TOKEN_OVERRIDES = new Map([["platform_ops", "platform-operations"]]);
// Reputation merged into Marketplace; Terraform retains its production
// database, which no release bootstraps any more.
const CONTEXTS_WITHOUT_EVENT_STORE = new Set(["control", "reputation"]);
const INTERRUPT_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"];
// godo formats API failures as "METHOD URL: <status> <message>"; retain only the matched status token.
const DOCTL_STATUS_READ_FAILURE_MATCHES = Object.freeze([
  {
    classification: "transient",
    exitCode: 1,
    stderrToken: ": 408 ",
    safeToken: "doctl-http-408",
  },
  {
    classification: "transient",
    exitCode: 1,
    stderrToken: ": 425 ",
    safeToken: "doctl-http-425",
  },
  {
    classification: "transient",
    exitCode: 1,
    stderrToken: ": 429 ",
    safeToken: "doctl-http-429",
  },
  {
    classification: "transient",
    exitCode: 1,
    stderrToken: ": 500 ",
    safeToken: "doctl-http-500",
  },
  {
    classification: "transient",
    exitCode: 1,
    stderrToken: ": 502 ",
    safeToken: "doctl-http-502",
  },
  {
    classification: "transient",
    exitCode: 1,
    stderrToken: ": 503 ",
    safeToken: "doctl-http-503",
  },
  {
    classification: "transient",
    exitCode: 1,
    stderrToken: ": 504 ",
    safeToken: "doctl-http-504",
  },
  {
    classification: "permanent",
    exitCode: 1,
    stderrToken: ": 400 ",
    safeToken: "doctl-http-400",
  },
  {
    classification: "permanent",
    exitCode: 1,
    stderrToken: ": 401 ",
    safeToken: "doctl-http-401",
  },
  {
    classification: "permanent",
    exitCode: 1,
    stderrToken: ": 403 ",
    safeToken: "doctl-http-403",
  },
  {
    classification: "permanent",
    exitCode: 1,
    stderrToken: ": 404 ",
    safeToken: "doctl-http-404",
  },
  {
    classification: "permanent",
    exitCode: 1,
    stderrToken: ": 409 ",
    safeToken: "doctl-http-409",
  },
  {
    classification: "permanent",
    exitCode: 1,
    stderrToken: ": 410 ",
    safeToken: "doctl-http-410",
  },
  {
    classification: "permanent",
    exitCode: 1,
    stderrToken: ": 422 ",
    safeToken: "doctl-http-422",
  },
]);
const SAFE_DOCTL_SPAWN_CODES = new Set(["EACCES", "ENOENT", "ENOEXEC", "EPERM"]);
const DRILL_OPTIONS = [
  "--ca-path",
  "--checked-at",
  "--commit-sha",
  "--database-checks",
  "--doctl",
  "--environment",
  "--fork-poll-seconds",
  "--fork-timeout-seconds",
  "--out",
  "--source-cluster-id",
  "--workflow-run-attempt",
  "--workflow-run-id",
];
const RECOVERED_VALIDATION_OPTIONS = ["--ca-path", "--cluster-id", "--database-checks", "--doctl", "--environment"];

export const DEFAULT_STAGING_DATABASE_CHECKS = Object.freeze([
  { contextName: "auth", databaseName: "chase_sets_staging_auth", eventStoreTables: true },
  { contextName: "catalog", databaseName: "chase_sets_staging_catalog", eventStoreTables: true },
  { contextName: "checkout", databaseName: "chase_sets_staging_checkout", eventStoreTables: true },
  {
    contextName: "commercial-terms",
    databaseName: "chase_sets_staging_commercial_terms",
    eventStoreTables: true,
  },
  { contextName: "control", databaseName: "chase_sets_staging_control", eventStoreTables: false },
  { contextName: "discovery", databaseName: "chase_sets_staging_discovery", eventStoreTables: true },
  { contextName: "fulfillment", databaseName: "chase_sets_staging_fulfillment", eventStoreTables: true },
  { contextName: "identity", databaseName: "chase_sets_staging_identity", eventStoreTables: true },
  { contextName: "inventory", databaseName: "chase_sets_staging_inventory", eventStoreTables: true },
  { contextName: "marketplace", databaseName: "chase_sets_staging_marketplace", eventStoreTables: true },
  { contextName: "notifications", databaseName: "chase_sets_staging_notifications", eventStoreTables: true },
  { contextName: "ordering", databaseName: "chase_sets_staging_ordering", eventStoreTables: true },
  { contextName: "payments", databaseName: "chase_sets_staging_payments", eventStoreTables: true },
  { contextName: "platform-operations", databaseName: "chase_sets_staging_platform_ops", eventStoreTables: true },
  { contextName: "pricing", databaseName: "chase_sets_staging_pricing", eventStoreTables: true },
  { contextName: "public-presence", databaseName: "chase_sets_staging_public_presence", eventStoreTables: true },
  { contextName: "settlement", databaseName: "chase_sets_staging_settlement", eventStoreTables: true },
]);

export function parseDigitalOceanDatabaseRestoreDrillArgs(argv, env = process.env) {
  return {
    outPath: readOption(argv, "--out") ?? readEnv("DIGITALOCEAN_DATABASE_RESTORE_DRILL_OUT", env),
    doctlPath: readOption(argv, "--doctl") ?? readEnv("DOCTL_PATH", env) ?? "doctl",
    sourceClusterId: readOption(argv, "--source-cluster-id") ?? readEnv("STAGING_DATABASE_CLUSTER_ID", env),
    digitalOceanToken: readEnv("DIGITALOCEAN_ACCESS_TOKEN", env),
    caPath: readOption(argv, "--ca-path") ?? readEnv("MANAGED_POSTGRES_CA_PATH", env),
    environment: readOption(argv, "--environment") ?? readEnv("DEPLOYMENT_ENVIRONMENT", env) ?? "staging",
    workflowRunId: readOption(argv, "--workflow-run-id") ?? readEnv("GITHUB_RUN_ID", env),
    workflowRunAttempt: readOption(argv, "--workflow-run-attempt") ?? readEnv("GITHUB_RUN_ATTEMPT", env),
    commitSha: readOption(argv, "--commit-sha") ?? readEnv("GITHUB_SHA", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    forkTimeoutMs: parsePositiveSecondsAsMs(
      readOption(argv, "--fork-timeout-seconds") ??
        readEnv("RESTORE_DRILL_FORK_TIMEOUT_SECONDS", env) ??
        String(DEFAULT_STAGING_RESTORE_DRILL_FORK_TIMEOUT_MS / 1000),
      "RESTORE_DRILL_FORK_TIMEOUT_SECONDS",
    ),
    forkPollIntervalMs: parsePositiveSecondsAsMs(
      readOption(argv, "--fork-poll-seconds") ??
        readEnv("RESTORE_DRILL_FORK_POLL_SECONDS", env) ??
        String(DEFAULT_STAGING_RESTORE_DRILL_FORK_POLL_INTERVAL_MS / 1000),
      "RESTORE_DRILL_FORK_POLL_SECONDS",
    ),
    databaseChecks: parseDatabaseChecks(
      readOption(argv, "--database-checks") ?? readEnv("RESTORE_DRILL_DATABASE_CHECKS", env),
    ),
  };
}

export function parseRecoveredDatabaseValidationArgs(argv, env = process.env) {
  return {
    doctlPath: readOption(argv, "--doctl") ?? readEnv("DOCTL_PATH", env) ?? "doctl",
    clusterId: readOption(argv, "--cluster-id"),
    digitalOceanToken: readEnv("DIGITALOCEAN_ACCESS_TOKEN", env),
    caPath: readOption(argv, "--ca-path") ?? readEnv("MANAGED_POSTGRES_CA_PATH", env),
    environment: readOption(argv, "--environment"),
    databaseChecks: parseDatabaseChecks(readOption(argv, "--database-checks")),
  };
}

// Read-only check of a cluster that already exists, such as a production
// restore point or point-in-time fork. It creates and deletes no cluster: it
// reads the cluster's CA and connection, then runs the drill's per-database
// checks over a verified TLS connection.
export async function validateRecoveredDatabaseCluster(options, dependencies = {}) {
  const exec = dependencies.execFile ?? execFile;
  const ClientClass = dependencies.Client ?? Client;
  const fetchCa = dependencies.fetchManagedPostgresCa ?? fetchDigitalOceanManagedPostgresCa;
  const record = {
    environment: options.environment ?? null,
    clusterId: options.clusterId ?? null,
    expectedDatabaseCount: 0,
    checkedDatabaseCount: 0,
    failures: [],
    errors: validateRecoveredDatabaseOptions(options),
  };

  if (record.errors.length === 0) {
    let removeCaFile;
    try {
      const certificate = await fetchCa(
        { clusterId: options.clusterId, digitalOceanToken: options.digitalOceanToken },
        dependencies,
      );
      removeCaFile = createCaFile(options.caPath, certificate);
      const connectionUri = managedPostgresConnectionUrl(
        await readConnectionUri(options.doctlPath, options.clusterId, exec),
        options.caPath,
      );
      const databaseChecks =
        options.databaseChecks ??
        (await discoverForkDatabaseChecks({
          connectionUri,
          ClientClass,
          certificate,
          environment: options.environment,
        }));
      const validation = await validateForkDatabases({ connectionUri, databaseChecks, ClientClass, certificate });
      record.expectedDatabaseCount = validation.expectedDatabaseCount;
      record.checkedDatabaseCount = validation.checkedDatabaseCount;
      record.failures = validation.checks
        .filter((check) => check.status !== "success")
        .map(({ contextName, databaseName, errors }) => ({ contextName, databaseName, errors }));
    } catch (error) {
      record.errors.push(JSON.stringify(recoveredDatabaseFailureFields(error)));
    } finally {
      try {
        removeCaFile?.();
      } catch (error) {
        record.errors.push(...describeFailure(error, "managed-postgres-ca-cleanup-failed"));
      }
    }
  }

  const passesValidation =
    record.errors.length === 0 &&
    record.failures.length === 0 &&
    record.expectedDatabaseCount > 0 &&
    record.checkedDatabaseCount === record.expectedDatabaseCount;
  return { record: { ...record, result: passesValidation ? "success" : "failure" }, passesValidation };
}

// Writes the CA to a path that must not exist yet, so only this run's own file
// is ever removed, and returns the cleanup. The write and the signal
// registration are synchronous so that no interrupt can land between them.
function createCaFile(caPath, certificate) {
  try {
    writeFileSync(caPath, certificate, { flag: "wx", mode: 0o600 });
  } catch (error) {
    throw error.code === "EEXIST" ? Object.assign(error, { classification: "recovery-ca-path-already-exists" }) : error;
  }
  const remove = () => {
    for (const signal of INTERRUPT_SIGNALS) process.removeListener(signal, onInterrupt);
    rmSync(caPath, { force: true });
  };
  const onInterrupt = (signal) => {
    try {
      remove();
    } finally {
      process.kill(process.pid, signal);
    }
  };
  for (const signal of INTERRUPT_SIGNALS) process.once(signal, onInterrupt);
  return remove;
}

export async function runDigitalOceanDatabaseRestoreDrill(options, dependencies = {}) {
  const result = await performDigitalOceanDatabaseRestoreDrill(options, dependencies);
  if (options.outPath) {
    await writeJsonRecord(options.outPath, result.record);
  }
  return result;
}

export async function performDigitalOceanDatabaseRestoreDrill(options, dependencies = {}) {
  const exec = dependencies.execFile ?? execFile;
  const ClientClass = dependencies.Client ?? Client;
  const fetchCa = dependencies.fetchManagedPostgresCa ?? fetchDigitalOceanManagedPostgresCa;
  const writeCa = dependencies.writeManagedPostgresCa ?? writeManagedPostgresCa;
  const removeCa = dependencies.rm ?? rm;
  const now = dependencies.now ?? (() => Date.now());
  const errors = validateOptions(options);
  const baseRecord = createBaseRecord(options, errors);

  if (errors.length > 0) {
    return { record: baseRecord, passesRestoreDrillGate: false };
  }

  let record = baseRecord;
  const forkName = buildStagingRestoreDrillName(options);
  let forkClusterId = null;
  const forkStartedMs = now();

  try {
    const fork = await createDigitalOceanDatabaseFork(
      {
        doctlPath: options.doctlPath,
        sourceClusterId: options.sourceClusterId,
        forkName,
        wait: false,
      },
      exec,
    );
    forkClusterId = fork.clusterId;
    const availability = fork.clusterId
      ? await waitForDigitalOceanDatabaseForkAvailability(
          {
            doctlPath: options.doctlPath,
            clusterId: fork.clusterId,
            forkName,
            initialFork: fork,
            timeoutMs: options.forkTimeoutMs ?? DEFAULT_STAGING_RESTORE_DRILL_FORK_TIMEOUT_MS,
            pollIntervalMs: options.forkPollIntervalMs ?? DEFAULT_STAGING_RESTORE_DRILL_FORK_POLL_INTERVAL_MS,
          },
          {
            ...dependencies,
            classifyStatusReadFailure,
          },
        )
      : { outcome: "missing-cluster-id", fork, elapsedMs: 0 };
    const latestFork = availability.fork ?? fork;
    const forkFinishedMs = now();
    const forkReachedAvailable = availability.outcome === "available";
    const statusReadFailure = availability.statusReadFailure
      ? {
          stage: "fork-status-read-failed",
          classification: availability.statusReadFailure.classification,
          outcome: forkReachedAvailable ? "recovered" : "failed",
          lastKnownStatus: availability.statusReadFailure.lastKnownStatus,
          attemptCount: availability.statusReadFailure.attemptCount,
          code: availability.statusReadFailure.code,
          pollingFinishedAt: isoFromMs(forkFinishedMs),
          pollingElapsedMs: availability.statusReadFailure.elapsedMs,
        }
      : null;
    record = {
      ...record,
      fork: {
        ...record.fork,
        clusterId: latestFork.clusterId,
        name: latestFork.name ?? forkName,
        status: latestFork.status,
        createdAt: latestFork.createdAt,
      },
      timings: {
        forkStartedAt: isoFromMs(forkStartedMs),
        forkWaitFinishedAt: isoFromMs(forkFinishedMs),
        forkWaitMs: forkFinishedMs - forkStartedMs,
        forkAvailableAt: forkReachedAvailable ? isoFromMs(forkFinishedMs) : null,
        forkToAvailableMs: forkReachedAvailable ? forkFinishedMs - forkStartedMs : null,
      },
      forkStatusReadFailure: statusReadFailure,
    };

    if (!fork.clusterId) {
      record.errors.push("doctl database fork output did not include a forked cluster id.");
    } else if (availability.outcome === "timeout") {
      record.errors.push(`Timed out waiting for staging restore drill fork '${forkName}' to become online.`);
      record.errors.push(`last observed cluster id: ${latestFork.clusterId ?? "unknown"}`);
      record.errors.push(`last observed status: ${latestFork.status ?? "unknown"}`);
    } else if (availability.outcome === "failed") {
      record.errors.push(
        `Staging restore drill fork '${forkName}' entered failed status '${latestFork.status ?? "unknown"}'.`,
      );
    } else if (availability.outcome === "status-read-failed") {
      record.errors.push(
        JSON.stringify(availability.statusReadFailure?.diagnostic ?? { classification: "fork-status-read-failed" }),
      );
    } else if (availability.outcome !== "available") {
      record.errors.push(`Staging restore drill fork '${forkName}' did not report an available outcome.`);
    } else {
      const certificate = await fetchCa(
        { clusterId: fork.clusterId, digitalOceanToken: options.digitalOceanToken },
        dependencies,
      );
      await writeCa(options.caPath, certificate);
      const connectionUri = managedPostgresConnectionUrl(
        await readConnectionUri(options.doctlPath, fork.clusterId, exec),
        options.caPath,
      );
      const databaseChecks =
        options.databaseChecks ??
        (await discoverForkDatabaseChecks({
          connectionUri,
          ClientClass,
          certificate,
        }));
      record = {
        ...record,
        validation: await validateForkDatabases({
          connectionUri,
          databaseChecks,
          ClientClass,
          certificate,
        }),
      };
    }
  } catch (error) {
    record = {
      ...record,
      fork: {
        ...record.fork,
        clusterId: forkClusterId,
        name: forkName,
        status: record.fork.status ?? (forkClusterId ? "unknown" : "create-failed"),
      },
      errors: [...record.errors, ...describeFailure(error, "digitalocean-restore-drill-failed")],
    };
  } finally {
    if (options.caPath) {
      try {
        await removeCa(options.caPath, { force: true });
      } catch (error) {
        record.errors.push(...describeFailure(error, "managed-postgres-ca-cleanup-failed"));
      }
    }
    if (forkClusterId) {
      const cleanupStartedMs = now();
      record = {
        ...record,
        cleanup: await deleteDatabaseFork(options.doctlPath, forkClusterId, exec),
        timings: {
          ...record.timings,
          cleanupStartedAt: isoFromMs(cleanupStartedMs),
          cleanupFinishedAt: isoFromMs(now()),
        },
      };
    }
  }

  record = finalizeRecord(record);
  return { record, passesRestoreDrillGate: record.result === "success" };
}

export function buildStagingRestoreDrillName(options) {
  const dateToken = options.checkedAt?.slice(0, 10).replaceAll("-", "") || "unknown";
  const runToken = sanitizeNameToken(options.workflowRunId ?? "local");
  const attemptToken = sanitizeNameToken(options.workflowRunAttempt ?? "1");
  return `${STAGING_RESTORE_DRILL_PREFIX}${dateToken}-${runToken}-${attemptToken}`.slice(0, 63);
}

export async function readConnectionUri(doctlPath, clusterId, exec) {
  const { stdout } = await exec(
    doctlPath ?? "doctl",
    ["databases", "connection", clusterId, "--format", "URI", "--no-header"],
    {
      maxBuffer: 1024 * 1024,
    },
  ).catch((error) => {
    // Without a name, ENOENT here reads as a missing CA file.
    throw safeDoctlSpawnCode(error) ? Object.assign(error, { classification: "doctl-unavailable" }) : error;
  });
  const uri = stdout.trim();
  if (!uri) {
    throw new Error("doctl database connection did not return a connection URI.");
  }
  return uri;
}

export async function validateForkDatabases(options) {
  const checks = [];
  for (const databaseCheck of options.databaseChecks) {
    checks.push(await validateForkDatabase({ ...options, databaseCheck }));
  }
  return {
    expectedDatabaseCount: options.databaseChecks.length,
    checkedDatabaseCount: checks.length,
    checks,
  };
}

export async function discoverForkDatabaseChecks(options) {
  const environment = options.environment ?? "staging";
  if (!Object.hasOwn(CONTEXT_DATABASE_PREFIXES, environment)) {
    throw Object.assign(new Error("Context database discovery supports only staging and production."), {
      classification: "context-database-environment-unsupported",
    });
  }
  const prefix = CONTEXT_DATABASE_PREFIXES[environment];
  const client = new options.ClientClass({
    ...postgresClientConfig(options.connectionUri, {}, () => options.certificate),
    application_name: "chase_sets_restore_drill_discovery",
  });

  try {
    await client.connect();
    const result = await client.query(
      "SELECT datname AS database_name FROM pg_database WHERE datname LIKE $1 ORDER BY datname ASC",
      [`${prefix}%`],
    );
    const checks = result.rows.map((row) => contextDatabaseCheckFromName(row.database_name, prefix)).filter(Boolean);
    if (checks.length === 0) {
      throw Object.assign(
        new Error(
          environment === "staging"
            ? "No staging context databases were discovered on the restore drill fork."
            : `No ${environment} context databases were discovered on the recovered cluster.`,
        ),
        { classification: "context-databases-not-discovered" },
      );
    }
    return checks;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function validateForkDatabase(options) {
  const startedAt = new Date().toISOString();
  const connectionString = databaseUrlForDatabase(options.connectionUri, options.databaseCheck.databaseName);
  const client = new options.ClientClass({
    ...postgresClientConfig(connectionString, {}, () => options.certificate),
    application_name: "chase_sets_restore_drill",
  });
  const base = {
    contextName: options.databaseCheck.contextName,
    databaseName: options.databaseCheck.databaseName,
    eventStoreTablesExpected: Boolean(options.databaseCheck.eventStoreTables),
    status: "failure",
    startedAt,
    finishedAt: null,
    eventStore: null,
    errors: [],
  };

  try {
    await client.connect();
    const databaseResult = await client.query("SELECT current_database() AS database_name");
    const actualDatabaseName = databaseResult.rows[0]?.database_name ?? null;
    if (actualDatabaseName !== options.databaseCheck.databaseName) {
      throw new Error(
        `Connected database '${actualDatabaseName ?? "unknown"}' did not match '${options.databaseCheck.databaseName}'.`,
      );
    }

    const eventStore = options.databaseCheck.eventStoreTables
      ? await validateEventStoreTables(client)
      : {
          skipped: true,
          reason: `${options.databaseCheck.contextName} database does not own bounded-context event-store tables.`,
        };
    return {
      ...base,
      status: "success",
      finishedAt: new Date().toISOString(),
      eventStore,
    };
  } catch (error) {
    return {
      ...base,
      finishedAt: new Date().toISOString(),
      errors: describeFailure(error, "restore-drill-database-validation-failed"),
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function validateEventStoreTables(client) {
  const presence = await client.query(
    "SELECT to_regclass('public.event_store_streams')::text AS streams_table, to_regclass('public.event_store_events')::text AS events_table",
  );
  const row = presence.rows[0] ?? {};
  const missing = [
    ["event_store_streams", row.streams_table],
    ["event_store_events", row.events_table],
  ]
    .filter(([, value]) => value !== "event_store_streams" && value !== "event_store_events")
    .map(([tableName]) => tableName);
  if (missing.length > 0) {
    throw new Error(`Missing expected event-store table(s): ${missing.join(", ")}.`);
  }

  const streams = await client.query("SELECT COUNT(*)::text AS row_count FROM public.event_store_streams");
  const events = await client.query(
    "SELECT COALESCE(MAX(global_position), 0)::text AS max_global_position FROM public.event_store_events",
  );
  return {
    skipped: false,
    tables: ["event_store_streams", "event_store_events"],
    streamCount: streams.rows[0]?.row_count ?? "0",
    maxGlobalPosition: events.rows[0]?.max_global_position ?? "0",
  };
}

export async function deleteDatabaseFork(doctlPath, clusterId, exec) {
  try {
    await exec(doctlPath ?? "doctl", ["databases", "delete", clusterId, "--force"], { maxBuffer: 1024 * 1024 });
    return {
      attempted: true,
      clusterId,
      status: "deleted",
      errors: [],
    };
  } catch (error) {
    return {
      attempted: true,
      clusterId,
      status: "delete-failed",
      errors: describeFailure(error, "restore-drill-fork-delete-failed"),
    };
  }
}

export function databaseUrlForDatabase(connectionUri, databaseName) {
  const url = new URL(connectionUri);
  url.pathname = `/${encodeURIComponent(databaseName)}`;
  return url.toString();
}

function createBaseRecord(options, errors) {
  return {
    schemaVersion: DIGITALOCEAN_DATABASE_RESTORE_DRILL_VERSION,
    checkedAt: options.checkedAt,
    environment: options.environment ?? "staging",
    sourceClusterId: options.sourceClusterId ?? "",
    workflowRunId: options.workflowRunId ?? "",
    workflowRunAttempt: options.workflowRunAttempt ?? "",
    commitSha: options.commitSha ?? "",
    fork: {
      type: "digitalocean-database-fork",
      clusterId: null,
      name: null,
      status: null,
      createdAt: null,
    },
    timings: {
      forkStartedAt: null,
      forkWaitFinishedAt: null,
      forkWaitMs: null,
      forkAvailableAt: null,
      forkToAvailableMs: null,
      cleanupStartedAt: null,
      cleanupFinishedAt: null,
    },
    validation: {
      expectedDatabaseCount: (options.databaseChecks ?? DEFAULT_STAGING_DATABASE_CHECKS).length,
      checkedDatabaseCount: 0,
      checks: [],
    },
    forkStatusReadFailure: null,
    cleanup: {
      attempted: false,
      clusterId: null,
      status: "not-needed",
      errors: [],
    },
    result: "failure",
    errors,
  };
}

function finalizeRecord(record) {
  const validationFailures = record.validation.checks
    .filter((check) => check.status !== "success")
    .map((check) => `${check.contextName}: ${check.errors.join("; ") || "validation failed"}`);
  const cleanupErrors = record.cleanup.errors ?? [];
  const errors = [...record.errors, ...validationFailures, ...cleanupErrors];
  return {
    ...record,
    result: errors.length === 0 ? "success" : "failure",
    errors,
  };
}

function validateOptions(options) {
  const errors = [];
  if (options.environment !== "staging") {
    errors.push("DigitalOcean database restore drill is staging-only; DEPLOYMENT_ENVIRONMENT must be staging.");
  }
  if (!isNonEmptyString(options.sourceClusterId)) {
    errors.push("STAGING_DATABASE_CLUSTER_ID is required.");
  }
  if (!isNonEmptyString(options.digitalOceanToken)) {
    errors.push("DIGITALOCEAN_ACCESS_TOKEN is required.");
  }
  if (!isNonEmptyString(options.caPath)) {
    errors.push("MANAGED_POSTGRES_CA_PATH or --ca-path is required.");
  }
  if (!isNonEmptyString(options.workflowRunId)) {
    errors.push("GITHUB_RUN_ID is required.");
  }
  if (!isNonEmptyString(options.workflowRunAttempt)) {
    errors.push("GITHUB_RUN_ATTEMPT is required.");
  }
  if (!Number.isFinite(Date.parse(options.checkedAt))) {
    errors.push("--checked-at must be an ISO-8601 timestamp.");
  }
  if (!isPositiveNumber(options.forkTimeoutMs ?? DEFAULT_STAGING_RESTORE_DRILL_FORK_TIMEOUT_MS)) {
    errors.push("RESTORE_DRILL_FORK_TIMEOUT_SECONDS must be greater than zero.");
  }
  if (!isPositiveNumber(options.forkPollIntervalMs ?? DEFAULT_STAGING_RESTORE_DRILL_FORK_POLL_INTERVAL_MS)) {
    errors.push("RESTORE_DRILL_FORK_POLL_SECONDS must be greater than zero.");
  }
  return errors;
}

function validateRecoveredDatabaseOptions(options) {
  const errors = [];
  if (!Object.hasOwn(CONTEXT_DATABASE_PREFIXES, options.environment ?? "")) {
    errors.push("--environment must be staging or production.");
  }
  if (!isNonEmptyString(options.clusterId)) {
    errors.push("--cluster-id is required.");
  }
  if (!isNonEmptyString(options.digitalOceanToken)) {
    errors.push("DIGITALOCEAN_ACCESS_TOKEN is required.");
  }
  if (!isNonEmptyString(options.caPath)) {
    errors.push("MANAGED_POSTGRES_CA_PATH or --ca-path is required.");
  }
  return errors;
}

function parsePositiveSecondsAsMs(value, name) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`${name} must be a positive number of seconds.`);
  }
  return seconds * 1000;
}

function parseDatabaseChecks(value) {
  if (!value) {
    return null;
  }
  return String(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [contextName, databaseName, eventStoreFlag = "event-store"] = entry.split(":");
      if (!contextName || !databaseName) {
        throw new Error("RESTORE_DRILL_DATABASE_CHECKS entries must use context:database[:event-store|database-only].");
      }
      return {
        contextName,
        databaseName,
        eventStoreTables: eventStoreFlag !== "database-only",
      };
    });
}

function contextDatabaseCheckFromName(databaseName, prefix) {
  if (typeof databaseName !== "string" || !databaseName.startsWith(prefix)) {
    return null;
  }

  const token = databaseName.slice(prefix.length);
  const contextName = DATABASE_CONTEXT_TOKEN_OVERRIDES.get(token) ?? token.replaceAll("_", "-");
  return {
    contextName,
    databaseName,
    eventStoreTables: !CONTEXTS_WITHOUT_EVENT_STORE.has(contextName),
  };
}

function describeFailure(error, classification) {
  return [JSON.stringify(safeFailureFields(classification, error))];
}

// Keeps a named cause (CA trust, hostname, missing databases) and reports
// anything else under this check's own name, never as a query failure.
function recoveredDatabaseFailureFields(error) {
  const fields = postgresFailureFields(error);
  return fields.classification === "postgres-query-failed"
    ? safeFailureFields("recovered-database-validation-failed", error)
    : fields;
}

function classifyStatusReadFailure(error) {
  const matched = matchDoctlStatusReadFailure(error);
  const code = matched?.safeToken ?? safeDoctlSpawnCode(error);
  const diagnostic = {
    classification: "fork-status-read-failed",
    ...(code ? { code } : {}),
  };
  return {
    classification: matched?.classification ?? "unknown",
    code,
    diagnostic,
  };
}

function matchDoctlStatusReadFailure(error) {
  if (
    !Number.isInteger(error?.code) ||
    error.code <= 0 ||
    error.killed !== false ||
    error.signal !== null ||
    typeof error.stderr !== "string"
  ) {
    return null;
  }
  return (
    DOCTL_STATUS_READ_FAILURE_MATCHES.find(
      (candidate) => candidate.exitCode === error.code && error.stderr.includes(candidate.stderrToken),
    ) ?? null
  );
}

function safeDoctlSpawnCode(error) {
  return typeof error?.code === "string" && SAFE_DOCTL_SPAWN_CODES.has(error.code) ? error.code : null;
}

function isoFromMs(value) {
  return new Date(value).toISOString();
}

function sanitizeNameToken(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 20);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveNumber(value) {
  return Number.isFinite(value) && value > 0;
}

// The default action pays for a staging fork, so it must never start from a
// misplaced command, a stray argument or an option it would ignore.
function assertNamedOptions(argv, names) {
  for (let index = 0; index < argv.length; index += 2) {
    const value = argv[index + 1];
    if (!names.includes(argv[index]) || !value || value.startsWith("--")) {
      throw Object.assign(new Error("Unsupported arguments."), { classification: "unsupported-arguments" });
    }
  }
}

export async function main(argv, env = process.env, dependencies = {}) {
  try {
    if (argv[0] === "validate-recovered") {
      assertNamedOptions(argv.slice(1), RECOVERED_VALIDATION_OPTIONS);
      const validation = await validateRecoveredDatabaseCluster(
        parseRecoveredDatabaseValidationArgs(argv.slice(1), env),
        dependencies,
      );
      console.log(JSON.stringify(validation.record, null, 2));
      return validation.passesValidation ? 0 : 1;
    }
    assertNamedOptions(argv, DRILL_OPTIONS);
    const result = await runDigitalOceanDatabaseRestoreDrill(
      parseDigitalOceanDatabaseRestoreDrillArgs(argv, env),
      dependencies,
    );
    console.log(JSON.stringify(result.record, null, 2));
    return result.passesRestoreDrillGate ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify(postgresFailureFields(error)));
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
