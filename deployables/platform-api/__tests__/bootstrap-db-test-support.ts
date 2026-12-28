import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import {
  createMultiContextTestDatabaseUrls,
  createTestDatabaseSetSnapshot,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
  type TestDatabaseSetSnapshot,
} from "@chase-sets/bounded-context-runtime/test-support";
import { SCHEMA_BOOTSTRAP_ADVISORY_LOCK_NAMESPACE } from "@chase-sets/bounded-context-runtime";
import { settleAggregateSnapshotSaves, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { getApiHostContextNames } from "@chase-sets/platform-runtime/api";
import type { ListingPhotoStorage } from "@chase-sets/marketplace/server";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";
import { apiContextRegistry } from "../src/context-registry";
import type { PlatformApiContextName } from "../src/config";

export type PlatformApiTestPools = ReturnType<typeof createPlatformApiPools>;
export const platformApiContextNames = getApiHostContextNames(apiContextRegistry, "platform-api");
export const listingPhotoStorage: ListingPhotoStorage = {
  async getObject() {
    return null;
  },
  async putObject(input) {
    return { key: input.key, publicUrl: `https://assets.test/${input.key}` };
  },
};
function requireDatabaseBaseUrl(): string {
  const databaseBaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for database-backed platform-api tests.");
  return databaseBaseUrl;
}
export function requireCatalogContext() {
  const catalogContext = apiContextRegistry.find((context) => context.contextName === "catalog");
  if (!catalogContext) throw new Error("Expected catalog context in platform-api registry.");
  return catalogContext;
}
export type PlatformApiBootstrapTestState = Readonly<{
  databaseUrls: Readonly<Record<PlatformApiContextName, string>>;
  pools: PlatformApiTestPools;
}>;
export const RETAINED_STATE_HANDOFF_ERROR = "RETAINED_STATE_HANDOFF_NOT_ARMED";

/**
 * The seam the bootstrap harness consumes. `consumeFor` is called once per case
 * from `beforeEach` with that case's name and returns `true` only for the single
 * named case that the previous case explicitly armed; every other case — in this
 * partition file and in every other one — falls through to the ordinary schema
 * reset.
 */
export type PlatformApiRetainedStateHandoffSeam = Readonly<{
  caseName: string;
  consumeFor: (currentCaseName: string | undefined) => boolean;
}>;

/**
 * An explicit, single-purpose, fail-closed retained-state handoff between two
 * adjacent cases in one partition file. The producing case calls `arm` with the
 * receipt the consuming case needs; the consuming case calls `requireRetained`,
 * which throws `RETAINED_STATE_HANDOFF_NOT_ARMED` unless the producing case ran
 * AND the harness actually skipped the reset for this case. A consuming case run
 * on its own therefore fails closed instead of passing on a freshly reset
 * database.
 */
export type PlatformApiRetainedStateHandoff<TReceipt> = PlatformApiRetainedStateHandoffSeam &
  Readonly<{
    arm: (receipt: TReceipt) => void;
    requireRetained: () => TReceipt;
  }>;

export function createPlatformApiRetainedStateHandoff<TReceipt>(
  caseName: string,
): PlatformApiRetainedStateHandoff<TReceipt> {
  let armed: Readonly<{ receipt: TReceipt }> | undefined;
  let consumed = false;

  return {
    caseName,
    consumeFor(currentCaseName) {
      if (currentCaseName !== caseName || !armed || consumed) return false;
      consumed = true;
      return true;
    },
    arm(receipt) {
      if (armed) {
        throw new Error(`${RETAINED_STATE_HANDOFF_ERROR}: the '${caseName}' handoff was armed more than once.`);
      }
      armed = { receipt };
    },
    requireRetained() {
      if (!armed) {
        throw new Error(
          `${RETAINED_STATE_HANDOFF_ERROR}: '${caseName}' ran without its producing case arming the handoff, ` +
            "so its database was reset and no retained state exists to assert against.",
        );
      }
      if (!consumed) {
        throw new Error(
          `${RETAINED_STATE_HANDOFF_ERROR}: '${caseName}' did not inherit the retained database; the harness ` +
            "reset its schemas because the handoff was not consumed for this case.",
        );
      }
      return armed.receipt;
    },
  };
}

export type PlatformApiBootstrapTestHarnessOptions = Readonly<{
  activeContextNames?: readonly PlatformApiContextName[];
  /**
   * Opt-in only. When absent — which is every caller except the one case that
   * deliberately inherits its predecessor's database — every case in the file
   * keeps its per-case `resetMultiContextTestSchemas`.
   */
  retainedStateHandoff?: PlatformApiRetainedStateHandoffSeam;
  /**
   * Opt-in only, for a file whose cases all start from the same expensive state.
   * It runs against empty databases, using the state just assigned, and every
   * case then starts on databases as it left them instead of on empty ones:
   * its own copies where the server does not flush to disk, as in PR CI, and
   * freshly reset and prepared ones elsewhere. A case whose subject is that
   * preparation belongs in a file without this option.
   */
  prepareCaseState?: () => Promise<void>;
}>;

export function createPlatformApiBootstrapTestHarness(
  databaseSuffix: string,
  assignState: (state: PlatformApiBootstrapTestState) => void,
  options: PlatformApiBootstrapTestHarnessOptions = {},
): void {
  if (options.prepareCaseState) {
    if (options.retainedStateHandoff) {
      throw new Error("A bootstrap test harness cannot both retain state between cases and prepare it for each.");
    }
    createPreparedCaseStateHarness(databaseSuffix, assignState, options.prepareCaseState, options.activeContextNames);
    return;
  }

  let state: PlatformApiBootstrapTestState | undefined;
  const activeContextNames = options.activeContextNames ?? platformApiContextNames;

  beforeAll(async () => {
    const databaseBaseUrl = requireDatabaseBaseUrl();
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl,
      platformApiContextNames,
      databaseSuffix,
    ) as Readonly<Record<PlatformApiContextName, string>>;
    await ensureMultiContextTestDatabases(databaseBaseUrl, selectPlatformApiContexts(databaseUrls, activeContextNames));
    state = openTestState(databaseUrls);
    assignState(state);
  });

  beforeEach(async (testContext) => {
    if (!state) {
      throw new Error("Platform API bootstrap test harness was not initialized.");
    }
    if (options.retainedStateHandoff?.consumeFor(testContext.task.name) === true) {
      return;
    }
    await resetMultiContextTestSchemas(selectPlatformApiContexts(state.pools, activeContextNames));
  }, 30_000);

  afterAll(async () => {
    if (state) {
      await closePlatformApiPools(state.pools);
    }
  });
}

function openTestState(databaseUrls: Readonly<Record<PlatformApiContextName, string>>): PlatformApiBootstrapTestState {
  const pools = createPlatformApiPools({
    runtimeProfile: "public",
    sharedDatabaseUrl: null,
    contextDatabaseUrls: databaseUrls,
    port: 6182,
  });
  return { databaseUrls, pools };
}

const preparedCaseStateTimeoutMs = 300_000;

function createPreparedCaseStateHarness(
  databaseSuffix: string,
  assignState: (state: PlatformApiBootstrapTestState) => void,
  prepareCaseState: () => Promise<void>,
  activeContextNames: readonly PlatformApiContextName[] = platformApiContextNames,
): void {
  let inactiveDatabaseUrls: Readonly<Record<string, string>> = {};
  let snapshot: TestDatabaseSetSnapshot<PlatformApiContextName> | undefined;
  let state: PlatformApiBootstrapTestState | undefined;

  function openState(databaseUrls: Readonly<Record<string, string>>): void {
    state = openTestState({ ...inactiveDatabaseUrls, ...databaseUrls } as Record<PlatformApiContextName, string>);
    assignState(state);
  }

  // The databases can be copied, reset or dropped only while no pool is open on them.
  async function closeState(): Promise<void> {
    const open = state;
    state = undefined;
    if (!open) return;
    await settleAggregateSnapshotSaves();
    await closePlatformApiPools(open.pools);
  }

  beforeAll(async () => {
    const databaseBaseUrl = requireDatabaseBaseUrl();
    inactiveDatabaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, platformApiContextNames, databaseSuffix);
    snapshot = await createTestDatabaseSetSnapshot(
      databaseBaseUrl,
      activeContextNames,
      databaseSuffix,
      async (databaseUrls) => {
        openState(databaseUrls);
        try {
          await prepareCaseState();
        } catch (error) {
          // Why the preparation failed matters more than a failure to close after it.
          await closeState().catch(() => undefined);
          throw error;
        }
        await closeState();
      },
    );
  }, preparedCaseStateTimeoutMs);

  beforeEach(async () => {
    if (!snapshot) {
      throw new Error("Platform API bootstrap test harness was not initialized.");
    }
    await snapshot.restore();
    openState(snapshot.databaseUrls);
  }, preparedCaseStateTimeoutMs);

  afterEach(closeState);

  afterAll(async () => {
    await snapshot?.close();
  });
}

function selectPlatformApiContexts<T>(
  resources: Readonly<Record<PlatformApiContextName, T>>,
  contextNames: readonly PlatformApiContextName[],
): Readonly<Record<string, T>> {
  return Object.fromEntries(contextNames.map((contextName) => [contextName, resources[contextName]]));
}

export async function holdSchemaBootstrapAdvisoryLock(
  pool: PlatformApiTestPools[PlatformApiContextName],
): Promise<() => Promise<void>> {
  const client: PgPoolClient = await pool.connect();
  let released = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended(($1::text || ':' || current_database()), 0))", [
      SCHEMA_BOOTSTRAP_ADVISORY_LOCK_NAMESPACE,
    ]);
  } catch (error) {
    client.release(error);
    throw error;
  }
  return async () => {
    if (released) return;
    released = true;
    try {
      await client.query("SELECT pg_advisory_unlock_all()");
    } finally {
      client.release();
    }
  };
}
export async function hasSettledWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}
