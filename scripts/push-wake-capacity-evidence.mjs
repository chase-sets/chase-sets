#!/usr/bin/env node
// CI-safe push-wake capacity evidence.
//
// Reads checked-in Terraform and registry sources only. It does not contact
// DigitalOcean, databases, staging, production, or secret-backed services.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { join, resolve } from "node:path";
import { readOption } from "./lib/cli-options.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";
import {
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
  doksStagingApiOverrides,
  doksStagingWorkerAutoscaling,
  doksProductionWorkerEnvOverrides,
  doksStagingWorkerEnvOverrides,
} from "./render-platform-helm-values.mjs";

export const PUSH_WAKE_CAPACITY_EVIDENCE_VERSION = "push-wake-capacity-evidence/v1";

const DEFAULT_OUT_PATH = "artifacts/release-health/push-wake-capacity-evidence.json";
const PLATFORM_LOCALS_PATH = "infrastructure/digitalocean/platform/locals.tf";
const PLATFORM_VARIABLES_PATH = "infrastructure/digitalocean/platform/variables.tf";
const PLATFORM_RUNTIME_VALUES_PATH = "infrastructure/helm/platform/runtime-values.json";
// Registry entries live one module per source context under this directory;
// the sibling `source-context-wake-registry.ts` is only the static aggregate
// and holds no entry literals to parse.
const SOURCE_CONTEXT_WAKE_REGISTRY_SHARD_DIR = "infrastructure/platform-runtime/source-context-wake-registry";
const PLATFORM_API_DATABASE_POOLS_PATH = "deployables/platform-api/src/database-pools.ts";
const PLATFORM_CONTEXT_POOLS_PATH = "infrastructure/platform-runtime/context-pools.ts";
const PLATFORM_WORKER_DATABASE_POOLS_PATH = "deployables/platform-worker/src/database-pools.ts";
/**
 * The direct sessions KEDA holds per PostgreSQL trigger. The pinned KEDA 2.17.2 opens one
 * Go `sql.DB` per trigger and sets no open-connection cap. Its scale loop and the metrics
 * request the HPA makes can query at the same moment, and `sql.DB` keeps two idle
 * connections by default, so a second one stays open. Re-check this when KEDA is upgraded.
 */
export const KEDA_POSTGRES_TRIGGER_SESSIONS = 2;
/**
 * The direct sessions of production's native host: 10 for its widest admitted pass and 6 for the widest
 * long job it lists, which runs beside that pass. The budgets below cover
 * the runtime's own pools and leave the host out, but a new listener has to fit beside it, so
 * every expansion figure counts it. staging-connection-envelope.mjs derives the number from the
 * rendered groups and jobs, and its test pins this one to it.
 */
export const NATIVE_HOST_PASS_SESSIONS = 16;
/**
 * The only exception to the 80% rolling-deploy trigger: staging may exceed it
 * by the Auth Pending Registration lock pool's direct backends alone. Non-lock
 * rolling demand stays at or under the trigger, and every phase under the limit.
 */
export const AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE = Object.freeze({
  name: "Auth pending-registration direct locks",
  environment: "staging",
  maxLockBackends: 8,
  maxNonLockRolling: 75,
  maxRollingTotal: 82,
});
const CLUSTER_CONNECTION_LIMITS = Object.freeze({
  "db-s-1vcpu-1gb": 19,
  "db-s-1vcpu-2gb": 44,
  "db-s-2vcpu-4gb": 94,
  "db-s-4vcpu-8gb": 194,
  // DigitalOcean's 16 GiB standard tier exposes 397 connections; retain the
  // same three-connection maintenance reserve used by the smaller tiers.
  "db-s-6vcpu-16gb": 394,
});
const CONNECTION_BUDGET_UPGRADE_TRIGGER_PERCENT = 80;

function runtimeEnvValue(component, name) {
  const value = component.env.find((entry) => entry.name === name)?.value;
  if (value === undefined) {
    throw new Error(`Runtime component '${component}' is missing '${name}'.`);
  }
  return Number(value);
}

/**
 * Reads the per-process cap of the Pending Registration lock pool from its
 * factory, and only when the factory applies it after every pool override.
 * Anything else is unverified (NaN).
 */
export function readPendingRegistrationLockPoolMax(source) {
  const cap = Number(source.match(/^export const PENDING_REGISTRATION_LOCK_POOL_MAX = (\d+);$/m)?.[1]);
  const appliedAfterOverrides =
    source.includes("createPgPool(lockUrl, pendingRegistrationLockPoolOptions(config.pool))") &&
    source.includes("return { ...PLATFORM_API_DEFAULT_POOL, ...defined, max: PENDING_REGISTRATION_LOCK_POOL_MAX };");
  return Number.isInteger(cap) && cap > 0 && appliedAfterOverrides ? cap : NaN;
}

/**
 * The API's listener pool caps, read from its pool factory, and only while its registry passes
 * them and the context pools apply them after every pool option. Anything else is unverified:
 * the work-signal cap is NaN and no context has a cap.
 */
function readApiListenerPoolCaps({ apiDatabasePoolsSource, contextPoolsSource }) {
  const applied =
    apiDatabasePoolsSource.includes(
      "listenerPoolMax: { workSignal: WORK_SIGNAL_LISTENER_POOL_MAX, contextWaiters: CONTEXT_WAITER_POOL_MAX },",
    ) &&
    [
      "const pool = createPgPool(databaseUrl, options);",
      "const max = Math.min(listenersByDatabaseUrl.get(databaseUrl) ?? Infinity, poolOptions.max ?? Infinity);",
      "return resolvePool(databaseUrl, Number.isFinite(max) ? { ...poolOptions, max } : poolOptions);",
      "resolveListenerPool(waiterDatabaseUrl(contextName)),",
      "workSignal: resolveListenerPool(workSignalDatabaseUrl),",
    ].every((line) => contextPoolsSource.includes(line));
  if (!applied) return { workSignal: NaN, contextWaiters: {} };
  const contextWaiters = /^export const CONTEXT_WAITER_POOL_MAX = \{\n([^}]*)\}/m.exec(
    apiDatabasePoolsSource.replaceAll("\r\n", "\n"),
  )?.[1];
  return {
    workSignal: Number(apiDatabasePoolsSource.match(/^export const WORK_SIGNAL_LISTENER_POOL_MAX = (\d+);/m)?.[1]),
    contextWaiters: Object.fromEntries(
      [...(contextWaiters ?? "").matchAll(/^\s*"?([a-z-]+)"?: (\d+),$/gm)].map(([, name, cap]) => [name, Number(cap)]),
    ),
  };
}

const smallerPoolMax = (cap, databasePoolMax) =>
  [cap, databasePoolMax].every((max) => Number.isInteger(max) && max > 0) ? Math.min(cap, databasePoolMax) : NaN;

/**
 * The direct work-signal backends one API process can open: its capped listener pool on the
 * direct PLATFORM_WORK_SIGNAL_DATABASE_URL. Its work-signal queries use the pooled control pool.
 * Without that URL the listeners fall back to that pool too, which holds no direct backend. Any
 * other construction is unverified (NaN).
 */
export function readApiWorkSignalPoolMax({ directUrlBound, databasePoolMax, ...sources }) {
  return directUrlBound ? smallerPoolMax(readApiListenerPoolCaps(sources).workSignal, databasePoolMax) : 0;
}

/** The direct waiter backends one API process can open: every waiter pool's cap, or NaN when one is unverified. */
export function readApiWaiterListeners({ waiterContexts, databasePoolMax, ...sources }) {
  const { contextWaiters } = readApiListenerPoolCaps(sources);
  return waiterContexts.reduce((sum, name) => sum + smallerPoolMax(contextWaiters[name], databasePoolMax), 0);
}

/** The cap of the worker's one direct work-signal pool, read from its factory, or NaN when unverified. */
export function readWorkerWorkSignalPoolMax(workerDatabasePoolsSource) {
  const cap = Number(
    workerDatabasePoolsSource.match(/^export const WORKER_WORK_SIGNAL_LISTENER_POOL_MAX = (\d+);$/m)?.[1],
  );
  const applied =
    /export function createWorkSignalListenerPool\([^)]*\) \{\s*return createPgPool\([^{]*\{\s*max: WORKER_WORK_SIGNAL_LISTENER_POOL_MAX,/.test(
      workerDatabasePoolsSource,
    );
  return Number.isInteger(cap) && cap > 0 && applied ? cap : NaN;
}

/**
 * The direct sessions KEDA opens for an environment's rendered ScaledObjects. Helm merges
 * the environment's autoscaling map over the base per key, and replaces its trigger list.
 * An environment that enables no autoscaling has no ScaledObject and no scaler session.
 */
export function kedaScalerSessions(baseValues, environmentValues) {
  const componentNames = new Set([
    ...Object.keys(baseValues.components),
    ...Object.keys(environmentValues?.components ?? {}),
  ]);
  let sessions = 0;
  for (const name of componentNames) {
    const autoscaling = {
      ...baseValues.components[name]?.autoscaling,
      ...environmentValues?.components?.[name]?.autoscaling,
    };
    if (autoscaling.enabled !== true) continue;
    if (!Array.isArray(autoscaling.triggers) || autoscaling.triggers.length === 0) {
      throw new Error(`${name} enables autoscaling without a trigger list.`);
    }
    sessions +=
      KEDA_POSTGRES_TRIGGER_SESSIONS * autoscaling.triggers.filter((trigger) => trigger.type === "postgresql").length;
  }
  return sessions;
}

export function parsePushWakeCapacityArgs(argv, env = process.env) {
  return {
    outPath: readOption(argv, "--out") ?? env.PUSH_WAKE_CAPACITY_OUT ?? DEFAULT_OUT_PATH,
    format: readOption(argv, "--format") ?? env.PUSH_WAKE_CAPACITY_FORMAT ?? "json",
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    repoRoot: readOption(argv, "--repo-root") ?? process.cwd(),
  };
}

export function loadPushWakeCapacityInputs(repoRoot = process.cwd()) {
  const localsSource = readFileSync(resolve(repoRoot, PLATFORM_LOCALS_PATH), "utf8");
  const variablesSource = readFileSync(resolve(repoRoot, PLATFORM_VARIABLES_PATH), "utf8");
  const runtimeValues = JSON.parse(readFileSync(resolve(repoRoot, PLATFORM_RUNTIME_VALUES_PATH), "utf8"));
  const apiDatabasePoolsSource = readFileSync(resolve(repoRoot, PLATFORM_API_DATABASE_POOLS_PATH), "utf8");
  const contextPoolsSource = readFileSync(resolve(repoRoot, PLATFORM_CONTEXT_POOLS_PATH), "utf8");
  const workerDatabasePoolsSource = readFileSync(resolve(repoRoot, PLATFORM_WORKER_DATABASE_POOLS_PATH), "utf8");
  const baseHelmValues = buildPlatformHelmValues({ repoRoot });
  const registryShardSources = readSourceContextWakeRegistryShards(
    resolve(repoRoot, SOURCE_CONTEXT_WAKE_REGISTRY_SHARD_DIR),
  );

  const platformContextNames = extractStringList(localsSource, "platform_context_names");
  const directListenerContexts = extractStringList(localsSource, "worker_listener_source_contexts");
  const apiWaiterContexts = extractStringList(localsSource, "api_waiter_contexts");
  const stagingPoolOverrides = extractNumberMap(localsSource, "staging_context_database_connection_pool_sizes");
  const productionPoolOverrides = extractNumberMap(
    localsSource,
    "production_context_database_connection_pool_size_overrides",
  );
  const api = runtimeValues.components["platform-api"];
  const worker = runtimeValues.components["platform-worker"];
  const bootstrap = runtimeValues.components["platform-bootstrap"];
  const registryEntries = registryShardSources.flatMap((shardSource) =>
    parseSourceContextWakeRegistryEntries(shardSource),
  );
  if (registryEntries.length === 0) {
    throw new Error(`No source-context wake registry entries found under '${SOURCE_CONTEXT_WAKE_REGISTRY_SHARD_DIR}'.`);
  }

  return {
    sourcePaths: {
      platformLocals: PLATFORM_LOCALS_PATH,
      platformVariables: PLATFORM_VARIABLES_PATH,
      platformRuntimeValues: PLATFORM_RUNTIME_VALUES_PATH,
      platformApiDatabasePools: PLATFORM_API_DATABASE_POOLS_PATH,
      platformContextPools: PLATFORM_CONTEXT_POOLS_PATH,
      platformWorkerDatabasePools: PLATFORM_WORKER_DATABASE_POOLS_PATH,
      sourceContextWakeRegistry: SOURCE_CONTEXT_WAKE_REGISTRY_SHARD_DIR,
    },
    platformContextNames,
    directListenerContexts,
    apiWaiterContexts,
    activeRelayContexts: registryEntries
      .filter((entry) => entry.relayFanOutEnabled)
      .map((entry) => entry.sourceContextName),
    wave2Contexts: registryEntries
      .filter((entry) => entry.rolloutWave === "wave-2-commerce-dependencies")
      .map((entry) => entry.sourceContextName),
    stagingPoolOverrides,
    productionPoolOverrides,
    clusterConnectionLimits: CLUSTER_CONNECTION_LIMITS,
    defaults: {
      apiDatabasePoolMax: runtimeEnvValue(api, "DATABASE_POOL_MAX"),
      apiComponentCount: 1,
      authPendingRegistrationLockPoolMax: readPendingRegistrationLockPoolMax(apiDatabasePoolsSource),
      apiWaiterListeners: readApiWaiterListeners({
        apiDatabasePoolsSource,
        contextPoolsSource,
        waiterContexts: apiWaiterContexts,
        databasePoolMax: runtimeEnvValue(api, "DATABASE_POOL_MAX"),
      }),
      apiWorkSignalPoolMax: readApiWorkSignalPoolMax({
        apiDatabasePoolsSource,
        contextPoolsSource,
        directUrlBound: api.env.some((entry) => entry.name === "PLATFORM_WORK_SIGNAL_DATABASE_URL"),
        databasePoolMax: runtimeEnvValue(api, "DATABASE_POOL_MAX"),
      }),
      workerWorkSignalPoolMax: readWorkerWorkSignalPoolMax(workerDatabasePoolsSource),
      stagingKedaScalerSessions: kedaScalerSessions(baseHelmValues, buildPlatformHelmStagingValues()),
      productionKedaScalerSessions: kedaScalerSessions(baseHelmValues, buildPlatformHelmProductionValues({ repoRoot })),
      bootstrapDatabasePoolMax: runtimeEnvValue(bootstrap, "DATABASE_POOL_MAX"),
      workerComponentCount: 1,
      stagingWorkerDatabasePoolMax: Number(doksStagingWorkerEnvOverrides.DATABASE_POOL_MAX),
      baseWorkerDatabasePoolMax: runtimeEnvValue(worker, "DATABASE_POOL_MAX"),
      productionWorkerDatabasePoolMax: Number(doksProductionWorkerEnvOverrides.DATABASE_POOL_MAX),
      doksStagingWorkerDatabasePoolMax: Number(doksStagingWorkerEnvOverrides.DATABASE_POOL_MAX),
      doksStagingProjectionMaxConcurrentRunners: Number(
        doksStagingWorkerEnvOverrides.WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS ?? 1,
      ),
      doksStagingJobMaxConcurrentRunners: Number(doksStagingWorkerEnvOverrides.WORKER_JOB_MAX_CONCURRENT_RUNNERS),
      doksStagingWakeMaxConcurrentRunners: Number(doksStagingWorkerEnvOverrides.WORKER_WAKE_MAX_CONCURRENT_RUNNERS),
      doksStagingWakeStandardLaneRunnerCount: Number(
        doksStagingWorkerEnvOverrides.WORKER_WAKE_STANDARD_LANE_RUNNER_COUNT,
      ),
      stagingWorkerInstances: doksStagingWorkerAutoscaling.minReplicaCount,
      stagingWorkerMaxInstances: doksStagingWorkerAutoscaling.maxReplicaCount,
      productionWorkerInstances: worker.replicas,
      stagingApiInstances: doksStagingApiOverrides.replicas,
      productionApiInstances: api.replicas,
      stagingDatabaseSize: extractVariableDefault(variablesSource, "staging_database_size"),
      productionDatabaseSize: extractVariableDefault(variablesSource, "database_size"),
      connectionBudgetUpgradeTriggerPercent: CONNECTION_BUDGET_UPGRADE_TRIGGER_PERCENT,
    },
  };
}

export function buildPushWakeCapacityEvidence(input) {
  const directListenerSet = new Set(input.directListenerContexts);
  const activeRelaySet = new Set(input.activeRelayContexts);
  const wave2Set = new Set(input.wave2Contexts);
  const missingActiveDirectListenerContexts = input.activeRelayContexts.filter(
    (contextName) => !directListenerSet.has(contextName),
  );
  const missingWave2DirectListenerContexts = input.wave2Contexts.filter(
    (contextName) => !directListenerSet.has(contextName),
  );

  const stagingPgbouncerAllocation = input.platformContextNames.reduce(
    (sum, contextName) => sum + (input.stagingPoolOverrides[contextName] ?? 1),
    0,
  );
  const productionPgbouncerAllocation = input.platformContextNames.reduce(
    (sum, contextName) => sum + (input.productionPoolOverrides[contextName] ?? 1),
    0,
  );
  const lockPoolMax = input.defaults.authPendingRegistrationLockPoolMax;
  if (!Number.isInteger(lockPoolMax) || lockPoolMax < 1) {
    throw new Error(
      `Auth pending-registration lock pool cap is unverified; ${PLATFORM_API_DATABASE_POOLS_PATH} must apply PENDING_REGISTRATION_LOCK_POOL_MAX after every pool override.`,
    );
  }
  // Each API process holds up to the lock pool cap in direct Auth backends; a
  // rolling deploy runs two API generations.
  const lockDemand = (apiInstances) => ({
    poolMax: lockPoolMax,
    apiInstances,
    steadyState: lockPoolMax * input.defaults.apiComponentCount * apiInstances,
    deployOverlap: 2 * lockPoolMax * input.defaults.apiComponentCount * apiInstances,
  });
  const stagingLocks = lockDemand(input.defaults.stagingApiInstances);
  const stagingAllowance =
    input.defaults.stagingDatabaseSize === "db-s-2vcpu-4gb" ? AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE : null;
  const productionLocks = lockDemand(input.defaults.productionApiInstances);
  const { apiWaiterListeners, apiWorkSignalPoolMax, workerWorkSignalPoolMax } = input.defaults;
  if (!Number.isInteger(apiWaiterListeners) || apiWaiterListeners < 0) {
    throw new Error(
      `API waiter demand is unverified; ${PLATFORM_API_DATABASE_POOLS_PATH} must cap the waiter pool of every Terraform api_waiter_contexts entry, and ${PLATFORM_CONTEXT_POOLS_PATH} must apply the cap.`,
    );
  }
  if (
    ![
      apiWorkSignalPoolMax,
      workerWorkSignalPoolMax,
      input.defaults.stagingKedaScalerSessions,
      input.defaults.productionKedaScalerSessions,
    ].every((count) => Number.isInteger(count) && count >= 0)
  ) {
    throw new Error(
      `Direct work-signal demand is unverified; ${PLATFORM_API_DATABASE_POOLS_PATH}, ${PLATFORM_CONTEXT_POOLS_PATH} and ${PLATFORM_WORKER_DATABASE_POOLS_PATH} must build the pools this budget counts, and KEDA sessions must be a whole count.`,
    );
  }
  // Work-signal pools connect past PgBouncer, so each process adds its own backends and a
  // rolling deploy runs two generations of both deployables. KEDA replaces a changed
  // ScaledObject's scaler before the old one has closed, so its sessions double too.
  const workSignalDemand = ({ apiInstances, workerInstances, kedaScaler }) => {
    const api = apiWorkSignalPoolMax * input.defaults.apiComponentCount * apiInstances;
    const worker = workerWorkSignalPoolMax * input.defaults.workerComponentCount * workerInstances;
    const steadyState = api + worker + kedaScaler;
    return {
      apiPoolMax: apiWorkSignalPoolMax,
      apiInstances,
      api,
      workerPoolMax: workerWorkSignalPoolMax,
      workerInstances,
      worker,
      kedaScaler,
      steadyState,
      deployOverlap: 2 * steadyState,
    };
  };
  const stagingWorkSignals = workSignalDemand({
    apiInstances: input.defaults.stagingApiInstances,
    workerInstances: input.defaults.stagingWorkerMaxInstances,
    kedaScaler: input.defaults.stagingKedaScalerSessions,
  });
  const productionWorkSignals = workSignalDemand({
    apiInstances: input.defaults.productionApiInstances,
    workerInstances: input.defaults.productionWorkerInstances,
    kedaScaler: input.defaults.productionKedaScalerSessions,
  });

  const staging = buildEnvironmentBudget({
    environment: "staging",
    databaseSize: input.defaults.stagingDatabaseSize,
    clusterConnectionLimits: input.clusterConnectionLimits,
    upgradeTriggerPercent: input.defaults.connectionBudgetUpgradeTriggerPercent,
    pgbouncerServerBackendAllocation: stagingPgbouncerAllocation,
    directListenerCount: input.directListenerContexts.length,
    apiWaiterListenerDemand: apiWaiterListeners * input.defaults.apiComponentCount * input.defaults.stagingApiInstances,
    bootstrapDemand: 0, // Pre-upgrade bootstrap is a separate quiesced phase, not rolling demand.
    directWorkSignals: stagingWorkSignals,
    authPendingRegistrationLocks: stagingLocks,
    allowance: stagingAllowance,
  });

  // apiPoolDemand and workerPoolDemand, here and for DOKS staging below, are the maximum of one query pool summed
  // over the processes counted. A process keeps such a pool for each database URL (context-pools.ts), so they are
  // a ceiling of clients per database at the pooler, not a total, and no budget here adds them up.
  const productionApiPoolDemand =
    input.defaults.apiDatabasePoolMax * input.defaults.apiComponentCount * input.defaults.productionApiInstances;
  const productionWorkerPoolDemand =
    input.defaults.productionWorkerDatabasePoolMax *
    input.defaults.workerComponentCount *
    input.defaults.productionWorkerInstances;
  // #4655 converged production query traffic onto managed transaction pools, so
  // production now uses the same PgBouncer server-side allocation branch as
  // staging: app pool maxima are client-side only, and the summed production
  // pool sizes are the cluster-backend footprint of pooled query traffic.
  const production = buildEnvironmentBudget({
    environment: "production",
    databaseSize: input.defaults.productionDatabaseSize,
    clusterConnectionLimits: input.clusterConnectionLimits,
    upgradeTriggerPercent: input.defaults.connectionBudgetUpgradeTriggerPercent,
    pgbouncerServerBackendAllocation: productionPgbouncerAllocation,
    directListenerCount: input.directListenerContexts.length,
    apiWaiterListenerDemand:
      apiWaiterListeners * input.defaults.apiComponentCount * input.defaults.productionApiInstances,
    bootstrapDemand: 0,
    directWorkSignals: productionWorkSignals,
    authPendingRegistrationLocks: productionLocks,
    allowance: null,
  });
  const doksStaging = {
    ...buildEnvironmentBudget({
      environment: "staging-doks",
      databaseSize: input.defaults.stagingDatabaseSize,
      clusterConnectionLimits: input.clusterConnectionLimits,
      upgradeTriggerPercent: input.defaults.connectionBudgetUpgradeTriggerPercent,
      pgbouncerServerBackendAllocation: stagingPgbouncerAllocation,
      directListenerCount: input.directListenerContexts.length,
      apiWaiterListenerDemand:
        apiWaiterListeners * input.defaults.apiComponentCount * input.defaults.stagingApiInstances,
      bootstrapDemand: 0,
      directWorkSignals: stagingWorkSignals,
      authPendingRegistrationLocks: stagingLocks,
      allowance: stagingAllowance,
    }),
    queryConnectionMode: "transaction-pool",
    queryConnectionSource:
      "platform-production.yml exports staging DATABASE_URL_* and PLATFORM_CONTROL_DATABASE_URL from digitalocean_database_connection_pool.contexts; waiter, listener, and bootstrap keys remain direct.",
    apiPoolDemand:
      input.defaults.apiDatabasePoolMax * input.defaults.apiComponentCount * input.defaults.stagingApiInstances,
    workerPoolDemand: input.defaults.doksStagingWorkerDatabasePoolMax * input.defaults.workerComponentCount,
    workerCapacity: {
      databasePoolMax: input.defaults.doksStagingWorkerDatabasePoolMax,
      previousDatabasePoolMax: input.defaults.baseWorkerDatabasePoolMax,
      configuredRunnerConcurrency:
        input.defaults.doksStagingProjectionMaxConcurrentRunners +
        input.defaults.doksStagingJobMaxConcurrentRunners +
        1 +
        1 +
        1 +
        1 +
        1 +
        input.defaults.doksStagingWakeMaxConcurrentRunners,
      wakeMaxConcurrentRunners: input.defaults.doksStagingWakeMaxConcurrentRunners,
      wakeStandardLaneRunnerCount: input.defaults.doksStagingWakeStandardLaneRunnerCount,
      steadyStatePoolDelta: 0,
      deployOverlapPoolDelta: 0,
    },
  };

  const activeDirectListenerExpansion = evaluateExpansion({
    currentOverlapDemand: production.deployOverlap.total + NATIVE_HOST_PASS_SESSIONS,
    limit: production.limit,
    upgradeTriggerPercent: production.upgradeTriggerPercent,
    additionalListenerContexts: missingActiveDirectListenerContexts,
    clusterConnectionLimits: input.clusterConnectionLimits,
  });
  const wave2DirectListenerExpansion = evaluateExpansion({
    currentOverlapDemand: production.deployOverlap.total + NATIVE_HOST_PASS_SESSIONS,
    limit: production.limit,
    upgradeTriggerPercent: production.upgradeTriggerPercent,
    additionalListenerContexts: missingWave2DirectListenerContexts,
    clusterConnectionLimits: input.clusterConnectionLimits,
  });

  const recommendedDatabaseSize =
    wave2DirectListenerExpansion.requiredDatabaseSize ?? activeDirectListenerExpansion.requiredDatabaseSize;

  if (
    !wave2DirectListenerExpansion.fitsUpgradeTrigger &&
    !recommendedDatabaseSize &&
    wave2DirectListenerExpansion.additionalListenerContextCount > 0
  ) {
    throw new Error("No budgeted database tier can fit the direct listener expansion.");
  }

  return {
    schemaVersion: PUSH_WAKE_CAPACITY_EVIDENCE_VERSION,
    checkedAt: input.checkedAt,
    issueNumbers: [1363, 1364, 4633, 4762],
    sourcePaths: input.sourcePaths,
    terraformDefaults: {
      platformContextCount: input.platformContextNames.length,
      directListenerContexts: input.directListenerContexts,
      apiWaiterContexts: input.apiWaiterContexts,
      apiWaiterListenersPerProcess: apiWaiterListeners,
      activeRegistryRelayContexts: input.activeRelayContexts,
      wave2Contexts: input.wave2Contexts,
      apiDatabasePoolMax: input.defaults.apiDatabasePoolMax,
      apiComponentCount: input.defaults.apiComponentCount,
      productionWorkerDatabasePoolMax: input.defaults.productionWorkerDatabasePoolMax,
      doksStagingWorkerDatabasePoolMax: input.defaults.doksStagingWorkerDatabasePoolMax,
      workerComponentCount: input.defaults.workerComponentCount,
      bootstrapDatabasePoolMax: input.defaults.bootstrapDatabasePoolMax,
      clusterConnectionLimits: input.clusterConnectionLimits,
      connectionBudgetUpgradeTriggerPercent: input.defaults.connectionBudgetUpgradeTriggerPercent,
    },
    environments: {
      staging,
      doksStaging,
      production: {
        ...production,
        apiPoolDemand: productionApiPoolDemand,
        workerPoolDemand: productionWorkerPoolDemand,
      },
    },
    registryToInfrastructureGap: {
      activeRelayContextsWithoutDirectListenerUrls: missingActiveDirectListenerContexts,
      wave2ContextsWithoutDirectListenerUrls: missingWave2DirectListenerContexts,
      note: "Registry relay fan-out can run catch-up passes without direct LISTEN URLs; production push enablement needs budgeted direct listener URLs before relying on notification wake latency.",
    },
    expansionDecision: {
      posture: wave2DirectListenerExpansion.fitsUpgradeTrigger
        ? "wave-2-direct-listeners-fit-current-tier"
        : "hold-wave-2-direct-listeners-until-tier-or-overlap-decision",
      nativeHostPassSessions: NATIVE_HOST_PASS_SESSIONS,
      productionAdditionalDirectListenerContextsAtCurrentTier:
        production.deployOverlap.additionalDirectListenerContextsAtCurrentTier,
      activeRegistryDirectListenerExpansion: activeDirectListenerExpansion,
      wave2DirectListenerExpansion,
      recommendedDatabaseSize,
      alternatives: [
        "Scale production database_size to the recommended budgeted tier before direct wave-2 listener URLs are added.",
        "Keep production direct LISTEN sources at wave 1 and let additional active registry sources rely on catch-up until a tier decision lands.",
        "Relax the rolling-deploy overlap model only with deployed evidence that old/new proof-mode component families and listener generations cannot overlap at the same backend demand.",
        "Reduce API/worker pool maxima or production instance counts only if the route and worker capacity evidence proves that does not create a freshness or availability regression.",
      ],
    },
    volumeLoadProofPosture: {
      posture: "not-proven-by-this-ci-evidence",
      note: "This record proves the checked-in connection budget and listener expansion decision only. Production-like volume load proof for #1363 still requires live load evidence or a dedicated load environment.",
    },
    redaction: {
      secrets: "not-read",
      databaseUrls: "not-read",
      liveEnvironmentAccess: "not-used",
    },
  };
}

export function renderPushWakeCapacityMarkdown(evidence) {
  const production = evidence.environments.production;
  const doksStaging = evidence.environments.doksStaging;
  const wave2 = evidence.expansionDecision.wave2DirectListenerExpansion;
  const active = evidence.expansionDecision.activeRegistryDirectListenerExpansion;
  const posture = (label, budget) =>
    `- ${label}: ${budget.total}/${budget.limit} (base ${budget.base} + ${budget.locks} Auth pending-registration direct locks; headroom ${budget.headroom})`;
  const trigger = ({ upgradeTrigger, limit, upgradeTriggerPercent, deployOverlap }) => {
    const { allowance, upgradeTriggerHeadroom } = deployOverlap;
    const detail = allowance
      ? `non-lock headroom ${upgradeTriggerHeadroom}, allowance \`${allowance}\``
      : `headroom ${upgradeTriggerHeadroom}, no allowance`;
    return `- Tier-upgrade trigger: ${upgradeTrigger}/${limit} (${upgradeTriggerPercent}%; ${detail})`;
  };
  const workSignals = ({ directWorkSignals: demand }) =>
    `- Direct work-signal backends: ${demand.steadyState} steady, ${demand.deployOverlap} rolling (API ${demand.apiPoolMax} × ${demand.apiInstances}, worker ${demand.workerPoolMax} × ${demand.workerInstances}, KEDA scaler ${demand.kedaScaler}; two generations while rolling)`;
  return [
    "# Push-Wake Capacity Evidence",
    "",
    `Schema: \`${evidence.schemaVersion}\``,
    `Checked at: ${evidence.checkedAt}`,
    `Issues: ${evidence.issueNumbers.map((issue) => `#${issue}`).join(", ")}`,
    "",
    "## Production Connection Budget",
    "",
    `- Database tier: \`${production.databaseSize}\` (${production.limit} backend budget)`,
    posture("Steady state", production.steadyState),
    posture("Rolling-deploy overlap", production.deployOverlap),
    trigger(production),
    workSignals(production),
    `- Additional direct listener contexts that fit current tier during overlap: ${production.deployOverlap.additionalDirectListenerContextsAtCurrentTier}`,
    `- Additional direct listener contexts before upgrade trigger: ${production.deployOverlap.additionalDirectListenerContextsBeforeUpgradeTrigger}`,
    "",
    "## DOKS Staging Connection Budget",
    "",
    `- Query connection mode: \`${doksStaging.queryConnectionMode}\``,
    `- Worker pool: ${doksStaging.workerCapacity.previousDatabasePoolMax} -> ${doksStaging.workerCapacity.databasePoolMax}; wake max ${doksStaging.workerCapacity.wakeMaxConcurrentRunners}; standard lane ${doksStaging.workerCapacity.wakeStandardLaneRunnerCount}`,
    posture("Steady state", doksStaging.steadyState),
    posture("Rolling-deploy overlap", doksStaging.deployOverlap),
    trigger(doksStaging),
    workSignals(doksStaging),
    "",
    "## Listener Expansion Decision",
    "",
    `- Current direct listener contexts: ${evidence.terraformDefaults.directListenerContexts.join(", ")}`,
    `- Active registry relay contexts without direct listener URLs: ${active.additionalListenerContexts.join(", ") || "none"}`,
    `- Wave-2 contexts without direct listener URLs: ${wave2.additionalListenerContexts.join(", ") || "none"}`,
    `- Wave-2 rolling-deploy overlap: ${wave2.expandedOverlapDemand}/${production.limit} (${wave2.fitsUpgradeTrigger ? "within" : "above"} the ${wave2.upgradeTrigger} tier-upgrade trigger; counts ${evidence.expansionDecision.nativeHostPassSessions} native host sessions the totals above leave out)`,
    `- Posture: **${evidence.expansionDecision.posture}**`,
    `- Recommended database size for wave-2 direct listeners: \`${evidence.expansionDecision.recommendedDatabaseSize ?? "current-tier"}\``,
    "",
    "## Scope",
    "",
    evidence.volumeLoadProofPosture.note,
    "",
  ].join("\n");
}

function buildEnvironmentBudget(input) {
  const limit = input.clusterConnectionLimits[input.databaseSize] ?? 0;
  const upgradeTrigger = Math.floor((limit * input.upgradeTriggerPercent) / 100);
  const steadyTotal =
    input.pgbouncerServerBackendAllocation +
    input.directListenerCount +
    input.directWorkSignals.steadyState +
    input.bootstrapDemand;
  const deployOverlapTotal =
    input.pgbouncerServerBackendAllocation +
    2 * input.directListenerCount +
    2 * input.apiWaiterListenerDemand +
    input.directWorkSignals.deployOverlap +
    input.bootstrapDemand;
  const steadyTotalWithWaiters = steadyTotal + input.apiWaiterListenerDemand;
  const locks = input.authPendingRegistrationLocks;
  const allowance = input.allowance;
  const overlapTotal = deployOverlapTotal + locks.deployOverlap;
  // The named allowance covers only lock backends: listener growth must keep
  // non-lock demand under the trigger and the total under the allowance.
  const triggerRoom =
    (allowance
      ? Math.min(upgradeTrigger - deployOverlapTotal, allowance.maxRollingTotal - overlapTotal)
      : upgradeTrigger - overlapTotal) - NATIVE_HOST_PASS_SESSIONS;

  return {
    environment: input.environment,
    databaseSize: input.databaseSize,
    limit,
    upgradeTriggerPercent: input.upgradeTriggerPercent,
    upgradeTrigger,
    pgbouncerServerBackendAllocation: input.pgbouncerServerBackendAllocation,
    directListenerCount: input.directListenerCount,
    apiWaiterListenerDemand: input.apiWaiterListenerDemand,
    directWorkSignals: input.directWorkSignals,
    bootstrapDemand: input.bootstrapDemand,
    authPendingRegistrationLocks: locks,
    steadyState: budgetPosture(steadyTotalWithWaiters, locks.steadyState, limit),
    deployOverlap: {
      ...budgetPosture(deployOverlapTotal, locks.deployOverlap, limit),
      upgradeTriggerHeadroom: upgradeTrigger - (allowance ? deployOverlapTotal : overlapTotal),
      allowance: allowance?.name ?? null,
      additionalDirectListenerContextsAtCurrentTier: Math.max(
        0,
        Math.floor((limit - overlapTotal - NATIVE_HOST_PASS_SESSIONS) / 2),
      ),
      additionalDirectListenerContextsBeforeUpgradeTrigger: Math.max(0, Math.floor(triggerRoom / 2)),
    },
  };
}

function budgetPosture(base, locks, limit) {
  const total = base + locks;
  return {
    base,
    locks,
    total,
    limit,
    headroom: limit - total,
    fits: total <= limit,
  };
}

function evaluateExpansion(input) {
  const additionalOverlapDemand = 2 * input.additionalListenerContexts.length;
  const expandedOverlapDemand = input.currentOverlapDemand + additionalOverlapDemand;
  // A rolling deploy must stay at or under the tier's trigger, not only its hard limit.
  const triggerFor = (limit) => Math.floor((limit * input.upgradeTriggerPercent) / 100);
  const upgradeTrigger = triggerFor(input.limit);
  const requiredDatabaseSize =
    expandedOverlapDemand <= upgradeTrigger
      ? null
      : (Object.entries(input.clusterConnectionLimits)
          .sort(([, left], [, right]) => left - right)
          .find(([, limit]) => expandedOverlapDemand <= triggerFor(limit))?.[0] ?? null);

  return {
    additionalListenerContexts: input.additionalListenerContexts,
    additionalListenerContextCount: input.additionalListenerContexts.length,
    additionalOverlapDemand,
    expandedOverlapDemand,
    fitsCurrentTier: expandedOverlapDemand <= input.limit,
    upgradeTrigger,
    fitsUpgradeTrigger: expandedOverlapDemand <= upgradeTrigger,
    requiredDatabaseSize,
  };
}

export function readSourceContextWakeRegistryShards(directory) {
  return readdirSync(directory)
    .filter((fileName) => fileName.endsWith(".ts"))
    .sort()
    .map((fileName) => readFileSync(join(directory, fileName), "utf8"));
}

export function parseSourceContextWakeRegistryEntries(source) {
  return source
    .split(/registryEntry\(\{/)
    .slice(1)
    .map((chunk) => ({
      sourceContextName: extractStringProperty(chunk, "sourceContextName"),
      rolloutState: extractStringProperty(chunk, "rolloutState"),
      rolloutWave: extractStringProperty(chunk, "rolloutWave"),
      eventStoreWakeNotificationsEnabled: extractBooleanProperty(chunk, "eventStoreWakeNotifications"),
      relayFanOutEnabled: extractBooleanProperty(chunk, "relayFanOut"),
    }))
    .filter((entry) => entry.sourceContextName);
}

function extractStringList(source, localName) {
  const match = new RegExp(`${escapeRegExp(localName)}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(source);
  if (!match) {
    throw new Error(`Could not find Terraform string list local '${localName}'.`);
  }
  return [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
}

function extractNumberMap(source, localName) {
  const match = new RegExp(`${escapeRegExp(localName)}\\s*=\\s*(?:merge\\([^{}]*,\\s*)?\\{([\\s\\S]*?)\\n\\s*\\}`).exec(
    source,
  );
  if (!match) {
    throw new Error(`Could not find Terraform number map local '${localName}'.`);
  }
  return Object.fromEntries(
    [...match[1].matchAll(/"?([A-Za-z0-9_-]+)"?\s+=\s+(\d+)/g)].map((entry) => [entry[1], Number(entry[2])]),
  );
}

function extractVariableDefault(source, variableName) {
  const match = new RegExp(`variable "${escapeRegExp(variableName)}" \\{([\\s\\S]*?)\\n\\}`).exec(source);
  if (!match) {
    throw new Error(`Could not find Terraform variable '${variableName}'.`);
  }
  const defaultMatch = /default\s+=\s+"([^"]+)"/.exec(match[1]);
  if (!defaultMatch) {
    throw new Error(`Could not find Terraform default for variable '${variableName}'.`);
  }
  return defaultMatch[1];
}

function extractStringProperty(source, propertyName) {
  return new RegExp(`${escapeRegExp(propertyName)}:\\s*"([^"]+)"`).exec(source)?.[1] ?? null;
}

function extractBooleanProperty(source, propertyName) {
  return new RegExp(`${escapeRegExp(propertyName)}:\\s*(true|false)`).exec(source)?.[1] === "true";
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function main(argv) {
  const options = parsePushWakeCapacityArgs(argv);
  if (!["json", "markdown"].includes(options.format)) {
    console.error("--format must be 'json' or 'markdown'.");
    return 2;
  }

  try {
    const input = loadPushWakeCapacityInputs(options.repoRoot);
    const evidence = buildPushWakeCapacityEvidence({ ...input, checkedAt: options.checkedAt });
    if (options.format === "markdown") {
      console.log(renderPushWakeCapacityMarkdown(evidence));
      return 0;
    }
    await writeJsonRecord(options.outPath, evidence);
    console.log(`Wrote push-wake capacity evidence to ${options.outPath}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
