import { type WorkerHostContextName } from "@chase-sets/platform-runtime/worker";
import { createPgPool } from "@chase-sets/event-core-postgres";
import {
  closeContextPools,
  createContextPools,
  type ContextPoolRegistry,
  type ContextPools,
} from "@chase-sets/platform-runtime/context-pools";
import {
  getContextDatabaseEnvName,
  getPlatformWorkerContextsForRuntimeProfile,
  type PlatformWorkerConfig,
} from "./config";
import { workerContextRegistry } from "./context-registry";

const PLATFORM_IDLE_TRANSACTION_TIMEOUT_MS = 15_000;

export function createPlatformWorkerPools(
  config: PlatformWorkerConfig,
): ContextPools<WorkerHostContextName<typeof workerContextRegistry>> {
  const platformWorkerPoolRegistry = {
    contextNames: getPlatformWorkerContextsForRuntimeProfile(config.runtimeProfile),
    getContextDatabaseEnvName,
    defaultPool: {
      max: 10,
      idleTimeoutMillis: 30_000,
      idleInTransactionSessionTimeoutMillis: PLATFORM_IDLE_TRANSACTION_TIMEOUT_MS,
      connectionTimeoutMillis: 5_000,
    },
  } satisfies ContextPoolRegistry<WorkerHostContextName<typeof workerContextRegistry>, PlatformWorkerConfig>;

  return createContextPools(platformWorkerPoolRegistry, config);
}

export const closePlatformWorkerPools = closeContextPools;

export class WorkerSettlementDirectDatabaseUrlRequiredError extends Error {
  readonly code = "WORKER_SETTLEMENT_DIRECT_DATABASE_URL_REQUIRED";

  constructor(managedCluster: boolean) {
    const urlKeys = managedCluster
      ? "BOOTSTRAP_DATABASE_URL_SETTLEMENT"
      : "BOOTSTRAP_DATABASE_URL_SETTLEMENT, DATABASE_URL_SETTLEMENT, or DATABASE_URL";
    super(
      `WORKER_SETTLEMENT_DIRECT_DATABASE_URL_REQUIRED: ${urlKeys} must provide a direct database URL for schema bootstrap.`,
    );
    this.name = "WorkerSettlementDirectDatabaseUrlRequiredError";
  }
}

export function selectSettlementBootstrapDatabaseUrl(
  config: PlatformWorkerConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  // A development stack binds this variable for the native host it built, over the stack's own CA. This client
  // refuses that CA, and the worker's ordinary URL already reaches the same database directly.
  const bootstrapUrl = config.discoveryLocalHost ? undefined : env.BOOTSTRAP_DATABASE_URL_SETTLEMENT?.trim();
  const directUrl = bootstrapUrl || config.contextDatabaseUrls.settlement || config.sharedDatabaseUrl;
  const managedCluster = config.deploymentEnvironment === "staging" || config.deploymentEnvironment === "production";
  // DigitalOcean's managed transaction pools use port 25061; direct cluster URLs use 25060.
  let parsed: URL;
  try {
    parsed = new URL(directUrl ?? "");
  } catch {
    throw new WorkerSettlementDirectDatabaseUrlRequiredError(managedCluster);
  }
  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    parsed.port === "25061" ||
    (managedCluster && parsed.port !== "25060")
  ) {
    throw new WorkerSettlementDirectDatabaseUrlRequiredError(managedCluster);
  }
  return directUrl!;
}

/**
 * The wake push dispatcher's LISTEN is the worker's only use of the direct
 * PLATFORM_WORK_SIGNAL_DATABASE_URL: LISTEN cannot ride a PgBouncer transaction pool, while the
 * work-signal store's claims, enqueues and cleanup are single statements or short transactions
 * with transaction-local settings, so they run on the pooled control pool. One connection caps
 * the worker's direct work-signal backends at that one listener.
 */
export const WORKER_WORK_SIGNAL_LISTENER_POOL_MAX = 1;

export function createWorkSignalListenerPool(config: PlatformWorkerConfig) {
  return createPgPool(config.workSignalDatabaseUrl ?? config.controlDatabaseUrl, {
    max: WORKER_WORK_SIGNAL_LISTENER_POOL_MAX,
    connectionTimeoutMillis: config.pool.connectionTimeoutMillis,
  });
}

export function createSettlementBootstrapPool(config: PlatformWorkerConfig) {
  return createPgPool(selectSettlementBootstrapDatabaseUrl(config), {
    max: 1,
    connectionTimeoutMillis: 5_000,
  });
}
