#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE,
  buildPushWakeCapacityEvidence,
  kedaScalerSessions,
  loadPushWakeCapacityInputs,
  readApiWorkSignalPoolMax,
} from "./push-wake-capacity-evidence.mjs";
import {
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "./render-platform-helm-values.mjs";
import { buildScenarioSeedJobManifest } from "./platform-kubernetes-deployment.mjs";
import {
  loadNativeProjectionGroups,
  sharedGroupFurtherContexts,
  sharedGroupSources,
} from "../deployables/platform-worker/src/native-shared-groups.ts";
import {
  loadNativeJobs,
  nativeJobFurtherContexts,
  nativeJobKeepsContextsOpen,
  nativeJobDelivers,
  nativeJobRunsApart,
  nativeJobWaitsForReaders,
} from "../deployables/platform-worker/src/native-jobs.ts";

const stagingGroup = "platform-deploy-staging";
const CONNECTION_LEDGER_PATH = "docs/architecture/push-wake-connection-budget.md";
// A killed pod still takes a few seconds to leave the pod list.
const QUIESCE_POD_REMOVAL_MARGIN_SECONDS = 15;
// What an overflow needs; the envelope never raises a limit or a replica bound itself.
const ENVELOPE_DECISION = `Decision needed: reduce direct demand (narrow PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS or lower the worker maxReplicaCount), move direct traffic behind pooling, or budget a larger database tier, then update ${CONNECTION_LEDGER_PATH}.`;

/** The ledger row that records the named staging allowance; the envelope trusts no other source. */
export function pendingRegistrationLockAllowanceLedgerRow(allowance = AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE) {
  return `| ${allowance.name} | ${allowance.environment} only | non-lock rolling ≤ ${allowance.maxNonLockRolling}, locks ≤ ${allowance.maxLockBackends}, rolling total ≤ ${allowance.maxRollingTotal}, every phase ≤ the tier limit |`;
}

// Helm coalesces an environment values file over the base per map key and replaces lists,
// so a component's env list comes from the last file that sets it while envOverrides maps
// merge key by key.
function mergedComponent(baseValues, environmentValues, componentName) {
  const base = baseValues.components[componentName] ?? {};
  const overlay = environmentValues?.components?.[componentName] ?? {};
  return {
    ...base,
    ...overlay,
    envOverrides: { ...base.envOverrides, ...overlay.envOverrides },
  };
}

// Mirrors templates/_helpers.tpl for a plain (non-secret) value: component envOverrides, then
// global envOverrides, then the declared value. The chart drops overrides for undeclared names.
export function effectiveComponentEnv(baseValues, environmentValues, componentName, name) {
  const component = mergedComponent(baseValues, environmentValues, componentName);
  const declared = component.env?.find((entry) => entry.name === name);
  if (!declared) return undefined;
  if (declared.secret) throw new Error(`${componentName} ${name} is secret-backed and has no rendered value.`);
  const globalOverrides = { ...baseValues.global?.envOverrides, ...environmentValues?.global?.envOverrides };
  return component.envOverrides[name] ?? globalOverrides[name] ?? declared.value ?? "";
}

function componentDeclaresEnv(baseValues, environmentValues, componentName, name) {
  return Boolean(
    mergedComponent(baseValues, environmentValues, componentName).env?.some((entry) => entry.name === name),
  );
}

// Mirrors the worker's getBooleanEnv: unset keeps the default, and anything outside the
// boolean sets stops the worker from starting, so it is a rendering error here.
function workerBoolean(value, defaultValue, name) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "") return defaultValue;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} renders a non-boolean value '${value}'.`);
}

/**
 * The direct LISTEN connections a rendered worker opens for push wakes, following
 * deployables/platform-worker/src/main.ts: the active relay holds one listener per
 * registry relay source that PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS admits and that has a
 * WORKER_LISTENER_DATABASE_URL_<CONTEXT> (other sources only catch up). Every worker
 * process, active relay or not, runs one wake push dispatcher LISTEN on its direct
 * PLATFORM_WORK_SIGNAL_DATABASE_URL pool while its wake scheduler and push dispatch are on.
 */
export function deriveWorkerWakeListeners({ baseValues, environmentValues, registryRelayContexts }) {
  const env = (name) => effectiveComponentEnv(baseValues, environmentValues, "platform-worker", name);
  const relayEnabled = workerBoolean(
    env("WORKER_PROJECTION_WAKE_RELAY_ENABLED"),
    true,
    "WORKER_PROJECTION_WAKE_RELAY_ENABLED",
  );
  const sourceFilter = String(env("PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS") ?? "").trim();
  const admittedSources =
    sourceFilter === "" || sourceFilter === "*"
      ? null
      : new Set(
          sourceFilter
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean),
        );
  const relayListenerContexts = relayEnabled
    ? registryRelayContexts
        .filter((contextName) => admittedSources === null || admittedSources.has(contextName))
        .filter((contextName) =>
          componentDeclaresEnv(
            baseValues,
            environmentValues,
            "platform-worker",
            `WORKER_LISTENER_DATABASE_URL_${contextName.replaceAll("-", "_").toUpperCase()}`,
          ),
        )
        .sort()
    : [];
  const dispatcherPerWorker =
    workerBoolean(env("WORKER_PROJECTION_WAKE_SCHEDULER_ENABLED"), true, "WORKER_PROJECTION_WAKE_SCHEDULER_ENABLED") &&
    workerBoolean(env("WORKER_WAKE_PUSH_DISPATCH_ENABLED"), true, "WORKER_WAKE_PUSH_DISPATCH_ENABLED") &&
    componentDeclaresEnv(baseValues, environmentValues, "platform-worker", "PLATFORM_WORK_SIGNAL_DATABASE_URL")
      ? 1
      : 0;
  return { relayListenerContexts, dispatcherPerWorker };
}

/**
 * The direct sessions one admitted native host pass opens: three for the category,
 * search and picker projections and a single-source shared group (a source, the
 * target and control), and for a multi-source shared group one per source plus the
 * target and control. A group that opens further contexts' databases opens one of
 * them at a time, so it counts one more. A listed job that shares their admission does
 * the same, which makes three, unless it keeps its contexts open: then its own, the
 * control plane and each further one until the pass ends. Groups and jobs are parsed as
 * the worker parses them, so an unknown, repeated or host-less one is refused rather than
 * counted as three.
 */
export function nativeHostPassSessions(groups, native, jobs = "") {
  const host = native ? "native" : "off";
  const keeping = loadNativeJobs(jobs, host).filter(
    (name) => nativeJobKeepsContextsOpen(name) && !nativeJobRunsApart(name),
  );
  return Math.max(
    3,
    ...loadNativeProjectionGroups(groups, host).map(
      (name) => sharedGroupSources(name).length + 2 + (sharedGroupFurtherContexts(name).length ? 1 : 0),
    ),
    ...keeping.map((name) => 2 + nativeJobFurtherContexts(name).length),
  );
}

/**
 * The direct sessions the admitted passes open of native jobs that run apart (those that
 * wait on a server outside our databases, a lane of durable work or any other long one),
 * or none when no job listed is one: a job's own context, the control plane and each further
 * context, all kept until the pass ends. Those that deliver mail or webhooks hold one
 * admission and the others another, both beside the host's, so the widest of each adds to it.
 * Each lane that promotes sets has one of its own beside all these, so it always adds.
 * `ordering.interrupted-order-release` has one more to its own context, which is not counted:
 * it stays below the widest.
 * Jobs are parsed as the worker parses them.
 */
export function nativeDispatchPassSessions(jobs, native) {
  const names = loadNativeJobs(jobs, native ? "native" : "off").filter(nativeJobRunsApart);
  const sessions = (name) => 2 + nativeJobFurtherContexts(name).length;
  const isPromotion = nativeJobWaitsForReaders;
  const widest = (delivers) =>
    Math.max(0, ...names.filter((name) => !isPromotion(name) && nativeJobDelivers(name) === delivers).map(sessions));
  const promotions = names.filter(isPromotion).map(sessions);
  return [widest(true), widest(false), ...promotions].reduce((sum, count) => sum + count, 0);
}

export function loadStagingConnectionEnvelopeInputs(repoRoot = process.cwd(), options = {}) {
  const readWorkflow = (name) => parseYaml(readFileSync(resolve(repoRoot, `.github/workflows/${name}.yml`), "utf8"));
  const values = buildPlatformHelmValues({ repoRoot });
  const stagingValues = options.stagingValues ?? buildPlatformHelmStagingValues();
  const productionValues = buildPlatformHelmProductionValues({ repoRoot });
  const stagingWorker = stagingValues.components["platform-worker"];
  const stagingWorkerAutoscaling = stagingWorker.autoscaling;
  const productionWorkerReplicas = values.components["platform-worker"].replicas;
  const productionWorker = productionValues.components["platform-worker"];
  const bootstrap = values.components["platform-bootstrap"];
  const bootstrapSource = readFileSync(resolve(repoRoot, "deployables/platform-api/src/bootstrap.ts"), "utf8");
  const seedPoolsSource = readFileSync(resolve(repoRoot, "deployables/platform-api/src/database-pools.ts"), "utf8");
  const workerPoolsSource = readFileSync(
    resolve(repoRoot, "deployables/platform-worker/src/database-pools.ts"),
    "utf8",
  );
  const contextPoolsSource = readFileSync(
    resolve(repoRoot, "infrastructure/platform-runtime/context-pools.ts"),
    "utf8",
  );
  // The rendered API's direct work-signal pool cap, per environment.
  const apiWorkSignalPoolMax = (environmentValues) =>
    readApiWorkSignalPoolMax({
      apiDatabasePoolsSource: seedPoolsSource,
      contextPoolsSource,
      directUrlBound: componentDeclaresEnv(
        values,
        environmentValues,
        "platform-api",
        "PLATFORM_WORK_SIGNAL_DATABASE_URL",
      ),
      databasePoolMax: Number(effectiveComponentEnv(values, environmentValues, "platform-api", "DATABASE_POOL_MAX")),
    });
  const workerStartupSource = readFileSync(resolve(repoRoot, "deployables/platform-worker/src/main.ts"), "utf8");
  const nativeAdmissionSource = readFileSync(
    resolve(repoRoot, "infrastructure/platform-runtime/native-projection-schedule/src/admission.rs"),
    "utf8",
  );
  const nativeHostSource = readFileSync(
    resolve(repoRoot, "deployables/platform-worker/native/src/bin/discovery-projections.rs"),
    "utf8",
  ).replace(/\s+/gu, " ");
  const nativeGuardSource = readFileSync(
    resolve(repoRoot, "deployables/platform-worker/native/src/projections/guard.rs"),
    "utf8",
  ).replace(/\s+/gu, " ");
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
  const seedStep = advisory.jobs["staging-advisory-evidence"].steps.find(
    (step) => step.name === "Seed staging Kubernetes scenario data",
  );
  const advisorySteps = advisory.jobs["staging-advisory-evidence"].steps;
  const awaitStep = advisorySteps.find((step) => step.name === "Await staging scenario-seed Job termination");
  // staging-scenario-seed-cleanup.test.mjs covers what the script does with the Job, its pods and the worker.
  const seedCleanup = "scripts/staging-scenario-seed-cleanup.mjs";
  const seedCleanupSource = readFileSync(resolve(repoRoot, seedCleanup), "utf8");
  const advisoryResumesWorkerBeforeRbacRemoval =
    seedCleanupSource.includes('"scenario-seed-release"') &&
    seedCleanupSource.indexOf('"scenario-seed-release"') <
      seedCleanupSource.indexOf('"rolebinding,role,serviceaccount"');
  const seedEnv = manifest.spec.template.spec.containers[0].env;
  const groupFor = (workflow, job) => workflow.jobs[job]?.concurrency?.group ?? workflow.concurrency?.group;
  const doesNotCancel = (workflow, job) =>
    (workflow.jobs[job]?.concurrency ?? workflow.concurrency)?.["cancel-in-progress"] === false;
  const capacityInputs = loadPushWakeCapacityInputs(repoRoot);
  const capacity = buildPushWakeCapacityEvidence(capacityInputs);
  const stagingListeners = deriveWorkerWakeListeners({
    baseValues: values,
    environmentValues: stagingValues,
    registryRelayContexts: capacityInputs.activeRelayContexts,
  });
  const productionListeners = deriveWorkerWakeListeners({
    baseValues: values,
    environmentValues: productionValues,
    registryRelayContexts: capacityInputs.activeRelayContexts,
  });
  const productionWorkerPods = productionWorker.replicas ?? values.components["platform-worker"].replicas;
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
    apiWorkSignalPoolMax: apiWorkSignalPoolMax(stagingValues),
    productionApiWorkSignalPoolMax: apiWorkSignalPoolMax(productionValues),
    kedaScalerSessions: kedaScalerSessions(values, stagingValues),
    productionKedaScalerSessions: kedaScalerSessions(values, productionValues),
    allowance: {
      ...AUTH_PENDING_REGISTRATION_LOCK_ALLOWANCE,
      verified: ledgerRows.includes(tableCells(pendingRegistrationLockAllowanceLedgerRow())),
    },
    productionListenerExpansionDemand: capacity.expansionDecision.wave2DirectListenerExpansion.additionalOverlapDemand,
    pooled: capacity.environments.doksStaging.pgbouncerServerBackendAllocation,
    relays: stagingListeners.relayListenerContexts.length,
    relayListenerContexts: stagingListeners.relayListenerContexts,
    // The generation a rollout replaces. Rendered values describe only the target, so this
    // assumes the deployed relay already matches it; a change of wake sources is a one-time
    // transition that callers check with the deployed count.
    previousRelays: options.previousRelays ?? stagingListeners.relayListenerContexts.length,
    dispatchersPerWorker: stagingListeners.dispatcherPerWorker,
    // KEDA can hold its maximum at any time, including during a seed or rollout.
    workerPods: stagingWorkerAutoscaling.enabled ? stagingWorkerAutoscaling.maxReplicaCount : stagingWorker.replicas,
    waiters: capacity.environments.doksStaging.apiWaiterListenerDemand,
    limit: capacity.environments.doksStaging.limit,
    trigger: capacity.environments.doksStaging.upgradeTrigger,
    productionPooled: capacity.environments.production.pgbouncerServerBackendAllocation,
    productionRelays: productionListeners.relayListenerContexts.length,
    productionRelayListenerContexts: productionListeners.relayListenerContexts,
    productionPreviousRelays: options.productionPreviousRelays ?? productionListeners.relayListenerContexts.length,
    productionDispatchersPerWorker: productionListeners.dispatcherPerWorker,
    productionWorkerPods,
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
    // The scheduled jobs each hands it. The passes of those that run apart are two further admissions'.
    nativeJobs: stagingWorker.env.find((entry) => entry.name === "WORKER_NATIVE_JOBS")?.value ?? "",
    productionNativeJobs:
      (productionWorker.env ?? []).find((entry) => entry.name === "WORKER_NATIVE_JOBS")?.value ?? "",
    nativeCategoryHostAdmitted:
      categoryHostSource.includes(
        'export const DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE = "projection-host-admission:"',
      ) &&
      categoryHostSource.includes(
        'port: admittedHostPort( timedHostPort( createCategoryProjectionSocket(() => input.host.socket), observe, ), input.admission, "category", ),',
      ) &&
      // The search projection, when the host serves it, holds the same admission.
      categoryHostSource.includes(
        'port: admittedHostPort( timedHostPort( createProjectionSocket(() => search.socket, "search"), observe, ), input.admission, "search", ),',
      ) &&
      // So does the Saved List picker projection.
      categoryHostSource.includes(
        'port: admittedHostPort( timedHostPort( createProjectionSocket(() => picker.socket, "picker"), observe, ), input.admission, "picker", ),',
      ) &&
      // And every shared group, single- or multi-source.
      categoryHostSource.includes(
        "port: admittedHostPort( timedHostPort( createProjectionSocket(() => served.socket, name, binding.cascadeBudget ?? 0), observe, ), input.admission, name, ),",
      ) &&
      categoryHostSource.includes(
        "port: admittedGroupPort( timedGroupPort( createGroupProjectionSocket( () => served.socket, name, binding.members.length, binding.members.map((member) => member.cascadeBudget ?? 0), ), observe, ), input.admission, name, ),",
      ) &&
      // The host's own start and restarts hold it too.
      categoryHostSource.includes("logger: input.logger, admission: { ...admission,") &&
      // The pass of a job that delivers holds the third admission, that of any other job that runs
      // apart the second, every other job's the first.
      categoryHostSource.includes(
        'admission: nativeJobDelivers(name) ? deliveryAdmission : nativeJobRunsApart(name) ? dispatchAdmission : passing("category").admission,',
      ) &&
      // A host that schedules its own groups takes the first admission itself, by the same lease
      // name, for every group, step and job but those. Otherwise this worker takes it. The other two
      // it takes for the jobs its own schedule starts, by the names this worker takes them under for
      // the jobs it asks for.
      categoryHostSource.includes(
        "scheduling ? { admission: HOST_ADMITS, hold: scheduling.hold(name) } : { admission, logger: input.logger };",
      ) &&
      nativeAdmissionSource.includes('format!("projection-host-admission:{runner}")') &&
      nativeHostSource.includes("let runner = hosted[0].runner_name();") &&
      categoryHostSource.includes(
        'export const NOTIFICATION_DISPATCH_ADMISSION_LEASE = "projection-host-admission:notification-dispatch";',
      ) &&
      categoryHostSource.includes('export const DELIVERY_ADMISSION_LEASE = "projection-host-admission:delivery";') &&
      nativeHostSource.includes('const LONG_ADMISSION: &str = "notification-dispatch";') &&
      nativeHostSource.includes('const DELIVERY_ADMISSION: &str = "delivery";') &&
      nativeHostSource.includes(
        "admission: admission(&runner), long: admission(LONG_ADMISSION), deliveries: admission(DELIVERY_ADMISSION), promotions: jobs::PROMOTIONS.map(admission),",
      ) &&
      // And one for each lane that promotes sets, by the lane's name.
      nativeHostSource.includes(
        "let lane = jobs::PROMOTIONS.iter().position(|lane| *lane == job); lane.map_or(Admits::Long, Admits::Promotion)",
      ) &&
      nativeHostSource.includes(
        "Some(set) if set.deliveries.contains(&j.job.name()) => Admits::Deliveries, Some(set) if set.apart.contains(&j.job.name()) => apart(j.job.name()), _ => Admits::Turns,",
      ) &&
      // It is told which those are by the same rules that count them here.
      categoryHostSource.includes(
        "const apart = jobs.map(({ name }) => name).filter(nativeJobRunsApart); const deliveries = apart.filter(nativeJobDelivers);",
      ) &&
      categoryHostSource.includes(
        'env.DISCOVERY_SCHEDULE_APART = schedule.apart.join(","); env.DISCOVERY_SCHEDULE_DELIVERIES = schedule.deliveries.join(",");',
      ) &&
      nativeHostSource.includes("Admits::Turns => Admits::Turns, _ if !is_own => Admits::Worker, admits => admits,") &&
      nativeHostSource.includes("guarded.job(admits, pass).await") &&
      nativeGuardSource.includes(
        "Admits::Turns => &guard.admission, Admits::Long => &guard.long, Admits::Deliveries => &guard.deliveries, Admits::Promotion(lane) => &guard.promotions[lane], Admits::Worker => return work.await, }; match admission.pass(&self.asker, work).await {",
      ) &&
      categoryHostSource.includes(
        "const dispatchAdmission = createHostAdmission(leases, input.ownerId, { leaseName: NOTIFICATION_DISPATCH_ADMISSION_LEASE,",
      ) &&
      categoryHostSource.includes("const end = await admission.start(() => uptimeMs() >= deadlineMs);") &&
      // Every mode waits, so a rollout that turns the host off stays inside the bound.
      categoryHostSource.includes('if (input.mode !== "native") return { mode: "off", end };') &&
      categoryHostSource.includes(
        "const deliveryAdmission = createHostAdmission(leases, input.ownerId, { leaseName: DELIVERY_ADMISSION_LEASE,",
      ) &&
      categoryHostSource.includes('return { mode: "native", admission, dispatchAdmission, deliveryAdmission, end };') &&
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
      String(awaitStep.run ?? "").includes(`node ${seedCleanup} "$GITHUB_WORKSPACE"`) &&
      advisoryResumesWorkerBeforeRbacRemoval,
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
    ],
    serializedJobsDoNotCancel: [
      doesNotCancel(advisory, "staging-advisory-evidence"),
      doesNotCancel(deploy, "deploy-staging"),
      doesNotCancel(deploy, "reconcile-managed-postgres-ca-staging"),
      doesNotCancel(representative, "refresh-representative-commerce-state"),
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
  if (
    ![input.workerPods, input.productionWorkerPods].every((pods) => Number.isInteger(pods) && pods >= 1) ||
    ![input.dispatchersPerWorker, input.productionDispatchersPerWorker].every((count) => count === 0 || count === 1) ||
    ![input.relays, input.previousRelays, input.productionRelays, input.productionPreviousRelays].every(
      (count) => Number.isInteger(count) && count >= 0,
    )
  ) {
    throw new Error("Worker pod bounds, relay listeners and dispatcher listeners must be rendered whole counts.");
  }
  if (
    ![
      input.apiWorkSignalPoolMax,
      input.productionApiWorkSignalPoolMax,
      input.kedaScalerSessions,
      input.productionKedaScalerSessions,
    ].every((count) => Number.isInteger(count) && count >= 0)
  ) {
    throw new Error(
      "The API's direct work-signal pool cap and KEDA's scaler sessions must be verified whole counts; an unverified pool cannot be budgeted.",
    );
  }
  // Each API process can fill its direct work-signal listener pool, and a rollout runs two API
  // generations. KEDA's sessions belong to its operator, not to a worker, so quiescing
  // workers does not close them; a rollout that changes the ScaledObject can briefly hold
  // the old scaler beside the new one.
  const directWorkSignals = (poolMax, apiReplicas, kedaScaler) => ({
    poolMax,
    apiReplicas,
    api: { steady: poolMax * apiReplicas, rolling: 2 * poolMax * apiReplicas },
    kedaScaler: { steady: kedaScaler, rolling: 2 * kedaScaler },
    steady: poolMax * apiReplicas + kedaScaler,
    rolling: 2 * (poolMax * apiReplicas + kedaScaler),
  });
  const workSignals = directWorkSignals(input.apiWorkSignalPoolMax, input.stagingApiReplicas, input.kedaScalerSessions);
  const productionWorkSignals = directWorkSignals(
    input.productionApiWorkSignalPoolMax,
    input.productionApiReplicas,
    input.productionKedaScalerSessions,
  );
  // Every running worker holds one direct wake push dispatcher LISTEN. A rollout can run
  // two worker generations, as for relays and API waiters; a draining worker holds its
  // dispatcher until its second drain step.
  const dispatchers = {
    steady: input.dispatchersPerWorker * input.workerPods,
    rolling: 2 * input.dispatchersPerWorker * input.workerPods,
  };
  const productionDispatchers = {
    steady: input.productionDispatchersPerWorker * input.productionWorkerPods,
    rolling: 2 * input.productionDispatchersPerWorker * input.productionWorkerPods,
  };
  // One admitted holder across the fleet: a host pass (three sessions, a
  // multi-source shared group's sources plus target and control, or the contexts a
  // listed job keeps open plus control) or a starting worker's direct Settlement
  // bootstrap pool. Workers are quiesced in bootstrap and advisory phases. A listed
  // job that runs apart adds a second holder, and one that delivers a third.
  const hostPass = nativeHostPassSessions(
    input.nativeProjectionGroups ?? "",
    input.nativeCategoryHost,
    input.nativeJobs ?? "",
  );
  const productionHostPass = nativeHostPassSessions(
    input.productionNativeProjectionGroups ?? "",
    input.productionNativeCategoryHost,
    input.productionNativeJobs ?? "",
  );
  const dispatchPass = nativeDispatchPassSessions(input.nativeJobs ?? "", input.nativeCategoryHost);
  const productionDispatchPass = nativeDispatchPassSessions(
    input.productionNativeJobs ?? "",
    input.productionNativeCategoryHost,
  );
  const categoryHost = input.nativeCategoryHost
    ? Math.max(hostPass, input.workerSettlementBootstrapPoolMax) + dispatchPass
    : 0;
  const productionCategoryHost = input.productionNativeCategoryHost
    ? Math.max(productionHostPass, input.workerSettlementBootstrapPoolMax) + productionDispatchPass
    : 0;
  // A quiesce stops waiting for pods at its timeout and starts its Job anyway. If
  // that can come before a draining worker's grace ends, the Job can run beside the
  // old generation's listener relays, its dispatchers and its admitted host pass.
  // Pre-upgrade phases drain the generation being replaced.
  const drainOverlap = (quiesceTimeoutSeconds, graceSeconds, overlap) =>
    quiesceTimeoutSeconds >= graceSeconds + QUIESCE_POD_REMOVAL_MARGIN_SECONDS ? 0 : overlap;
  const drains = {
    advisory: drainOverlap(
      input.scenarioQuiesceTimeoutSeconds,
      input.workerTerminationGraceSeconds,
      input.previousRelays + dispatchers.steady + categoryHost,
    ),
    bootstrap: drainOverlap(
      input.bootstrapQuiesceTimeoutSeconds,
      input.workerTerminationGraceSeconds,
      input.previousRelays + dispatchers.steady + categoryHost,
    ),
  };
  const productionDrains = {
    bootstrap: drainOverlap(
      input.bootstrapQuiesceTimeoutSeconds,
      input.productionWorkerTerminationGraceSeconds,
      input.productionPreviousRelays + productionDispatchers.steady + productionCategoryHost,
    ),
  };
  const workerStarts = input.nativeCategoryHost
    ? 0
    : input.workerMaxConcurrentStarts * input.workerSettlementBootstrapPoolMax;
  // With the host native, starting workers hold the same admission as host passes.
  const productionWorkerStarts = input.productionNativeCategoryHost
    ? 0
    : input.productionWorkerMaxConcurrentStarts * input.workerSettlementBootstrapPoolMax;
  const baseline = input.pooled + input.relays + input.waiters + workSignals.steady + dispatchers.steady + categoryHost;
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
    // The relay lease admits one listening relay at a time, but it is released cooperatively:
    // a stalled renewal or a hung UNLISTEN past the lease TTL lets the incoming relay listen
    // while the outgoing one still holds its listeners, so a rollout counts both generations.
    rolling:
      input.pooled +
      input.previousRelays +
      input.relays +
      2 * input.waiters +
      workSignals.rolling +
      dispatchers.rolling +
      categoryHost +
      workerStarts,
    representative: baseline + seed + workerStarts,
    advisory: input.pooled + input.waiters + workSignals.steady + bootstrap + drains.advisory,
    bootstrap: input.pooled + input.waiters + workSignals.steady + bootstrap + drains.bootstrap,
  };
  // Only a rollout runs two API generations; every other phase runs the steady API replicas.
  const phases = Object.fromEntries(
    Object.entries(nonLockPhases).map(([phase, total]) => [
      phase,
      total + (phase === "rolling" ? locks.rolling : locks.steady),
    ]),
  );
  const nonLockProductionPhases = {
    steady:
      input.productionPooled +
      input.productionRelays +
      input.productionWaiters +
      productionWorkSignals.steady +
      productionDispatchers.steady +
      productionCategoryHost,
    rolling:
      input.productionPooled +
      input.productionPreviousRelays +
      input.productionRelays +
      2 * input.productionWaiters +
      productionWorkSignals.rolling +
      productionDispatchers.rolling +
      productionCategoryHost +
      productionWorkerStarts,
    bootstrap:
      input.productionPooled +
      input.productionWaiters +
      productionWorkSignals.steady +
      bootstrap +
      productionDrains.bootstrap,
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
      `Staging direct backend envelope exceeds its tier trigger or hard budget: ${JSON.stringify({ nonLock: nonLockPhases, locks: { steady: locks.steady, rolling: locks.rolling }, total: phases })} / trigger ${input.trigger}, ${allowance ? `allowance ${allowance.name} (locks ${allowance.maxLockBackends}, rolling ${allowance.maxRollingTotal})` : "no allowance"}, limit ${input.limit}. ${ENVELOPE_DECISION}`,
    );
  }
  if (
    productionPhases.rolling > input.productionTrigger ||
    Object.values(productionPhases).some((total) => total > input.productionLimit)
  ) {
    throw new Error(
      `Production direct backend envelope exceeds its tier trigger or hard budget: ${JSON.stringify({ nonLock: nonLockProductionPhases, total: productionPhases })} / trigger ${input.productionTrigger}, no allowance, limit ${input.productionLimit}. ${ENVELOPE_DECISION}`,
    );
  }
  const headroom = (totals, limit) =>
    Object.fromEntries(Object.entries(totals).map(([phase, total]) => [phase, limit - total]));
  const productionListenerExpansionRolling = productionPhases.rolling + input.productionListenerExpansionDemand;
  return {
    pooled: input.pooled,
    relays: input.relays,
    previousRelays: input.previousRelays,
    relayListenerContexts: input.relayListenerContexts,
    dispatchers,
    waiters: input.waiters,
    productionWaiters: input.productionWaiters,
    workSignals,
    productionWorkSignals,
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
    productionRelays: input.productionRelays,
    productionPreviousRelays: input.productionPreviousRelays,
    productionRelayListenerContexts: input.productionRelayListenerContexts,
    productionDispatchers,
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
