import { pathToFileURL } from "node:url";
import { bootstrapPlatformAdminPassword } from "@chase-sets/auth/server";
import { bootstrapPlatformAdminIdentity } from "@chase-sets/identity/server";
import { createTaxQuoteHostPort } from "@chase-sets/ordering/server";
import { syncContextProjectionGroups, withSchemaBootstrapLock } from "@chase-sets/bounded-context-runtime";
import {
  bootstrapPlatformControlPlane,
  createPostgresPlatformControlPlane,
  recordWorkerQuiesce,
} from "@chase-sets/platform-runtime/control-plane";
import {
  createProjectionGroupLeasePort,
  seedApiHostIfEmpty,
  SeedApiHostSubstepTimeoutError,
  type ProjectionGroupLeasePort,
} from "@chase-sets/platform-runtime/api";
import {
  PLATFORM_WORKER_KIND,
  quiescedDeploymentsIncludePlatformWorker,
} from "@chase-sets/platform-runtime/worker-event-capability";
import { createPlatformApiHost } from "./app";
import { createPlatformBootstrapStoragePorts } from "./bootstrap-storage";
import { loadBootstrapConfig, type PlatformApiBootstrapConfig } from "./config";
import { closePlatformApiPools, createSeedCommandPools, selectSeedCommandDatabaseConfig } from "./database-pools";
import { applySchemaNatively, lookAtSchemaNatively, skipNativeSchemaLook } from "./native-schema-look";
import { seedNatively, skipNativeSeed } from "./native-seed";
import { ensurePreviewPostgresDatabases } from "./preview-postgres";
import { apiContextRegistry } from "./context-registry";
import { createFakeMoneyMovementGateway, createFakePaymentProcessorGateway } from "./test-support/provider-gateways";
import { recordWorkerStartRows } from "./worker-start-rows";

// Keep every seed substep budget comfortably inside the deploy-quiesce window (the bootstrap
// job is killed ~780s in). A 30-minute lock budget could never clear before that kill, so it
// only produced silent hangs (exit 124) instead of an actionable error. Bounding the budgets
// here lets schema-bootstrap surface its descriptive lock-timeout error, and the substep
// timeout catches any non-lock stall, both well before the job is force-killed.
const DEPLOYMENT_SCHEMA_BOOTSTRAP_LOCK_WAIT_TIMEOUT_MS = 300_000;
const DEPLOYMENT_SEED_SUBSTEP_TIMEOUT_MS = 600_000;
/** From the start: a large database needs minutes for its unlogged tables, and the seeds need the rest of the Job's 780 s. */
const DEPLOYMENT_LOG_TABLES_MS = { beginUntil: 180_000, endAt: 540_000 };

export async function bootstrap(args: readonly string[] = []) {
  const startedAt = Date.now();
  // Readers wait while a large table is written again, so an environment asks for it at a quiet hour.
  const logTables =
    process.env.CHASE_SETS_LOG_PROJECTION_TABLES === "true"
      ? {
          beginUntil: startedAt + DEPLOYMENT_LOG_TABLES_MS.beginUntil,
          endAt: startedAt + DEPLOYMENT_LOG_TABLES_MS.endAt,
        }
      : null;
  if (args.length > 0 && (args.length !== 1 || args[0] !== "--disposable-representative-catalog-replay")) {
    throw new Error("Unsupported platform bootstrap selector.");
  }
  const disposableRepresentativeCatalogReplay = args.length === 1;
  const config = await runBootstrapPhase("load-config", () => loadBootstrapConfig());
  if (disposableRepresentativeCatalogReplay) {
    assertDisposableRepresentativeCatalogReplay(config);
  }
  if (config.previewPostgresAdminUrl) {
    await runBootstrapPhase("preview-postgres-databases", () => ensurePreviewPostgresDatabases(config));
  }
  const pools = await runBootstrapPhase("create-database-pools", () => createSeedCommandPools(config));

  const looksNatively = process.env.CHASE_SETS_NATIVE_SCHEMA_LOOK === "true";

  try {
    if (looksNatively) await lookAtSchemaNatively("before", selectSeedCommandDatabaseConfig(config));
    else skipNativeSchemaLook();
    if (process.env.CHASE_SETS_NATIVE_SCHEMA_APPLY === "true") {
      await runBootstrapPhase("native-schema-apply", () =>
        applySchemaNatively(selectSeedCommandDatabaseConfig(config)),
      );
    }
    await runBootstrapPhase("platform-control-plane", () => bootstrapPlatformControlPlane(pools.control));
    const controlPlane = createPostgresPlatformControlPlane(pools.control);
    const projectionGroupLeasePort = createProjectionGroupLeasePort(controlPlane, "platform-api");
    // The deployment quiesce sets this only after it confirmed that no platform worker pod remains, which
    // retires every earlier worker for producers gated on worker event capability.
    if (quiescedDeploymentsIncludePlatformWorker(process.env.CHASE_SETS_QUIESCED_DEPLOYMENTS)) {
      await runBootstrapPhase("platform-worker-quiesce", () =>
        recordWorkerQuiesce(pools.control, PLATFORM_WORKER_KIND),
      );
    }
    const paymentProcessorGateway = createFakePaymentProcessorGateway();
    const runtime = await runBootstrapPhase("create-runtime", () =>
      createPlatformApiHost({
        pools,
        runtimeProfile: config.runtimeProfile,
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          ...createPlatformBootstrapStoragePorts(config),
          processorGateway: paymentProcessorGateway,
          paymentProcessorPublicConfiguration: paymentProcessorGateway.getPublicConfiguration(),
          moneyMovementGateway: createFakeMoneyMovementGateway(),
          ...createTaxQuoteHostPort(config),
        },
      }),
    );
    await withSchemaBootstrapLock(
      pools.schemaBootstrapLockPool,
      {
        lockAcquisitionTimeoutMs: DEPLOYMENT_SCHEMA_BOOTSTRAP_LOCK_WAIT_TIMEOUT_MS,
      },
      async (schemaBootstrapLockAcquisition) => {
        await runBootstrapPhase("seed-api-host", () =>
          seedApiHostIfEmpty(apiContextRegistry, "platform-api", runtime, {
            schemaBootstrapLockPool: pools.schemaBootstrapLockPool,
            schemaBootstrapLockAcquisition,
            projectionGroupLeasePort,
            enabledDataProfiles: config.dataProfiles ?? [],
            environmentName: config.deploymentEnvironment ?? null,
            runtimeProfile: config.runtimeProfile,
            substepTimeoutMs: DEPLOYMENT_SEED_SUBSTEP_TIMEOUT_MS,
            ...(disposableRepresentativeCatalogReplay ? { disposableRepresentativeCatalogReplay: true } : {}),
            schemaBootstrap: {
              lockAcquisitionTimeoutMs: DEPLOYMENT_SCHEMA_BOOTSTRAP_LOCK_WAIT_TIMEOUT_MS,
              lockTimeoutRetryBudgetMs: DEPLOYMENT_SCHEMA_BOOTSTRAP_LOCK_WAIT_TIMEOUT_MS,
              logTables,
            },
          }),
        );
        await runBootstrapPhase("worker-start-rows", () => recordWorkerStartRows(pools, config.runtimeProfile));

        const platformAdmin = config.platformAdmin;
        if (platformAdmin) {
          const identityServices = runtime.services.identity as Parameters<typeof bootstrapPlatformAdminIdentity>[0];
          const authServices = runtime.services.auth as Parameters<typeof bootstrapPlatformAdminPassword>[0];
          const admin = await runBootstrapPhase("platform-admin-identity", async () => {
            // A prior worker-less bootstrap may have committed Identity events without projecting them.
            await syncBootstrapProjectionGroups(runtime, "identity", projectionGroupLeasePort);
            return bootstrapPlatformAdminIdentity(identityServices, {
              email: platformAdmin.email,
              displayName: platformAdmin.displayName,
              accountName: platformAdmin.accountName,
            });
          });

          await runBootstrapPhase("auth-projection-sync", () =>
            syncBootstrapProjectionGroups(runtime, "auth", projectionGroupLeasePort),
          );
          await runBootstrapPhase("platform-admin-password", () =>
            bootstrapPlatformAdminPassword(authServices, {
              userId: admin.userId,
              credentialId: admin.credentialId,
              password: platformAdmin.password,
            }),
          );
          console.log("Platform admin bootstrap reconciled.");
        }
        if (process.env.CHASE_SETS_NATIVE_SEED === "true") await seedNatively(selectSeedCommandDatabaseConfig(config));
        else skipNativeSeed();
      },
    );

    if (looksNatively) await lookAtSchemaNatively("after", selectSeedCommandDatabaseConfig(config));
    console.log("Platform API bootstrap complete.");
  } finally {
    await runBootstrapPhase("close-database-pools", () => closePlatformApiPools(pools));
  }
}

function assertDisposableRepresentativeCatalogReplay(config: PlatformApiBootstrapConfig): void {
  const sandboxId = process.env.CHASE_SETS_SANDBOX_ID;
  const postgresPort = process.env.POSTGRES_DEV_HOST_PORT;
  const profiles = config.dataProfiles ?? [];
  if (
    !["dev", "local"].includes(config.deploymentEnvironment ?? "") ||
    !sandboxId ||
    !/^[a-z0-9][a-z0-9-]{0,23}$/.test(sandboxId) ||
    !postgresPort ||
    !/^\d+$/.test(postgresPort) ||
    Number(postgresPort) < 1 ||
    Number(postgresPort) > 65535 ||
    config.sharedDatabaseUrl ||
    profiles.length !== 3 ||
    !(["critical-bootstrap", "catalog-integration-bootstrap", "representative-catalog"] as const).every((profile) =>
      profiles.includes(profile),
    )
  ) {
    throw new Error(
      "Disposable representative Catalog replay requires the canonical local sandbox and replay profiles.",
    );
  }
  const target = selectSeedCommandDatabaseConfig(config);
  const prefix = `cs_${sandboxId}`.replace(/[^a-z0-9]+/g, "_").replace(/_+$/g, "");
  const matchesSandbox = (value: string | null | undefined, database: string) => {
    if (!value) return false;
    const expected = new URL(`postgresql://${database}:${database}@localhost:${postgresPort}/${database}`);
    try {
      return new URL(value).href === expected.href;
    } catch {
      return false;
    }
  };
  if (
    !matchesSandbox(target.controlDatabaseUrl, `${prefix}_control`) ||
    !matchesSandbox(target.contextDatabaseUrls.catalog, `${prefix}_catalog`) ||
    (target.workSignalDatabaseUrl && !matchesSandbox(target.workSignalDatabaseUrl, `${prefix}_control`)) ||
    !apiContextRegistry.every(({ contextName }) =>
      matchesSandbox(target.contextDatabaseUrls[contextName], `${prefix}_${contextName.replaceAll("-", "_")}`),
    ) ||
    Object.entries(target.contextWaiterDatabaseUrls ?? {}).some(
      ([name, value]) => !matchesSandbox(value, `${prefix}_${name.replaceAll("-", "_")}`),
    )
  ) {
    throw new Error("Disposable representative Catalog replay refuses non-canonical sandbox database targets.");
  }
}

async function runBootstrapPhase<T>(phase: string, action: () => T | Promise<T>): Promise<T> {
  const startedAt = Date.now();
  console.log(`[platform-bootstrap] ${phase} started.`);
  try {
    const result = await action();
    console.log(`[platform-bootstrap] ${phase} completed in ${Date.now() - startedAt}ms.`);
    return result;
  } catch (error) {
    console.error(`[platform-bootstrap] ${phase} failed after ${Date.now() - startedAt}ms.`, error);
    throw error;
  }
}

export async function syncBootstrapProjectionGroups(
  runtime: Parameters<typeof syncContextProjectionGroups>[0],
  contextName: string,
  leasePort: ProjectionGroupLeasePort,
  timeoutMs = DEPLOYMENT_SEED_SUBSTEP_TIMEOUT_MS,
): Promise<void> {
  const abort = new AbortController();
  const work = syncContextProjectionGroups(runtime, contextName, {
    context: { signal: abort.signal },
    runWithLease: leasePort.runWithLease,
  });
  const timeoutError = new SeedApiHostSubstepTimeoutError(`projection-sync:${contextName}`, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (abort.signal.aborted) {
      await Promise.allSettled([work]);
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void bootstrap(process.argv.slice(2)).catch((error) => {
    console.error("Platform API bootstrap failed.", error);
    process.exit(1);
  });
}
