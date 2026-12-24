import { randomUUID } from "node:crypto";
import {
  bootstrapContextDatabase,
  countEventsWithPrefix,
  createProjectionAwarePool,
  createProjectionDrainMemory,
  drainProjectionGroups,
  syncLocalProjectionGroups,
  resolveModuleApiMounts,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  runWithLocalProjectionLeases,
  seedApiModuleIfEmpty,
  seedProfilesOverlap,
  syncContextProjectionGroups,
  refreshProjectionGroupStatuses,
  withSchemaBootstrapLock,
  type MountedContextRuntimeEntry,
  type ResolvedApiMount,
  type SchemaBootstrapLockAcquisition,
  type SchemaBootstrapOptions,
  type ProjectionGroupLeaseRunner,
} from "../bounded-context-runtime/index";
import type {
  BcApiModule,
  BcHostPort,
  BcSeedOptions,
  EnvironmentDataProfile,
} from "@chase-sets/bounded-context-module";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildAccountCapabilityRegistry, type AccountCapabilityRegistry } from "./account-capability-registry";
import { runtimeProfileMatches, sourceRuntimeHostMatches } from "./host-runtime-selection";
import { withoutNativeHostProjections } from "./native-host-projections";
import { attachRuntimeLifecycleRegistry, type RuntimeLifecycleRegistry } from "./runtime-lifecycle";
import type { PlatformControlPlane } from "./control-plane";
import {
  createProjectionGroupRunnerLeaseName,
  createProjectionGroupRunnerName,
  ProjectionRunnerLeaseUnavailableError,
  tryRunWithRenewedLease,
} from "./worker";

export type { EnvironmentDataProfile } from "@chase-sets/bounded-context-module";
export {
  buildAccountCapabilityRegistry,
  type AccountCapabilityModuleRegistration,
  type AccountCapabilityRegistry,
  type AccountCapabilityRegistryEntry,
} from "./account-capability-registry";

export type ApiHostName = "platform-api";
export type ApiHostRuntimeProfile = "landing" | "proof" | "public";

export const productionLikeDataProfiles: readonly EnvironmentDataProfile[] = [
  "critical-bootstrap",
  "catalog-integration-bootstrap",
];

export const nonProductionDataProfiles: readonly EnvironmentDataProfile[] = [
  "critical-bootstrap",
  "catalog-integration-bootstrap",
  "scenario-seed",
];

export const representativeCommerceStateDataProfiles: readonly EnvironmentDataProfile[] = [
  "critical-bootstrap",
  "catalog-integration-bootstrap",
  "representative-commerce-state",
];

export const adminQaActorFixturesDataProfiles: readonly EnvironmentDataProfile[] = [
  "critical-bootstrap",
  "catalog-integration-bootstrap",
  "admin-qa-actor-fixtures",
];

export type ApiContextManifest = Readonly<{
  contextName: string;
  apiDeployables?: readonly string[];
  apiRuntimeProfiles?: readonly string[];
  sourceRuntimeDeployables?: readonly string[];
  sourceRuntimeProfiles?: readonly string[];
  hostPorts?: readonly BcHostPort[];
  seedRequirements?: readonly string[];
}>;

export type ApiContextRegistryEntry = Readonly<{
  contextName: string;
  packageName: string;
  manifest: ApiContextManifest;
  module: BcApiModule;
}>;

export type ApiContextRegistry = readonly ApiContextRegistryEntry[];
export type ApiHostContextName<TRegistry extends ApiContextRegistry = ApiContextRegistry> =
  TRegistry[number]["contextName"];

export type ApiHostRuntime = Readonly<{
  accountCapabilityRegistry: AccountCapabilityRegistry;
  mountedContexts: readonly MountedContextRuntimeEntry[];
  mountedModules: readonly Readonly<{
    module: BcApiModule;
    services: unknown;
  }>[];
  services: Readonly<Record<string, unknown>>;
  projectionGroups: ReturnType<typeof resolveModuleProjectionGroups>;
  subscriptionRunners: ReturnType<typeof resolveModuleSubscriptions>;
}>;

export type ProjectionGroupLeasePort = Readonly<{
  runWithLease: ProjectionGroupLeaseRunner;
}>;

const SEED_PROJECTION_LEASE_TTL_MS = 120_000;
const SEED_PROJECTION_LEASE_RENEW_INTERVAL_MS = 30_000;
const SEED_PROJECTION_LEASE_ACQUIRE_TIMEOUT_MS = 15_000;
const SEED_PROJECTION_LEASE_ACQUIRE_RETRY_INTERVAL_MS = 500;
const SEED_PROJECTION_LEASE_WAIT_FIRST_REPORT_MS = 15_000;
const SEED_PROJECTION_LEASE_WAIT_REPORT_INTERVAL_MS = 60_000;

const seedSubstepInFlight = new WeakMap<AbortSignal, Set<Promise<unknown>>>();

export function createProjectionGroupLeasePort(
  controlPlane: PlatformControlPlane,
  hostName: ApiHostName,
): ProjectionGroupLeasePort {
  return {
    runWithLease: async (group, signal, work) => {
      const leaseName = createProjectionGroupRunnerLeaseName(group);
      const ownerId = `seed:${hostName}:${randomUUID()}`;
      const run = (async () => {
        if (signal?.aborted) {
          throw new Error(`Seed projection lease '${leaseName}' was cancelled before acquisition.`);
        }

        const acquireDeadline = signal
          ? Number.POSITIVE_INFINITY
          : Date.now() + SEED_PROJECTION_LEASE_ACQUIRE_TIMEOUT_MS;
        const waitStartedAt = Date.now();
        let nextWaitReportAt = waitStartedAt + SEED_PROJECTION_LEASE_WAIT_FIRST_REPORT_MS;
        let attempts = 0;
        for (;;) {
          if (signal?.aborted) {
            throw new Error(`Seed projection lease '${leaseName}' was cancelled before acquisition.`);
          }
          attempts += 1;
          const outcome = await tryRunWithRenewedLease(
            controlPlane,
            {
              leaseName,
              ownerId,
              ttlMs: SEED_PROJECTION_LEASE_TTL_MS,
              renewIntervalMs: SEED_PROJECTION_LEASE_RENEW_INTERVAL_MS,
              acquireTimeoutMs: 0,
              acquireRetryIntervalMs: 0,
              signal,
              shouldAbort: async () => signal?.aborted === true,
              abortPollIntervalMs: 50,
              metadata: { origin: "seed-api-host", hostName },
            },
            async (context) => {
              if (signal?.aborted || context.signal?.aborted) {
                throw new Error(`Seed projection lease '${leaseName}' was cancelled before leased work.`);
              }
              return work(context);
            },
          );
          if (outcome.acquired) {
            console.log(`[seed-api-host] lease ${leaseName} acquired after ${attempts} attempt(s).`);
            return outcome.result;
          }

          if (Date.now() >= acquireDeadline) {
            console.error(`[seed-api-host] lease ${leaseName} unavailable after ${attempts} attempt(s).`);
            throw new ProjectionRunnerLeaseUnavailableError(leaseName);
          }
          if (Date.now() >= nextWaitReportAt) {
            nextWaitReportAt = Date.now() + SEED_PROJECTION_LEASE_WAIT_REPORT_INTERVAL_MS;
            void reportSeedLeaseWait(
              controlPlane,
              leaseName,
              createProjectionGroupRunnerName(group),
              Date.now() - waitStartedAt,
            );
          }
          const remainingMs = acquireDeadline - Date.now();
          if (!signal) {
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(SEED_PROJECTION_LEASE_ACQUIRE_RETRY_INTERVAL_MS, remainingMs)),
            );
          } else {
            await waitForSeedLeaseRetry(signal, SEED_PROJECTION_LEASE_ACQUIRE_RETRY_INTERVAL_MS);
          }
        }
      })();
      const inFlight = signal ? seedSubstepInFlight.get(signal) : undefined;
      if (inFlight) {
        inFlight.add(run);
        void run.then(
          () => inFlight.delete(run),
          () => inFlight.delete(run),
        );
      }
      return run;
    },
  };
}

/**
 * Names who holds a lease the seed is waiting for and what that group's runner last did. Without it
 * a wait that uses up the substep budget leaves no evidence. Reading it never affects the wait. An error
 * is reported as present only, because its text can carry identifiers that do not belong in a release log.
 */
async function reportSeedLeaseWait(
  controlPlane: Pick<PlatformControlPlane, "listLeases" | "listRunnerStatuses">,
  leaseName: string,
  runnerName: string,
  waitedMs: number,
): Promise<void> {
  const prefix = `[seed-api-host] still waiting for lease ${leaseName} after ${waitedMs}ms`;
  try {
    const [leases, statuses] = await Promise.all([controlPlane.listLeases(), controlPlane.listRunnerStatuses()]);
    const lease = leases.find((row) => row.lease_name === leaseName);
    const status = statuses.find((row) => row.runner_name === runnerName);
    const evidence = {
      holder: lease && {
        ownerId: lease.owner_id,
        acquiredAt: lease.acquired_at,
        renewedAt: lease.renewed_at,
        expiresAt: lease.expires_at,
      },
      runner: status && {
        ownerId: status.owner_id,
        state: status.state,
        lastProcessed: status.last_processed,
        lastErrorPresent: Boolean(status.last_error),
        lastRanAt: status.last_ran_at,
        updatedAt: status.updated_at,
      },
    };
    console.log(`${prefix}: ${JSON.stringify(evidence)}`);
  } catch {
    console.log(`${prefix}; its holder could not be read.`);
  }
}

async function waitForSeedLeaseRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) {
    throw new Error("Seed projection lease acquisition was cancelled.");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new Error("Seed projection lease acquisition was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
}

export type ApiHostMount = ResolvedApiMount;

type ApiHostPools = Readonly<
  Record<string, PgTransactionalPool | Readonly<Record<string, PgTransactionalPool>> | undefined>
> &
  Readonly<{ contextWaiters?: Readonly<Record<string, PgTransactionalPool>> }>;

export function getApiHostEntries<TRegistry extends ApiContextRegistry>(
  registry: TRegistry,
  hostName: ApiHostName,
  runtimeProfile?: ApiHostRuntimeProfile,
): readonly ApiContextRegistryEntry[] {
  return registry.filter((entry) => {
    const manifest = entry.manifest as ApiContextManifest;
    return (
      isApiHostActive(manifest, hostName, runtimeProfile) || isApiHostSourceOnly(manifest, hostName, runtimeProfile)
    );
  });
}

export function getApiHostContextNames<TRegistry extends ApiContextRegistry>(
  registry: TRegistry,
  hostName: ApiHostName,
  runtimeProfile?: ApiHostRuntimeProfile,
): readonly ApiHostContextName<TRegistry>[] {
  return getApiHostEntries(registry, hostName, runtimeProfile).map(
    (entry) => entry.contextName as ApiHostContextName<TRegistry>,
  );
}

function getHostPortsForContext(
  manifest: ApiContextManifest,
  hostPorts: Readonly<Record<string, unknown>>,
  accountCapabilityRegistry: AccountCapabilityRegistry,
) {
  const entries = manifest.hostPorts ?? [];
  if (entries.length === 0) {
    return undefined;
  }

  const resolvedPorts: Record<string, unknown> = {};
  for (const hostPort of entries) {
    resolvedPorts[hostPort.portName] = hostPorts[hostPort.portName];
  }
  if (entries.some((port) => port.portName === "capabilityAdministrationAuthority"))
    resolvedPorts.accountCapabilityRegistry = accountCapabilityRegistry;

  return resolvedPorts;
}

function getApiHostMountRole(
  manifest: ApiContextManifest,
  hostName: ApiHostName,
  runtimeProfile?: ApiHostRuntimeProfile,
): "active" | "source-only" {
  return isApiHostActive(manifest, hostName, runtimeProfile) ? "active" : "source-only";
}

function isApiHostActive(
  manifest: ApiContextManifest,
  hostName: ApiHostName,
  runtimeProfile?: ApiHostRuntimeProfile,
): boolean {
  return Boolean(
    manifest.apiDeployables?.includes(hostName) && runtimeProfileMatches(manifest.apiRuntimeProfiles, runtimeProfile),
  );
}

function isApiHostSourceOnly(
  manifest: ApiContextManifest,
  hostName: ApiHostName,
  runtimeProfile?: ApiHostRuntimeProfile,
): boolean {
  return sourceRuntimeHostMatches(manifest, hostName, runtimeProfile);
}

export function createApiHost(
  registry: ApiContextRegistry,
  hostName: ApiHostName,
  options: Readonly<{
    pools: ApiHostPools;
    hostPorts?: Readonly<Record<string, unknown>>;
    runtimeProfile?: ApiHostRuntimeProfile;
    runtimeLifecycle?: RuntimeLifecycleRegistry;
  }>,
): ApiHostRuntime {
  const accountCapabilityRegistry = buildAccountCapabilityRegistry(registry);
  const entries = getApiHostEntries(registry, hostName, options.runtimeProfile);
  const services = Object.fromEntries(
    entries.map((entry) => {
      const pool = getContextPool(options.pools, hostName, entry.contextName);
      const notificationWaiterPool = options.pools.contextWaiters?.[entry.contextName] ?? pool;
      const servicePool = attachRuntimeLifecycleRegistry(createProjectionAwarePool(pool), options.runtimeLifecycle);
      const serviceNotificationWaiterPool = attachRuntimeLifecycleRegistry(
        createProjectionAwarePool(notificationWaiterPool),
        options.runtimeLifecycle,
      );

      return [
        entry.contextName,
        entry.module.createServices(
          servicePool,
          getHostPortsForContext(
            entry.manifest as ApiContextManifest,
            options.hostPorts ?? {},
            accountCapabilityRegistry,
          ) as never,
          { notificationWaiterPool: serviceNotificationWaiterPool },
        ),
      ];
    }),
  );

  const mountedContexts = entries.map((entry) => {
    const pool = getContextPool(options.pools, hostName, entry.contextName);
    const notificationWaiterPool = options.pools.contextWaiters?.[entry.contextName] ?? pool;
    const contextServices = services[entry.contextName];
    const mountRole = getApiHostMountRole(entry.manifest as ApiContextManifest, hostName, options.runtimeProfile);
    const mountedNotificationWaiterPool = attachRuntimeLifecycleRegistry(
      notificationWaiterPool,
      options.runtimeLifecycle,
    );

    return {
      contextName: entry.contextName,
      mountRole,
      module: entry.module,
      services: contextServices,
      pool,
      notificationWaiterPool: mountedNotificationWaiterPool,
      projectionHandlerSets: entry.module.projectionHandlerSets?.(contextServices as never) ?? [],
    };
  });

  const mountedModules = mountedContexts.map((entry) => ({
    module: entry.module,
    services: entry.services,
  }));
  const subscriptionRunners = resolveModuleSubscriptions(mountedContexts);
  const projectionGroups = resolveModuleProjectionGroups(mountedContexts, subscriptionRunners);

  return {
    accountCapabilityRegistry,
    mountedContexts,
    mountedModules,
    services,
    projectionGroups,
    subscriptionRunners,
  };
}

function getContextPool(pools: ApiHostPools, hostName: ApiHostName, contextName: string): PgTransactionalPool {
  const pool = pools[contextName];
  if (isPgTransactionalPool(pool)) {
    return pool;
  }

  throw new Error(`API host '${hostName}' is missing a pool for context '${contextName}'.`);
}

function isPgTransactionalPool(value: unknown): value is PgTransactionalPool {
  return Boolean(value && typeof value === "object" && "query" in value);
}

export function resolveApiHostMounts(runtime: ApiHostRuntime): readonly ApiHostMount[] {
  return runtime.mountedContexts.flatMap((entry) =>
    entry.mountRole === "source-only"
      ? []
      : resolveModuleApiMounts(entry.module, entry.services as never).map((mount) => ({
          ...mount,
          contextName: entry.contextName,
        })),
  );
}

function getSeedDependencyNames(
  entry: ApiContextRegistryEntry,
  activeNames: readonly ApiHostContextName[],
): readonly ApiHostContextName[] {
  const activeNameSet = new Set(activeNames);
  return ((entry.manifest as ApiContextManifest).seedRequirements ?? []).filter(
    (dependency): dependency is ApiHostContextName => activeNameSet.has(dependency as ApiHostContextName),
  );
}

export function getApiHostSeedOrder(
  registry: ApiContextRegistry,
  hostName: ApiHostName,
  runtimeProfile?: ApiHostRuntimeProfile,
  options?: Pick<BcSeedOptions, "enabledDataProfiles" | "environmentName">,
): readonly string[] {
  const entries = getApiHostEntries(registry, hostName, runtimeProfile);
  const seedEntries = entries.filter(
    (entry) =>
      getApiHostMountRole(entry.manifest as ApiContextManifest, hostName, runtimeProfile) === "active" ||
      Boolean(options && entry.module.seedProfiles && seedProfilesOverlap(entry.module.seedProfiles, options)),
  );
  const seedNames = seedEntries.map((entry) => entry.contextName);
  const byName = new Map(entries.map((entry) => [entry.contextName, entry]));
  const visited = new Set<string>();
  const inProgress = new Set<string>();
  const orderedNames: ApiHostContextName[] = [];

  function visit(contextName: ApiHostContextName) {
    if (visited.has(contextName)) {
      return;
    }

    if (inProgress.has(contextName)) {
      throw new Error(`API host '${hostName}' has a circular seed dependency involving '${contextName}'.`);
    }

    const entry = byName.get(contextName);
    if (!entry) {
      throw new Error(`API host '${hostName}' is missing registry entry '${contextName}'.`);
    }

    inProgress.add(contextName);
    for (const dependencyName of getSeedDependencyNames(entry, seedNames)) {
      visit(dependencyName as ApiHostContextName);
    }
    inProgress.delete(contextName);
    visited.add(contextName);
    orderedNames.push(contextName);
  }

  for (const contextName of seedNames) {
    visit(contextName);
  }

  return orderedNames;
}

function shouldRunBootstrapDrain(options: ApiHostSeedOptions): boolean {
  return (
    options.fullBootstrapDrain === true ||
    options.seedContextDrain === true ||
    options.enabledDataProfiles.includes("scenario-seed")
  );
}

function shouldRunContextSeed(context: Pick<MountedContextRuntimeEntry, "module">, options: BcSeedOptions): boolean {
  return Boolean(context.module.seed && seedProfilesOverlap(context.module.seedProfiles, options));
}

export const DISPOSABLE_REPRESENTATIVE_CATALOG_REPLAY_TIMEOUT_MS = 14_400_000;

export type ApiHostSeedOptions = BcSeedOptions &
  Readonly<{
    runtimeProfile?: ApiHostRuntimeProfile;
    schemaBootstrap?: SchemaBootstrapOptions;
    /** Seed commands hold this direct connection separately from the capped context query pool. */
    schemaBootstrapLockPool?: PgTransactionalPool;
    /** Reuse the acquisition supplied by withSchemaBootstrapLock; the caller owns its lifetime. */
    schemaBootstrapLockAcquisition?: SchemaBootstrapLockAcquisition;
    /**
     * Upper bound for any single seed substep (schema bootstrap or module seed for one
     * context). When a substep exceeds it, seeding fails with a descriptive error instead of
     * hanging silently until the deploy quiesce kills the bootstrap job.
     */
    substepTimeoutMs?: number;
    /** Only the explicit disposable representative rebuild may extend Catalog seed work. */
    disposableRepresentativeCatalogReplay?: boolean;
    /**
     * Optional larger bound for Catalog projection replay after a database recovery. This
     * applies only to Catalog projection/seed substeps; schema bootstrap and other contexts
     * retain substepTimeoutMs.
     */
    catalogRecoveryTimeoutMs?: number;
    /**
     * Opt in to the full post-seed projection drain even when the enabled data
     * profiles would not trigger it. Worker-less runtimes (for example the
     * representative commerce state command) need converged read models so a
     * repeat run's seed reconciliation guards observe what earlier runs created.
     */
    fullBootstrapDrain?: boolean;
    /** Converge seed owners before/after reconciliation; the caller owns the remaining runtime drain. */
    seedContextDrain?: boolean;
    /** Fencing boundary for every seed projection sync and drain; seedApiHostIfEmpty requires it. */
    projectionGroupLeasePort?: ProjectionGroupLeasePort;
  }>;

async function runSeedSubstep<T>(
  label: string,
  timeoutMs: number | undefined,
  action: (signal: AbortSignal) => Promise<T>,
  settleActionOnTimeout = false,
): Promise<T> {
  const startedAt = Date.now();
  console.log(`[seed-api-host] ${label} started.`);
  try {
    const result = await withSeedSubstepTimeout(label, timeoutMs, action, settleActionOnTimeout);
    console.log(`[seed-api-host] ${label} completed in ${Date.now() - startedAt}ms.`);
    return result;
  } catch (error) {
    console.error(`[seed-api-host] ${label} failed after ${Date.now() - startedAt}ms.`, error);
    throw error;
  }
}

async function withSeedSubstepTimeout<T>(
  label: string,
  timeoutMs: number | undefined,
  action: (signal: AbortSignal) => Promise<T>,
  settleActionOnTimeout: boolean,
): Promise<T> {
  const abortController = new AbortController();
  const inFlight = new Set<Promise<unknown>>();
  seedSubstepInFlight.set(abortController.signal, inFlight);
  const actionPromise = Promise.resolve().then(() => action(abortController.signal));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (timeoutMs === undefined) {
      return await actionPromise;
    }
    return await Promise.race([
      actionPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new SeedApiHostSubstepTimeoutError(label, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (error instanceof SeedApiHostSubstepTimeoutError) {
      abortController.abort();
      void actionPromise.catch(() => undefined);
      await Promise.allSettled([...inFlight]);
      if (settleActionOnTimeout) await Promise.allSettled([actionPromise]);
    }
    throw error;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    seedSubstepInFlight.delete(abortController.signal);
  }
}

export class SeedApiHostSubstepTimeoutError extends Error {
  readonly code = "BOOTSTRAP_SEED_SUBSTEP_TIMEOUT";
  readonly failureClass = "bootstrap-seed-substep-timeout";

  constructor(label: string, timeoutMs: number) {
    super(
      `[seed-api-host] failure_class=bootstrap-seed-substep-timeout; substep '${label}' exceeded ${timeoutMs}ms without completing. ` +
        "This usually means a schema migration or seed is blocked on a database lock " +
        "(for example ACCESS EXCLUSIVE contention from live read traffic during a rolling deploy) " +
        "or is awaiting a projection no running worker can apply. Inspect active database sessions.",
    );
    this.name = "SeedApiHostSubstepTimeoutError";
  }
}

export async function seedApiHostIfEmpty(
  registry: ApiContextRegistry,
  hostName: ApiHostName,
  runtime: ApiHostRuntime,
  options: ApiHostSeedOptions & Readonly<{ projectionGroupLeasePort: ProjectionGroupLeasePort }>,
): Promise<void> {
  if (
    options.disposableRepresentativeCatalogReplay &&
    (hostName !== "platform-api" ||
      !["dev", "local"].includes(options.environmentName ?? "") ||
      !options.enabledDataProfiles?.includes("representative-catalog"))
  ) {
    throw new Error("Disposable representative Catalog replay requires an explicit local representative bootstrap.");
  }
  // Untyped callers can still omit the port; refuse before any bootstrap or seed work.
  if (!options.projectionGroupLeasePort) {
    throw new Error("API host seed requires a ProjectionGroupLeasePort; unleased seed drains are not allowed.");
  }
  if (options.schemaBootstrapLockAcquisition) {
    return seedApiHostIfEmptyWithHeldBootstrapLock(
      registry,
      hostName,
      runtime,
      options,
      options.schemaBootstrapLockAcquisition,
      options.projectionGroupLeasePort.runWithLease,
    );
  }
  const bootstrapLockContext = runtime.mountedContexts[0];
  if (!bootstrapLockContext) {
    return;
  }

  await withSchemaBootstrapLock(
    options.schemaBootstrapLockPool ?? bootstrapLockContext.pool,
    options.schemaBootstrap,
    (lockAcquisition) =>
      seedApiHostIfEmptyWithHeldBootstrapLock(
        registry,
        hostName,
        runtime,
        options,
        lockAcquisition,
        options.projectionGroupLeasePort.runWithLease,
      ),
  );
}

async function seedApiHostIfEmptyWithHeldBootstrapLock(
  registry: ApiContextRegistry,
  hostName: ApiHostName,
  hostRuntime: ApiHostRuntime,
  options: ApiHostSeedOptions,
  lockAcquisition: SchemaBootstrapLockAcquisition,
  runWithLease: ProjectionGroupLeaseRunner,
): Promise<void> {
  // The native Discovery host's groups are the host's alone in every environment: no seed sync or
  // drain applies them through TypeScript handlers, and the host catches up after.
  const runtime = withoutNativeHostProjections(hostRuntime);
  const mountedContextsByName = new Map(runtime.mountedContexts.map((entry) => [entry.contextName, entry]));
  const runBootstrapDrain = shouldRunBootstrapDrain(options);
  const seedContextDrain = options.seedContextDrain === true;
  // Every seeded context is followed by runtime-wide drains; each one passes over the groups an earlier
  // one left with nothing to apply. The final settle below still visits every group once.
  const drainMemory = createProjectionDrainMemory(runtime.mountedContexts);
  const substepTimeoutMs = options.substepTimeoutMs;
  const catalogRecoveryTimeoutMs = options.catalogRecoveryTimeoutMs ?? substepTimeoutMs;
  const schemaBootstrap: SchemaBootstrapOptions = {
    ...options.schemaBootstrap,
    advisoryLockMode: "held-by-caller",
  };

  for (const context of runtime.mountedContexts) {
    await runSeedSubstep(`schema-bootstrap:${context.contextName}`, substepTimeoutMs, () =>
      bootstrapContextDatabase(context.module, context.pool, schemaBootstrap),
    );
  }

  let catalogRecoveryDetected = false;
  if (options.catalogRecoveryTimeoutMs !== undefined) {
    const catalogStatuses = await refreshProjectionGroupStatuses(runtime, { contextName: "catalog" });
    const recoveryProjectionNames = catalogStatuses
      .filter((status) => status.recoveryRequired === true)
      .map((status) => status.projectionName)
      .sort();
    catalogRecoveryDetected = recoveryProjectionNames.length > 0;
    if (catalogRecoveryDetected) {
      console.log(
        JSON.stringify({
          type: "seed-api-host.catalog-recovery",
          projectionNames: recoveryProjectionNames,
          timeoutMs: options.catalogRecoveryTimeoutMs,
        }),
      );
    }
  }

  for (const contextName of getApiHostSeedOrder(registry, hostName, options.runtimeProfile, options)) {
    const context = mountedContextsByName.get(contextName);
    if (!context) {
      throw new Error(`API host '${hostName}' is missing mounted context '${contextName}' during seed.`);
    }

    const runContextSeed = shouldRunContextSeed(context, options);
    const isCatalogReplay = contextName === "catalog" && options.disposableRepresentativeCatalogReplay === true;
    const contextSeedTimeoutMs =
      contextName === "catalog" && catalogRecoveryDetected ? catalogRecoveryTimeoutMs : substepTimeoutMs;
    const seedTimeoutMs = isCatalogReplay ? DISPOSABLE_REPRESENTATIVE_CATALOG_REPLAY_TIMEOUT_MS : contextSeedTimeoutMs;
    if (!runContextSeed) {
      await runSeedSubstep(
        `seed:${contextName}`,
        seedTimeoutMs,
        (signal) => seedApiModuleForHostBootstrap(context, options, lockAcquisition, runWithLease, signal),
        isCatalogReplay,
      );
      continue;
    }

    if (context.mountRole === "source-only") {
      await runSeedSubstep(
        `seed:${contextName}`,
        seedTimeoutMs,
        (signal) => seedApiModuleForHostBootstrap(context, options, lockAcquisition, runWithLease, signal),
        isCatalogReplay,
      );
      await runSeedSubstep(`projection-drain:${contextName}`, contextSeedTimeoutMs, async (signal) => {
        await syncLocalProjectionGroups(context, { signal }, runWithLease);
        await seedApiModuleForHostBootstrap(context, options, lockAcquisition, runWithLease, signal);
        await syncLocalProjectionGroups(context, { signal }, runWithLease);
      });
      continue;
    }

    if (runBootstrapDrain) {
      await runSeedSubstep(`projection-sync:${contextName}`, contextSeedTimeoutMs, (signal) =>
        syncContextProjectionGroups(runtime, contextName, {
          requiredOnly: !seedContextDrain,
          context: { signal },
          runWithLease,
        }),
      );
    }
    await runSeedSubstep(
      `seed:${contextName}`,
      seedTimeoutMs,
      (signal) => seedApiModuleForHostBootstrap(context, options, lockAcquisition, runWithLease, signal),
      isCatalogReplay,
    );
    if (runBootstrapDrain) {
      await runSeedSubstep(`projection-drain:${contextName}`, contextSeedTimeoutMs, async (signal) => {
        await syncContextProjectionGroups(runtime, contextName, { context: { signal }, runWithLease });
        if (!seedContextDrain) await drainProjectionGroups(runtime, { signal }, runWithLease, drainMemory);
        await seedApiModuleForHostBootstrap(context, options, lockAcquisition, runWithLease, signal);
        await syncContextProjectionGroups(runtime, contextName, { context: { signal }, runWithLease });
        if (!seedContextDrain) await drainProjectionGroups(runtime, { signal }, runWithLease, drainMemory);
      });
    }
  }

  if (runBootstrapDrain) {
    if (!seedContextDrain) {
      await runSeedSubstep("projection-drain:all", substepTimeoutMs, (signal) =>
        drainProjectionGroups(runtime, { signal }, runWithLease, drainMemory),
      );
    }

    // A final reconciliation pass lets seeds that depend on downstream facts
    // (for example marketplace review seeds that need delivered fulfillment
    // shipments) complete once every context has seeded and drained.
    for (const contextName of getApiHostSeedOrder(registry, hostName, options.runtimeProfile, options)) {
      const context = mountedContextsByName.get(contextName);
      if (!context || !shouldRunContextSeed(context, options)) {
        continue;
      }
      const contextSeedTimeoutMs =
        contextName === "catalog" && catalogRecoveryDetected ? catalogRecoveryTimeoutMs : substepTimeoutMs;
      await runSeedSubstep(`seed-reconcile:${contextName}`, contextSeedTimeoutMs, async (signal) => {
        await seedApiModuleForHostBootstrap(context, options, lockAcquisition, runWithLease, signal);
        await syncContextProjectionGroups(runtime, contextName, { context: { signal }, runWithLease });
        if (!seedContextDrain) await drainProjectionGroups(runtime, { signal }, runWithLease, drainMemory);
      });
    }

    // Settle every subscription at its source head before the host reports ready.
    // Steady-state drains defer small idle checkpoint fast-forwards, which would
    // otherwise leave cross-context projections that subscribe to a subset of a
    // source's event types reporting a false tail lag whenever the source seeds
    // trailing non-subscribed events.
    if (!seedContextDrain) {
      await runSeedSubstep("projection-settle:all", substepTimeoutMs, (signal) =>
        drainProjectionGroups(runtime, { signal, settleIdleCheckpoints: true }, runWithLease, drainMemory),
      );
    }
  }
}

async function seedApiModuleForHostBootstrap(
  context: MountedContextRuntimeEntry,
  options: ApiHostSeedOptions,
  lockAcquisition: SchemaBootstrapLockAcquisition,
  runWithLease: ProjectionGroupLeaseRunner,
  signal: AbortSignal,
): Promise<void> {
  // A queued twin must not re-enter an active context's general seed against
  // events whose projections the predecessor may not have drained. Event
  // presence is not semantic readiness, though: contexts with required bootstrap
  // state may declare a narrow idempotent reconciler. Drain first so it observes
  // all predecessor events, reconcile, then drain the repair before readiness.
  if (
    lockAcquisition.waited &&
    context.mountRole === "active" &&
    shouldRunContextSeed(context, options) &&
    (await countEventsWithPrefix(context.pool, context.module.streamPrefix)) > 0
  ) {
    if (context.module.reconcileBootstrapState) {
      console.log(`${context.contextName} events already exist after queued bootstrap. Reconciling required state.`);
      await reconcileRequiredBootstrapState(context, options, runWithLease, signal);
      return;
    }
    console.log(
      `${context.contextName} events already exist after queued bootstrap. Draining existing events without general seed re-entry.`,
    );
    await syncLocalProjectionGroups(context, { signal }, runWithLease);
    return;
  }

  // A context seed that drains or rebuilds its own projections does so under each group's lease.
  await runWithLocalProjectionLeases(runWithLease, signal, () =>
    seedApiModuleIfEmpty(context.module, context.pool, context.services, {
      ...options,
      ...(options.disposableRepresentativeCatalogReplay && context.contextName === "catalog" ? { signal } : {}),
    }),
  );
  if (
    context.mountRole === "active" &&
    shouldRunContextSeed(context, options) &&
    context.module.reconcileBootstrapState &&
    !shouldRunBootstrapDrain(options)
  ) {
    console.log(`${context.contextName} seed completed. Reconciling required state before readiness.`);
    await reconcileRequiredBootstrapState(context, options, runWithLease, signal);
  }
}

async function reconcileRequiredBootstrapState(
  context: MountedContextRuntimeEntry,
  options: BcSeedOptions,
  runWithLease: ProjectionGroupLeaseRunner,
  signal: AbortSignal,
) {
  const reconcile = context.module.reconcileBootstrapState;
  if (!reconcile) {
    return;
  }

  await syncLocalProjectionGroups(context, { signal }, runWithLease);
  await runWithLocalProjectionLeases(runWithLease, signal, () => reconcile(context.pool, context.services, options));
  await syncLocalProjectionGroups(context, { signal }, runWithLease);
}
