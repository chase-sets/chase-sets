#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE,
  buildPushWakeCapacityEvidence,
  loadPushWakeCapacityInputs,
} from "./push-wake-capacity-evidence.mjs";
import {
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "./render-platform-helm-values.mjs";
import { buildScenarioSeedJobManifest } from "./platform-kubernetes-deployment.mjs";
import {
  loadNativeProjectionGroups,
  sharedGroupSources,
} from "../deployables/platform-worker/src/native-shared-groups.ts";

const stagingGroup = "platform-deploy-staging";
const CONNECTION_LEDGER_PATH = "docs/architecture/push-wake-connection-budget.md";
// A killed pod still takes a few seconds to leave the pod list.
const QUIESCE_POD_REMOVAL_MARGIN_SECONDS = 15;

/** The ledger row that records the named staging allowance; the envelope trusts no other source. */
export function pendingRegistrationLockAllowanceLedgerRow(allowance = AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE) {
  return `| ${allowance.name} | ${allowance.environment} only | non-lock rolling ≤ ${allowance.maxNonLockRolling}, locks ≤ ${allowance.maxLockBackends}, rolling total ≤ ${allowance.maxRollingTotal}, every phase ≤ the tier limit |`;
}

/**
 * The direct sessions one admitted native host pass opens: three for the category,
 * search and picker projections and a single-source shared group (a source, the
 * target and control), and for a multi-source shared group one per source plus the
 * target and control. Groups are parsed as the worker parses them, so an unknown,
 * repeated or host-less group is refused rather than counted as three.
 */
export function nativeHostPassSessions(groups, native) {
  const names = loadNativeProjectionGroups(groups, native ? "native" : "off");
  return Math.max(3, ...names.map((name) => sharedGroupSources(name).length + 2));
}

export function loadStagingConnectionEnvelopeInputs(repoRoot = process.cwd()) {
  const readWorkflow = (name) => parseYaml(readFileSync(resolve(repoRoot, `.github/workflows/${name}.yml`), "utf8"));
  const values = buildPlatformHelmValues({ repoRoot });
  const stagingWorker = buildPlatformHelmStagingValues().components["platform-worker"];
  const stagingWorkerAutoscaling = stagingWorker.autoscaling;
  const productionWorkerReplicas = values.components["platform-worker"].replicas;
  const productionWorker = buildPlatformHelmProductionValues({ repoRoot }).components["platform-worker"];
  const bootstrap = values.components["platform-bootstrap"];
  const bootstrapSource = readFileSync(resolve(repoRoot, "deployables/platform-api/src/bootstrap.ts"), "utf8");
  const seedPoolsSource = readFileSync(resolve(repoRoot, "deployables/platform-api/src/database-pools.ts"), "utf8");
  const workerPoolsSource = readFileSync(
    resolve(repoRoot, "deployables/platform-worker/src/database-pools.ts"),
    "utf8",
  );
  const workerStartupSource = readFileSync(resolve(repoRoot, "deployables/platform-worker/src/main.ts"), "utf8");
  const categoryHostSource = readFileSync(
    resolve(repoRoot, "deployables/platform-worker/src/discovery-category-host.ts"),
    "utf8",
  ).replace(/\s+/gu, " ");
  const manifest = buildScenarioSeedJobManifest({
    repoRoot,
    values,
    image: `registry.digitalocean.com/chase-sets/chase-sets-platform@sha256:${"a".repeat(64)}`,
    managedPostgresCaSha256: "a".repeat(64),
    envOverrides: { DEPLOYMENT_ENVIRONMENT: "staging" },
  });
  const advisory = readWorkflow("platform-staging-advisory-evidence");
  const deploy = readWorkflow("platform-production");
  const representative = readWorkflow("platform-staging-representative-commerce-state");
  const fixtures = readWorkflow("platform-staging-admin-qa-actor-fixtures");
  const seedStep = advisory.jobs["staging-advisory-evidence"].steps.find(
    (step) => step.name === "Seed staging Kubernetes scenario data",
  );
  const advisorySteps = advisory.jobs["staging-advisory-evidence"].steps;
  const awaitStep = advisorySteps.find((step) => step.name === "Await staging scenario-seed Job termination");
  const awaitRun = String(awaitStep?.run ?? "");
  const advisoryResumesWorkerBeforeRbacRemoval =
    awaitRun.includes("scenario-seed-release") &&
    awaitRun.indexOf("scenario-seed-release") < awaitRun.indexOf("kubectl delete rolebinding,role,serviceaccount");
  const seedEnv = manifest.spec.template.spec.containers[0].env;
  const groupFor = (workflow, job) => workflow.jobs[job]?.concurrency?.group ?? workflow.concurrency?.group;
  const doesNotCancel = (workflow, job) =>
    (workflow.jobs[job]?.concurrency ?? workflow.concurrency)?.["cancel-in-progress"] === false;
  const capacityInputs = loadPushWakeCapacityInputs(repoRoot);
  const capacity = buildPushWakeCapacityEvidence(capacityInputs);
  const tableCells = (row) =>
    row
      .trim()
      .split("|")
      .map((cell) => cell.trim())
      .join("|");
  const ledgerRows = readFileSync(resolve(repoRoot, CONNECTION_LEDGER_PATH), "utf8").split(/\r?\n/).map(tableCells);
  return {
    lockPoolMax: capacityInputs.defaults.authPendingRegistrationLockPoolMax,
    stagingApiReplicas: capacityInputs.defaults.stagingApiInstances,
    productionApiReplicas: capacityInputs.defaults.productionApiInstances,
    allowance: {
      ...AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE,
      verified: ledgerRows.includes(tableCells(pendingRegistrationLockAllowanceLedgerRow())),
    },
    productionListenerExpansionDemand: capacity.expansionDecision.wave2DirectListenerExpansion.additionalOverlapDemand,
    pooled: capacity.environments.doksStaging.pgbouncerServerBackendAllocation,
    relays: capacity.environments.doksStaging.directListenerCount,
    waiters: capacity.environments.doksStaging.apiWaiterListenerDemand,
    limit: capacity.environments.doksStaging.limit,
    trigger: capacity.environments.doksStaging.upgradeTrigger,
    productionPooled: capacity.environments.production.pgbouncerServerBackendAllocation,
    productionRelays: capacity.environments.production.directListenerCount,
    productionWaiters: capacity.environments.production.apiWaiterListenerDemand,
    productionLimit: capacity.environments.production.limit,
    productionTrigger: capacity.environments.production.upgradeTrigger,
    directUrls: new Set(
      bootstrap.env
        .filter(
          (entry) =>
            entry.secretKey?.startsWith("BOOTSTRAP_DATABASE_URL_") ||
            entry.secretKey === "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL",
        )
        .map((entry) => entry.secretKey),
    ).size,
    contextCount: capacity.terraformDefaults.platformContextCount,
    bootstrapPoolMax: Number(bootstrap.env.find((entry) => entry.name === "DATABASE_POOL_MAX")?.value),
    scenarioPoolMax: Number(seedEnv.find((entry) => entry.name === "DATABASE_POOL_MAX")?.value),
    seedPoolsCapped: /function createSeedCommandPools\([^)]*\)\s*\{[\s\S]*?const poolOptions = \{[^}]*max: 1 \}/.test(
      seedPoolsSource,
    ),
    workerSettlementBootstrapPoolMax: Number(
      workerPoolsSource.match(/export function createSettlementBootstrapPool\([^)]*\)\s*\{[\s\S]*?max:\s*(\d+)/)?.[1],
    ),
    workerMaxConcurrentStarts: stagingWorkerAutoscaling.enabled ? stagingWorkerAutoscaling.maxReplicaCount : NaN,
    productionWorkerMaxConcurrentStarts:
      Number.isInteger(productionWorkerReplicas) && productionWorkerReplicas > 0 ? productionWorkerReplicas + 1 : NaN,
    workerSettlementBootstrapBound:
      values.components["platform-worker"].env.some(
        (entry) =>
          entry.name === "BOOTSTRAP_DATABASE_URL_SETTLEMENT" && entry.secretKey === "BOOTSTRAP_DATABASE_URL_SETTLEMENT",
      ) &&
      workerStartupSource.includes("createSettlementBootstrapPool(config)") &&
      workerStartupSource.includes("bootstrapContextDatabase(settlementModule, settlementBootstrapPool)") &&
      workerStartupSource.includes("closeContextPools({ settlementBootstrapPool })"),
    // The native category host holds three direct sessions (Catalog, Discovery,
    // control) only while admitted, and one admission spans the fleet. A starting
    // worker holds that admission from before its direct Settlement bootstrap pool
    // until its host's first verification (one session at a time) is over.
    nativeCategoryHost: stagingWorker.env.some(
      (entry) => entry.name === "WORKER_DISCOVERY_CATEGORY_HOST" && entry.value === "native",
    ),
    productionNativeCategoryHost: (productionWorker.env ?? []).some(
      (entry) => entry.name === "WORKER_DISCOVERY_CATEGORY_HOST" && entry.value === "native",
    ),
    // The shared groups each rendered worker hands to the same host, under the same admission.
    nativeProjectionGroups:
      stagingWorker.env.find((entry) => entry.name === "WORKER_NATIVE_PROJECTION_GROUPS")?.value ?? "",
    productionNativeProjectionGroups:
      (productionWorker.env ?? []).find((entry) => entry.name === "WORKER_NATIVE_PROJECTION_GROUPS")?.value ?? "",
    nativeCategoryHostAdmitted:
      categoryHostSource.includes(
        'export const DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE = "projection-host-admission:"',
      ) &&
      categoryHostSource.includes(
        "port: admittedHostPort( timedHostPort( createCategoryProjectionSocket(() => input.host.socket), observe, ), input.admission, ),",
      ) &&
      // The search projection, when the host serves it, holds the same admission.
      categoryHostSource.includes(
        'port: admittedHostPort( timedHostPort( createProjectionSocket(() => search.socket, "search"), observe, ), input.admission, ),',
      ) &&
      // So does the Saved List picker projection.
      categoryHostSource.includes(
        'port: admittedHostPort( timedHostPort( createProjectionSocket(() => picker.socket, "picker"), observe, ), input.admission, ),',
      ) &&
      // And every shared group, single- or multi-source.
      categoryHostSource.includes(
        "port: admittedHostPort( timedHostPort( createProjectionSocket(() => served.socket, name), observe, ), input.admission, ),",
      ) &&
      categoryHostSource.includes(
        "port: admittedGroupPort( timedGroupPort( createGroupProjectionSocket(() => served.socket, name, binding.members.length), observe, ), input.admission, ),",
      ) &&
      categoryHostSource.includes("logger: input.logger, admission });") &&
      categoryHostSource.includes("const end = await admission.start(() => uptimeMs() >= deadlineMs);") &&
      // Every mode waits, so a rollout that turns the host off stays inside the bound.
      categoryHostSource.includes(
        'return input.mode === "native" ? { mode: "native", admission, end } : { mode: "off", end };',
      ) &&
      categoryHostSource.includes("if (await startWaiting().catch(() => false)) return false;") &&
      categoryHostSource.includes("leaseName: DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE,") &&
      categoryHostSource.includes(
        "} finally { // The first verification is over, or the host is stopped. await startup.end(); }",
      ) &&
      workerStartupSource.indexOf("await admitDiscoveryCategoryStartup(") > 0 &&
      workerStartupSource.indexOf("await admitDiscoveryCategoryStartup(") <
        workerStartupSource.indexOf("createSettlementBootstrapPool(config)") &&
      workerStartupSource.includes("startup: discoveryCategoryStartup,") &&
      /\}\s*catch \(error\) \{\s*\/\/[^\n]*\n\s*await discoveryCategoryStartup\.end\(\);\s*throw error;\s*\}/u.test(
        workerStartupSource,
      ),
    // Kubernetes' default when a component sets none.
    workerTerminationGraceSeconds: stagingWorker.terminationGracePeriodSeconds ?? 30,
    productionWorkerTerminationGraceSeconds:
      productionWorker.terminationGracePeriodSeconds ??
      values.components["platform-worker"].terminationGracePeriodSeconds ??
      30,
    bootstrapQuiesceTimeoutSeconds: Number(bootstrap.job?.quiesce?.timeoutSeconds),
    scenarioQuiesceTimeoutSeconds: Number(
      seedEnv.find((entry) => entry.name === "CHASE_SETS_QUIESCE_TIMEOUT_SECONDS")?.value,
    ),
    scenarioRestoresWorkers: seedEnv.some(
      (entry) => entry.name === "CHASE_SETS_QUIESCE_RESTORE_ON_SUCCESS" && entry.value === "true",
    ),
    scenarioQuiescesWorkers: Boolean(seedStep?.run?.includes("--quiesce-workers true")),
    advisoryResumesWorkerBeforeRbacRemoval,
    advisoryAwaitsSeedJobTermination:
      Boolean(awaitStep) &&
      advisorySteps.indexOf(awaitStep) === advisorySteps.indexOf(seedStep) + 1 &&
      String(awaitStep.if ?? "").includes("always()") &&
      String(awaitStep.if ?? "").includes("steps.scenario_seed.outcome != 'skipped'") &&
      awaitRun.includes("app.kubernetes.io/component=scenario-seed") &&
      awaitRun.includes("kubectl get job") &&
      awaitRun.includes("kubectl get pods") &&
      awaitRun.includes('[ -z "$active" ]') &&
      awaitRun.includes("--cascade=foreground --wait=true") &&
      advisoryResumesWorkerBeforeRbacRemoval &&
      awaitRun.includes("chase-sets.com/scenario-seed-job=${job}") &&
      awaitRun.includes("kubectl delete rolebinding,role,serviceaccount"),
    bootstrapQuiescesWorkers:
      bootstrap.job?.quiesce?.enabled === true && bootstrap.job.quiesce.targetComponents?.includes("platform-worker"),
    bootstrapBeforeRollout: bootstrap.job?.hook?.events?.includes("pre-upgrade"),
    bootstrapUsesDedicatedLockPool:
      bootstrapSource.includes("createSeedCommandPools(config)") &&
      bootstrapSource.includes("schemaBootstrapLockPool: pools.schemaBootstrapLockPool"),
    bootstrapUsesFullSpanLock:
      bootstrapSource.includes("withSchemaBootstrapLock(") &&
      bootstrapSource.includes('await runBootstrapPhase("seed-api-host"'),
    serializedGroups: [
      groupFor(advisory, "staging-advisory-evidence"),
      groupFor(deploy, "deploy-staging"),
      groupFor(deploy, "reconcile-managed-postgres-ca-staging"),
      groupFor(representative, "refresh-representative-commerce-state"),
      groupFor(fixtures, "provision-admin-qa-actor-fixtures"),
    ],
    serializedJobsDoNotCancel: [
      doesNotCancel(advisory, "staging-advisory-evidence"),
      doesNotCancel(deploy, "deploy-staging"),
      doesNotCancel(deploy, "reconcile-managed-postgres-ca-staging"),
      doesNotCancel(representative, "refresh-representative-commerce-state"),
      doesNotCancel(fixtures, "provision-admin-qa-actor-fixtures"),
    ].every(Boolean),
    dispatchesWithinDeploy: deploy.jobs["deploy-staging"].steps.some(
      (step) => step.name === "Dispatch advisory staging evidence",
    ),
  };
}

export function enforceStagingConnectionEnvelope(input) {
  if (!input.advisoryAwaitsSeedJobTermination || !input.advisoryResumesWorkerBeforeRbacRemoval) {
    throw new Error(
      "Advisory scenario seed must await its Job termination and owner-fenced release before RBAC removal.",
    );
  }
  if (input.directUrls !== input.contextCount || input.directUrls < 1) {
    throw new Error("Staging bootstrap direct URL inventory does not match the context/control budget.");
  }
  if (
    !input.bootstrapQuiescesWorkers ||
    !input.bootstrapBeforeRollout ||
    !input.bootstrapUsesDedicatedLockPool ||
    !input.bootstrapUsesFullSpanLock ||
    !input.seedPoolsCapped ||
    !input.scenarioQuiescesWorkers ||
    !input.scenarioRestoresWorkers ||
    !input.dispatchesWithinDeploy ||
    !input.serializedJobsDoNotCancel ||
    input.serializedGroups[0] !== "platform-staging-advisory-evidence" ||
    input.serializedGroups.slice(1).some((group) => group !== stagingGroup)
  ) {
    throw new Error(
      "Staging bootstrap, advisory owner-fenced seed yield, and rollout must retain their enforced phases.",
    );
  }
  if (
    !Number.isInteger(input.bootstrapPoolMax) ||
    input.bootstrapPoolMax < 1 ||
    input.scenarioPoolMax !== input.bootstrapPoolMax
  ) {
    throw new Error("Staging bootstrap and advisory Jobs must share a positive per-URL direct pool cap.");
  }
  if (
    !input.workerSettlementBootstrapBound ||
    !Number.isInteger(input.workerSettlementBootstrapPoolMax) ||
    input.workerSettlementBootstrapPoolMax < 1 ||
    !Number.isInteger(input.workerMaxConcurrentStarts) ||
    input.workerMaxConcurrentStarts < 1 ||
    !Number.isInteger(input.productionWorkerMaxConcurrentStarts) ||
    input.productionWorkerMaxConcurrentStarts < 1
  ) {
    throw new Error(
      "Staging worker Settlement bootstrap must retain its direct Secret binding, positive pool cap, and positive concurrent-start bounds.",
    );
  }
  if (
    !Number.isInteger(input.lockPoolMax) ||
    input.lockPoolMax < 1 ||
    !Number.isInteger(input.stagingApiReplicas) ||
    input.stagingApiReplicas < 1 ||
    !Number.isInteger(input.productionApiReplicas) ||
    input.productionApiReplicas < 1
  ) {
    throw new Error(
      "Auth pending-registration lock demand needs the verified factory cap and positive canonical API replicas.",
    );
  }
  const allowance = input.allowance ?? null;
  if (allowance) {
    if (allowance.environment !== "staging") {
      throw new Error(`The ${AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE.name} allowance is staging-only.`);
    }
    if (!(allowance.maxLockBackends > 0)) {
      throw new Error(
        `The ${AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE.name} allowance must bound counted lock backends.`,
      );
    }
    if (
      !allowance.verified ||
      Object.entries(AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE).some(([key, value]) => allowance[key] !== value)
    ) {
      throw new Error(
        `The ${AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE.name} allowance is unverified; ${CONNECTION_LEDGER_PATH} must record it unchanged.`,
      );
    }
  }
  const bootstrap = input.directUrls * input.bootstrapPoolMax + 1; // Dedicated seed schema-lock pool.
  if ((input.nativeCategoryHost || input.productionNativeCategoryHost) && !input.nativeCategoryHostAdmitted) {
    throw new Error(
      "The native Discovery category host needs one fleet-wide admission for its direct sessions, held by each starting worker across its Settlement bootstrap pool and the host's first verification.",
    );
  }
  if (
    ![
      input.workerTerminationGraceSeconds,
      input.productionWorkerTerminationGraceSeconds,
      input.bootstrapQuiesceTimeoutSeconds,
      input.scenarioQuiesceTimeoutSeconds,
    ].every((seconds) => Number.isInteger(seconds) && seconds > 0)
  ) {
    throw new Error("Worker termination graces and quiesce timeouts must be positive whole seconds.");
  }
  // One admitted holder across the fleet: a host pass (three sessions, or a
  // multi-source shared group's sources plus target and control) or a starting
  // worker's direct Settlement bootstrap pool. Workers are quiesced in bootstrap
  // and advisory phases.
  const hostPass = nativeHostPassSessions(input.nativeProjectionGroups ?? "", input.nativeCategoryHost);
  const productionHostPass = nativeHostPassSessions(
    input.productionNativeProjectionGroups ?? "",
    input.productionNativeCategoryHost,
  );
  const categoryHost = input.nativeCategoryHost ? Math.max(hostPass, input.workerSettlementBootstrapPoolMax) : 0;
  const productionCategoryHost = input.productionNativeCategoryHost
    ? Math.max(productionHostPass, input.workerSettlementBootstrapPoolMax)
    : 0;
  // A quiesce stops waiting for pods at its timeout and starts its Job anyway. If
  // that can come before a draining worker's grace ends, the Job can run beside the
  // old generation's listener relays and its admitted host pass.
  const drainOverlap = (quiesceTimeoutSeconds, graceSeconds, overlap) =>
    quiesceTimeoutSeconds >= graceSeconds + QUIESCE_POD_REMOVAL_MARGIN_SECONDS ? 0 : overlap;
  const drains = {
    advisory: drainOverlap(
      input.scenarioQuiesceTimeoutSeconds,
      input.workerTerminationGraceSeconds,
      input.relays + categoryHost,
    ),
    bootstrap: drainOverlap(
      input.bootstrapQuiesceTimeoutSeconds,
      input.workerTerminationGraceSeconds,
      input.relays + categoryHost,
    ),
  };
  const productionDrains = {
    bootstrap: drainOverlap(
      input.bootstrapQuiesceTimeoutSeconds,
      input.productionWorkerTerminationGraceSeconds,
      input.productionRelays + productionCategoryHost,
    ),
  };
  const workerStarts = input.nativeCategoryHost
    ? 0
    : input.workerMaxConcurrentStarts * input.workerSettlementBootstrapPoolMax;
  // With the host native, starting workers hold the same admission as host passes.
  const productionWorkerStarts = input.productionNativeCategoryHost
    ? 0
    : input.productionWorkerMaxConcurrentStarts * input.workerSettlementBootstrapPoolMax;
  const baseline = input.pooled + input.relays + input.waiters + categoryHost;
  const seed = 26; // The seed regression pins 25 query URLs and a separate direct lock pool at max 1.
  // Each API process holds up to the lock pool cap; a rolling deploy runs two API generations.
  const locks = {
    poolMax: input.lockPoolMax,
    apiReplicas: input.stagingApiReplicas,
    steady: input.lockPoolMax * input.stagingApiReplicas,
    rolling: 2 * input.lockPoolMax * input.stagingApiReplicas,
  };
  const productionLocks = {
    poolMax: input.lockPoolMax,
    apiReplicas: input.productionApiReplicas,
    steady: input.lockPoolMax * input.productionApiReplicas,
    rolling: 2 * input.lockPoolMax * input.productionApiReplicas,
  };
  const nonLockPhases = {
    steady: baseline,
    rolling: input.pooled + 2 * input.relays + 2 * input.waiters + categoryHost + workerStarts,
    representative: baseline + seed + workerStarts,
    advisory: input.pooled + input.waiters + bootstrap + drains.advisory,
    bootstrap: input.pooled + input.waiters + bootstrap + drains.bootstrap,
  };
  // Only a rollout runs two API generations; every other phase runs the steady API replicas.
  const phases = Object.fromEntries(
    Object.entries(nonLockPhases).map(([phase, total]) => [
      phase,
      total + (phase === "rolling" ? locks.rolling : locks.steady),
    ]),
  );
  const nonLockProductionPhases = {
    steady: input.productionPooled + input.productionRelays + input.productionWaiters + productionCategoryHost,
    rolling:
      input.productionPooled +
      2 * input.productionRelays +
      2 * input.productionWaiters +
      productionCategoryHost +
      productionWorkerStarts,
    bootstrap: input.productionPooled + input.productionWaiters + bootstrap + productionDrains.bootstrap,
  };
  const productionPhases = Object.fromEntries(
    Object.entries(nonLockProductionPhases).map(([phase, total]) => [
      phase,
      total + (phase === "rolling" ? productionLocks.rolling : productionLocks.steady),
    ]),
  );
  // Above the trigger, staging rolling demand is admissible only through the
  // named allowance, and only by its lock backends.
  const rollingAdmitted =
    phases.rolling <= input.trigger ||
    (allowance !== null &&
      nonLockPhases.rolling <= allowance.maxNonLockRolling &&
      locks.rolling <= allowance.maxLockBackends &&
      phases.rolling <= allowance.maxRollingTotal);
  if (
    nonLockPhases.rolling > input.trigger ||
    !rollingAdmitted ||
    Object.values(phases).some((total) => total > input.limit)
  ) {
    throw new Error(
      `Staging direct backend envelope exceeds its tier trigger or hard budget: ${JSON.stringify({ nonLock: nonLockPhases, locks: { steady: locks.steady, rolling: locks.rolling }, total: phases })} / trigger ${input.trigger}, ${allowance ? `allowance ${allowance.name} (locks ${allowance.maxLockBackends}, rolling ${allowance.maxRollingTotal})` : "no allowance"}, limit ${input.limit}.`,
    );
  }
  if (
    productionPhases.rolling > input.productionTrigger ||
    Object.values(productionPhases).some((total) => total > input.productionLimit)
  ) {
    throw new Error(
      `Production direct backend envelope exceeds its tier trigger or hard budget: ${JSON.stringify({ nonLock: nonLockProductionPhases, total: productionPhases })} / trigger ${input.productionTrigger}, no allowance, limit ${input.productionLimit}.`,
    );
  }
  const headroom = (totals, limit) =>
    Object.fromEntries(Object.entries(totals).map(([phase, total]) => [phase, limit - total]));
  const productionListenerExpansionRolling = productionPhases.rolling + input.productionListenerExpansionDemand;
  return {
    pooled: input.pooled,
    relays: input.relays,
    waiters: input.waiters,
    directUrls: input.directUrls,
    bootstrap,
    seed,
    categoryHost,
    productionCategoryHost,
    drains,
    productionDrains,
    workerSettlementBootstrapPoolMax: input.workerSettlementBootstrapPoolMax,
    workerMaxConcurrentStarts: input.workerMaxConcurrentStarts,
    productionWorkerMaxConcurrentStarts: input.productionWorkerMaxConcurrentStarts,
    trigger: input.trigger,
    limit: input.limit,
    allowance: phases.rolling > input.trigger ? allowance.name : null,
    locks,
    nonLockPhases,
    phases,
    headroom: headroom(phases, input.limit),
    rollingTriggerHeadroom: input.trigger - (phases.rolling > input.trigger ? nonLockPhases.rolling : phases.rolling),
    productionLocks,
    nonLockProductionPhases,
    productionPhases,
    productionHeadroom: headroom(productionPhases, input.productionLimit),
    productionTrigger: input.productionTrigger,
    productionRollingTriggerHeadroom: input.productionTrigger - productionPhases.rolling,
    productionListenerExpansion: {
      additionalRollingDemand: input.productionListenerExpansionDemand,
      rolling: productionListenerExpansionRolling,
      fitsTrigger: productionListenerExpansionRolling <= input.productionTrigger,
      fitsLimit: productionListenerExpansionRolling <= input.productionLimit,
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    console.log(JSON.stringify(enforceStagingConnectionEnvelope(loadStagingConnectionEnvelopeInputs())));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
