import { randomUUID } from "node:crypto";
import type { BcApiModule, BcSeedOptions } from "@chase-sets/bounded-context-module";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPgPool, settleAggregateSnapshotSaves, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { Hono } from "hono";
import { afterAll, afterEach, vi } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createProjectionDrainMemory,
  drainContextRuntime,
  drainProjectionGroups,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  seedApiModuleIfEmpty,
  syncContextProjectionGroups,
  type ContextProjectionGroup,
  type ContextSubscriptionRunner,
  type MountedContextRuntimeEntry,
} from "./index";
import { createOwnedDatabaseUrl, ensureOwnedPostgresDatabases, parseOwnedDatabaseUrl } from "./provisioning";

type TestHonoEnv = {
  Variables: {
    actor: unknown;
    context: unknown;
  };
};

export type TestResolvedActor = Readonly<{
  sessionId: string;
  tenantId: string;
  userId: string;
  accountId: string;
  membershipId: string;
  roleKey: string;
  permissions: readonly string[];
}>;

export type TestActorOverrides = Partial<TestResolvedActor>;

export type TestRequestContext = Readonly<{
  actor: TestResolvedActor | null;
  context: EventStoreContext | null;
}>;

export type TestEventStoreContextOverrides = Readonly<{
  tenantId?: string;
  performedByUserId?: string;
  forAccountId?: string;
  trace?: EventStoreContext["trace"];
}>;

export type CreateTestAppOptions<TEnv extends TestHonoEnv> = Readonly<{
  actor: TEnv["Variables"]["actor"];
  context?: TEnv["Variables"]["context"] | ((actor: TEnv["Variables"]["actor"]) => TEnv["Variables"]["context"]);
  routes: (app: Hono<TEnv>) => void;
}>;

type MockResetTarget = Readonly<{
  mockReset: () => unknown;
}>;

const testSchemaResetConcurrency = 2;
const testDatabaseExtensions: Readonly<Record<string, readonly string[]>> = {
  discovery: ["vector", "pg_trgm"],
};

export function createAnonymousTestActor(): null {
  return null;
}

export function createAccountUserTestActor(overrides: TestActorOverrides = {}): TestResolvedActor {
  return {
    sessionId: "ses_test",
    tenantId: "tnt_identity",
    userId: "usr_test",
    accountId: "acc_test",
    membershipId: "mbr_test",
    roleKey: "owner",
    permissions: ["accounts.view", "accounts.manage"],
    ...overrides,
  };
}

export function createAdminTestActor(overrides: TestActorOverrides = {}): TestResolvedActor {
  return createAccountUserTestActor({
    sessionId: "ses_admin",
    userId: "usr_admin",
    accountId: "acc_admin",
    membershipId: "mbr_admin",
    roleKey: "platform-admin",
    permissions: ["accounts.view", "accounts.manage", "security.manage", "support.manage"],
    ...overrides,
  });
}

export function createInternalSystemTestActor(overrides: TestActorOverrides = {}): TestResolvedActor {
  return createAccountUserTestActor({
    sessionId: "system:test",
    userId: "usr_system",
    accountId: "acc_system",
    membershipId: "mbr_system",
    roleKey: "system",
    permissions: ["system"],
    ...overrides,
  });
}

export function createTestEventStoreContext(
  actor: TestResolvedActor,
  overrides: TestEventStoreContextOverrides = {},
): EventStoreContext {
  return {
    tenantId: (overrides.tenantId ?? actor.tenantId) as never,
    audit: {
      performedByUserId: (overrides.performedByUserId ?? actor.userId) as never,
      forAccountId: (overrides.forAccountId ?? actor.accountId) as never,
    },
    ...(overrides.trace !== undefined ? { trace: overrides.trace } : {}),
  };
}

export function createAnonymousTestRequestContext(): TestRequestContext {
  return {
    actor: createAnonymousTestActor(),
    context: null,
  };
}

export function createAccountUserTestRequestContext(
  options: Readonly<{
    actor?: TestActorOverrides;
    context?: TestEventStoreContextOverrides;
  }> = {},
): TestRequestContext {
  const actor = createAccountUserTestActor(options.actor);

  return {
    actor,
    context: createTestEventStoreContext(actor, options.context),
  };
}

export function createAdminTestRequestContext(
  options: Readonly<{
    actor?: TestActorOverrides;
    context?: TestEventStoreContextOverrides;
  }> = {},
): TestRequestContext {
  const actor = createAdminTestActor(options.actor);

  return {
    actor,
    context: createTestEventStoreContext(actor, options.context),
  };
}

export function createInternalSystemTestRequestContext(
  options: Readonly<{
    actor?: TestActorOverrides;
    context?: TestEventStoreContextOverrides;
  }> = {},
): TestRequestContext {
  const actor = createInternalSystemTestActor(options.actor);

  return {
    actor,
    context: createTestEventStoreContext(actor, options.context),
  };
}

function createDefaultTestContext(actor: unknown): EventStoreContext | null {
  if (!actor || typeof actor !== "object") {
    return null;
  }

  const candidate = actor as Partial<TestResolvedActor>;
  if (!candidate.tenantId || !candidate.userId || !candidate.accountId) {
    return null;
  }

  return createTestEventStoreContext(candidate as TestResolvedActor);
}

function resolveTestAppContext<TEnv extends TestHonoEnv>(
  options: CreateTestAppOptions<TEnv>,
): TEnv["Variables"]["context"] {
  if (options.context === undefined) {
    return createDefaultTestContext(options.actor) as TEnv["Variables"]["context"];
  }

  if (typeof options.context === "function") {
    const createContext = options.context as (actor: TEnv["Variables"]["actor"]) => TEnv["Variables"]["context"];
    return createContext(options.actor);
  }

  return options.context;
}

export function createTestApp<TEnv extends TestHonoEnv>(options: CreateTestAppOptions<TEnv>): Hono<TEnv> {
  const app = new Hono<TEnv>();

  app.use("*", async (c, next) => {
    c.set("actor", options.actor as never);
    c.set("context", resolveTestAppContext(options) as never);
    await next();
  });

  options.routes(app);

  return app;
}

export function resetMockState(...resetTargets: readonly MockResetTarget[]): void {
  vi.clearAllMocks();

  for (const resetTarget of resetTargets) {
    resetTarget.mockReset();
  }
}

export function useMockReset(...resetTargets: readonly MockResetTarget[]): void {
  afterEach(() => {
    resetMockState(...resetTargets);
  });
}

/** The names made up below, and the server each was then created on. */
const generatedTestDatabases = new Map<string, string | null>();

// A server that outlives the run would otherwise keep every finished file's databases. The first hook a file
// registers runs last, so the file has closed its own connections by then. PR CI throws its server away.
if (!process.env.CI) {
  try {
    afterAll(dropGeneratedTestDatabases);
  } catch {
    // A process that a test starts imports this too. It has no test runner, and its parent drops the databases.
  }
}

/**
 * Drops the databases this file created under a generated name, and the role made for each. One that is still
 * connected to is left alone.
 */
export async function dropGeneratedTestDatabases(): Promise<void> {
  const created = [...generatedTestDatabases].flatMap(([name, server]) => (server ? [{ name, server }] : []));
  generatedTestDatabases.clear();
  for (const server of new Set(created.map((database) => database.server))) {
    const adminPool = createPgPool(server);
    await Promise.all(
      created
        .filter((database) => database.server === server)
        .map(async ({ name }) => {
          try {
            await adminPool.query(`DROP DATABASE IF EXISTS "${name}"`);
            await adminPool.query(`DROP ROLE IF EXISTS "${name}"`);
          } catch (error) {
            console.warn(`Test database ${name} was left behind: ${error instanceof Error ? error.message : error}`);
          }
        }),
    );
    await closeMultiContextTestPools({ admin: adminPool });
  }
}

export function createMultiContextTestDatabaseName(scope: string, contextName: string): string {
  const normalizedScope = scope
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 32);
  const normalizedContext = contextName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 16);

  const name = `${normalizedScope}_${normalizedContext}_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  generatedTestDatabases.set(name, null);
  return name;
}

export function createMultiContextTestDatabaseUrls<TContextName extends string>(
  adminDatabaseUrl: string,
  contextNames: readonly TContextName[],
  scope: string,
): Readonly<Record<TContextName, string>> {
  return Object.fromEntries(
    contextNames.map((contextName) => {
      const databaseName = createMultiContextTestDatabaseName(scope, contextName);
      return [contextName, createOwnedDatabaseUrl(adminDatabaseUrl, databaseName, databaseName)];
    }),
  ) as Readonly<Record<TContextName, string>>;
}

export async function ensureMultiContextTestDatabases(
  adminDatabaseUrl: string,
  databaseUrls: Readonly<Record<string, string>>,
): Promise<void> {
  const adminPool: PgTransactionalPool = createPgPool(adminDatabaseUrl);
  for (const databaseUrl of Object.values(databaseUrls)) {
    const { databaseName } = parseOwnedDatabaseUrl(databaseUrl);
    if (generatedTestDatabases.has(databaseName)) generatedTestDatabases.set(databaseName, adminDatabaseUrl);
  }

  try {
    await ensureOwnedPostgresDatabases(adminPool, databaseUrls);
  } finally {
    await (adminPool as unknown as { end: () => Promise<void> }).end();
  }

  for (const [contextName, databaseUrl] of Object.entries(databaseUrls)) {
    const spec = parseOwnedDatabaseUrl(databaseUrl);
    const extensions = testDatabaseExtensions[contextName] ?? testDatabaseExtensions[spec.roleName] ?? [];

    if (extensions.length === 0) {
      continue;
    }

    const extensionAdminUrl = new URL(adminDatabaseUrl);
    extensionAdminUrl.pathname = `/${spec.databaseName}`;

    const extensionPool: PgTransactionalPool = createPgPool(extensionAdminUrl.toString());

    try {
      for (const extensionName of extensions) {
        await extensionPool.query(`CREATE EXTENSION IF NOT EXISTS "${extensionName}"`);
      }
    } finally {
      await (extensionPool as unknown as { end: () => Promise<void> }).end();
    }
  }
}

export function createMultiContextTestPools<TContextName extends string>(
  databaseUrls: Readonly<Record<TContextName, string>>,
): Readonly<Record<TContextName, PgTransactionalPool>> {
  return Object.fromEntries(
    (Object.entries(databaseUrls) as [TContextName, string][]).map(([contextName, databaseUrl]) => [
      contextName,
      createPgPool(databaseUrl),
    ]),
  ) as Readonly<Record<TContextName, PgTransactionalPool>>;
}

export async function resetMultiContextTestSchemas(pools: Readonly<Record<string, unknown>>): Promise<void> {
  // Commands do not wait for their snapshot. One still being saved takes its locks in another order than the reset.
  await settleAggregateSnapshotSaves();
  const poolsByDatabaseTarget = new Map<unknown, PgTransactionalPool>();

  for (const pool of Object.values(pools).filter(isPgTransactionalPool)) {
    const databaseTarget = resolvePgPoolDatabaseTarget(pool);
    if (!poolsByDatabaseTarget.has(databaseTarget)) {
      poolsByDatabaseTarget.set(databaseTarget, pool);
    }
  }

  await forEachWithConcurrency([...poolsByDatabaseTarget.values()], testSchemaResetConcurrency, (pool) => {
    return pool.query("DROP OWNED BY CURRENT_USER CASCADE; GRANT ALL PRIVILEGES ON SCHEMA public TO CURRENT_USER;");
  });
}

// DROP OWNED BY CURRENT_USER is database-wide, not pool-scoped, so distinct pools targeting the same database must collapse to one reset to avoid a lock-order deadlock (40P01).
function resolvePgPoolDatabaseTarget(pool: PgTransactionalPool): unknown {
  const connectionString = (pool as unknown as { options?: { connectionString?: unknown } }).options?.connectionString;

  if (typeof connectionString !== "string") {
    return pool;
  }

  try {
    const url = new URL(connectionString);
    return `${url.hostname}:${url.port || "5432"}${url.pathname}`;
  } catch {
    return pool;
  }
}

/**
 * Empties what a crash or a failover empties while a context's projection tables are still unlogged: every table that
 * its schema and migrations leave so before the last migration logs them, and the recovery markers. A database whose
 * tables are logged keeps them through a crash; this stands for one that lost its rows.
 */
export async function loseProjectionTables(
  pool: PgTransactionalPool,
  module: Pick<BcApiModule, "schemaMigrations"> & Parameters<typeof composeModuleSchemaSql>[0],
): Promise<readonly string[]> {
  const unlogged = new Set(["event_projection_recovery_markers"]);
  const sql = [composeModuleSchemaSql(module), ...(module.schemaMigrations ?? []).flatMap((m) => m.statements)];
  for (const [, created, altered, persistence] of sql
    .join("\n")
    .matchAll(
      /CREATE\s+UNLOGGED\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)|ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\w+)\s+SET\s+(UNLOGGED|LOGGED)/gi,
    ))
    if (persistence?.toUpperCase() === "LOGGED") unlogged.delete(altered!);
    else unlogged.add(created ?? altered!);
  const { rows } = await pool.query<{ name: string }>(
    "SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relname = ANY($1) ORDER BY relname",
    [[...unlogged]],
  );
  const names = rows.map(({ name }) => name);
  await pool.query(`TRUNCATE ${names.join(", ")}`);
  return names;
}

export async function closeMultiContextTestPools(pools: Readonly<Record<string, unknown>>): Promise<void> {
  await settleAggregateSnapshotSaves();
  await Promise.all(
    Object.values(pools)
      .filter(isPgTransactionalPool)
      .map((pool) => (pool as unknown as { end: () => Promise<void> }).end()),
  );
}

function isPgTransactionalPool(value: unknown): value is PgTransactionalPool {
  return Boolean(value && typeof value === "object" && "query" in value);
}

export type TestDatabaseSnapshot = Readonly<{
  /** The URL of the database that restore() hands out. */
  databaseUrl: string;
  /** Returns a pool on the database as prepared, whatever the previous test did to it. */
  restore: () => Promise<PgTransactionalPool>;
  close: () => Promise<void>;
}>;

/**
 * Gives every test the same prepared database, for suites whose bootstrap and seed cost more than the
 * tests. A test may change schema, functions, data and sequences, and must close every other connection
 * it opened.
 *
 * Where the server does not flush to disk, as in PR CI, the database is prepared once and each test gets a
 * copy of it. Elsewhere it is reset and prepared again for each test: replacing a copy forces a checkpoint,
 * which takes longer than preparing once that checkpoint has to flush.
 */
export async function createTestDatabaseSnapshot(
  adminDatabaseUrl: string,
  contextName: string,
  scope: string,
  prepare: (pool: PgTransactionalPool) => Promise<unknown>,
  options: Readonly<{ copy?: boolean }> = {},
): Promise<TestDatabaseSnapshot> {
  const snapshotUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, [contextName], scope);
  const snapshotUrl = snapshotUrls[contextName]!;
  await ensureMultiContextTestDatabases(adminDatabaseUrl, snapshotUrls);
  const snapshotPool = createPgPool(snapshotUrl);

  if (!(options.copy ?? (await skipsDiskFlush(snapshotPool)))) {
    return {
      databaseUrl: snapshotUrl,
      async restore() {
        await resetMultiContextTestSchemas({ snapshot: snapshotPool });
        await prepare(snapshotPool);
        return snapshotPool;
      },
      close: () => closeMultiContextTestPools({ snapshot: snapshotPool }),
    };
  }

  const { databaseName: snapshotName, roleName, password } = parseOwnedDatabaseUrl(snapshotUrl);
  const copyName = `${snapshotName}_copy`;
  const databaseUrl = createOwnedDatabaseUrl(adminDatabaseUrl, roleName, copyName, password);
  const adminPool = createPgPool(adminDatabaseUrl);
  let copyPool: PgTransactionalPool | undefined;

  async function dropCopy(): Promise<void> {
    const previous = copyPool;
    copyPool = undefined;
    if (previous) await closeMultiContextTestPools({ previous });
    await adminPool.query(`DROP DATABASE IF EXISTS "${copyName}"`);
  }

  async function close(): Promise<void> {
    try {
      await dropCopy();
      await adminPool.query(`DROP DATABASE IF EXISTS "${snapshotName}"`);
    } finally {
      await closeMultiContextTestPools({ admin: adminPool });
    }
  }

  try {
    await prepare(snapshotPool);
    await closeMultiContextTestPools({ snapshot: snapshotPool });
  } catch (error) {
    // The caller gets no snapshot to close, and needs to see why preparing it failed.
    await closeMultiContextTestPools({ snapshot: snapshotPool }).catch(() => undefined);
    await close().catch(() => undefined);
    throw error;
  }

  return {
    databaseUrl,
    async restore() {
      await dropCopy();
      await adminPool.query(`CREATE DATABASE "${copyName}" OWNER "${roleName}" TEMPLATE "${snapshotName}"`);
      copyPool = createPgPool(databaseUrl);
      return copyPool;
    },
    close,
  };
}

async function skipsDiskFlush(pool: PgTransactionalPool): Promise<boolean> {
  const { rows } = await pool.query<{ fsync: string }>("SHOW fsync");
  return rows[0]?.fsync === "off";
}

export type TestDatabaseSetSnapshot<TContextName extends string> = Readonly<{
  /** The URLs of the databases that restore() prepares, the same ones every time. */
  databaseUrls: Readonly<Record<TContextName, string>>;
  /** Puts every database back as prepared. Nothing may be connected to them. */
  restore: () => Promise<void>;
  /** Drops the databases. Nothing may be connected to them. */
  close: () => Promise<void>;
}>;

/**
 * createTestDatabaseSnapshot for a preparation that spans several databases at once, such as a whole-host
 * boot. The caller opens and closes every pool itself, prepare included, because a host builds its own.
 * It copies the databases under the same condition, and otherwise resets and prepares them for each test.
 */
export async function createTestDatabaseSetSnapshot<TContextName extends string>(
  adminDatabaseUrl: string,
  contextNames: readonly TContextName[],
  scope: string,
  prepare: (databaseUrls: Readonly<Record<TContextName, string>>) => Promise<unknown>,
  options: Readonly<{ copy?: boolean }> = {},
): Promise<TestDatabaseSetSnapshot<TContextName>> {
  const preparedUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, contextNames, scope);
  const prepared = contextNames.map((contextName) => parseOwnedDatabaseUrl(preparedUrls[contextName]));
  const adminPool = createPgPool(adminDatabaseUrl);
  const copyNameOf = (databaseName: string) => `${databaseName}_copy`;

  async function close(): Promise<void> {
    try {
      // Closing the admin pool discards the drops still queued on it, so every drop finishes before one may fail.
      const drops = await Promise.allSettled(
        prepared.flatMap(({ databaseName }) =>
          [copyNameOf(databaseName), databaseName].map((name) => adminPool.query(`DROP DATABASE IF EXISTS "${name}"`)),
        ),
      );
      const failed = drops.find((drop) => drop.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      await closeMultiContextTestPools({ admin: adminPool });
    }
  }

  try {
    await ensureMultiContextTestDatabases(adminDatabaseUrl, preparedUrls);
    if (!(options.copy ?? (await skipsDiskFlush(adminPool)))) {
      return {
        databaseUrls: preparedUrls,
        async restore() {
          const resetPools = createMultiContextTestPools(preparedUrls);
          try {
            await resetMultiContextTestSchemas(resetPools);
          } finally {
            await closeMultiContextTestPools(resetPools);
          }
          await prepare(preparedUrls);
        },
        close,
      };
    }
    await prepare(preparedUrls);
  } catch (error) {
    // The caller gets no snapshot to close, and needs to see why preparing it failed.
    await close().catch(() => undefined);
    throw error;
  }

  return {
    databaseUrls: Object.fromEntries(
      contextNames.map((contextName, index) => {
        const { databaseName, roleName, password } = prepared[index]!;
        return [contextName, createOwnedDatabaseUrl(adminDatabaseUrl, roleName, copyNameOf(databaseName), password)];
      }),
    ) as Record<TContextName, string>,
    async restore() {
      await Promise.all(
        prepared.map(async ({ databaseName, roleName }) => {
          const copyName = copyNameOf(databaseName);
          await adminPool.query(`DROP DATABASE IF EXISTS "${copyName}"`);
          await adminPool.query(`CREATE DATABASE "${copyName}" OWNER "${roleName}" TEMPLATE "${databaseName}"`);
        }),
      );
    },
    close,
  };
}

export type MultiContextTestSnapshots<TContextName extends string> = Readonly<{
  /** The URLs of the databases that restore() hands out. */
  databaseUrls: Readonly<Record<TContextName, string>>;
  /** Returns pools on the databases as prepared, whatever the previous test did to them. */
  restore: () => Promise<Readonly<Record<TContextName, PgTransactionalPool>>>;
  close: () => Promise<void>;
}>;

/** createTestDatabaseSnapshot for suites that use one database per context. */
export async function createMultiContextTestSnapshots<TContextName extends string>(
  adminDatabaseUrl: string,
  scope: string,
  prepareByContext: Readonly<Record<TContextName, (pool: PgTransactionalPool) => Promise<unknown>>>,
  options: Readonly<{ copy?: boolean }> = {},
): Promise<MultiContextTestSnapshots<TContextName>> {
  const snapshots: (readonly [TContextName, TestDatabaseSnapshot])[] = [];
  const close = async () => {
    await Promise.all(snapshots.map(([, snapshot]) => snapshot.close()));
  };

  try {
    for (const contextName of Object.keys(prepareByContext) as TContextName[]) {
      const prepare = prepareByContext[contextName];
      snapshots.push([
        contextName,
        await createTestDatabaseSnapshot(adminDatabaseUrl, contextName, scope, prepare, options),
      ]);
    }
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }

  return {
    databaseUrls: Object.fromEntries(
      snapshots.map(([contextName, snapshot]) => [contextName, snapshot.databaseUrl]),
    ) as Record<TContextName, string>,
    async restore() {
      return Object.fromEntries(
        await Promise.all(
          snapshots.map(async ([contextName, snapshot]) => [contextName, await snapshot.restore()] as const),
        ),
      ) as Record<TContextName, PgTransactionalPool>;
    },
    close,
  };
}

async function forEachWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  action: (value: T) => Promise<unknown>,
): Promise<void> {
  let nextIndex = 0;
  let firstFailure: Readonly<{ error: unknown }> | undefined;

  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (nextIndex < values.length) {
        const value = values[nextIndex];
        nextIndex += 1;

        try {
          await action(value!);
        } catch (error) {
          firstFailure ??= { error };
        }
      }
    }),
  );

  if (firstFailure) {
    throw firstFailure.error;
  }
}

export type MountedContextTestDefinition<
  TContextName extends string = string,
  TServices = unknown,
  TPool = PgTransactionalPool,
  TPorts = unknown,
> = Readonly<{
  contextName: TContextName;
  mountRole?: "active" | "source-only";
  module: BcApiModule<TServices, TPool, TPorts>;
  pool: TPool;
  ports: TPorts | ((services: Readonly<Record<string, unknown>>) => TPorts);
}>;

export type MountedContextTestRuntime<
  TDefinitions extends readonly MountedContextTestDefinition[] = readonly MountedContextTestDefinition[],
> = Readonly<{
  mountedContexts: readonly MountedContextRuntimeEntry[];
  services: Readonly<Record<TDefinitions[number]["contextName"], unknown>>;
  projectionGroups: readonly ContextProjectionGroup[];
  subscriptionRunners: readonly ContextSubscriptionRunner[];
}>;

export type MountedContextTestRuntimeOptions = Readonly<{
  /**
   * Stands in for a native projection host the test does not run: maps each runner only that host
   * applies (nativeHost) to one the test can drain, given the pools the runtime built it on.
   * Without it those runners refuse to run, so a drain that reaches them fails.
   */
  nativeHostRunner?: (
    runner: ContextSubscriptionRunner,
    pools: Readonly<{ target: PgTransactionalPool; source: PgTransactionalPool }>,
  ) => ContextSubscriptionRunner;
}>;

export function createMountedContextTestRuntime<const TDefinitions extends readonly MountedContextTestDefinition[]>(
  definitions: TDefinitions,
  options: MountedContextTestRuntimeOptions = {},
): MountedContextTestRuntime<TDefinitions> {
  const resolvedServices: Record<string, unknown> = {};
  const mountedContexts: MountedContextRuntimeEntry[] = [];

  for (const definition of definitions) {
    const ports = typeof definition.ports === "function" ? definition.ports(resolvedServices) : definition.ports;
    const services = definition.module.createServices(createProjectionAwarePool(definition.pool as never), ports);
    const mountRole = definition.mountRole ?? "active";

    resolvedServices[definition.contextName] = services;
    mountedContexts.push({
      contextName: definition.contextName,
      mountRole,
      module: definition.module,
      services,
      pool: definition.pool,
      projectionHandlerSets:
        mountRole === "source-only" ? [] : (definition.module.projectionHandlerSets?.(services) ?? []),
    } satisfies MountedContextRuntimeEntry);
  }

  const nativeHostRunner = options.nativeHostRunner;
  const poolOf = (contextName: string) => {
    const entry = mountedContexts.find((context) => context.contextName === contextName);
    if (!entry) throw new Error(`Context '${contextName}' is not mounted in the test runtime.`);
    return entry.pool as PgTransactionalPool;
  };
  const subscriptionRunners = resolveModuleSubscriptions(mountedContexts).map((runner) =>
    nativeHostRunner && runner.nativeHost === true
      ? nativeHostRunner(runner, { target: poolOf(runner.targetContextName), source: poolOf(runner.sourceContextName) })
      : runner,
  );
  const projectionGroups = resolveModuleProjectionGroups(mountedContexts, subscriptionRunners);

  return {
    mountedContexts,
    services: resolvedServices as Readonly<Record<TDefinitions[number]["contextName"], unknown>>,
    projectionGroups,
    subscriptionRunners,
  };
}

export async function seedMountedContextTestRuntimeIfEmpty(
  runtime: MountedContextTestRuntime,
  lifecycleContextOrder: readonly string[],
  options?: BcSeedOptions,
): Promise<void> {
  const seedContexts = await prepareMountedContextTestSeed(runtime);
  await seedContexts(lifecycleContextOrder, options);
}

// Reuse the prepared lifecycle only within one test, never across a schema reset.
export async function prepareMountedContextTestSeed(runtime: MountedContextTestRuntime) {
  const mountedContextsByName = new Map(runtime.mountedContexts.map((entry) => [entry.contextName, entry]));

  for (const context of runtime.mountedContexts) {
    await bootstrapContextDatabase(context.module, context.pool);
  }

  // As in the release seed, a drain between contexts passes over the groups an earlier one settled.
  const drainMemory = createProjectionDrainMemory(runtime.mountedContexts);

  return async (lifecycleContextOrder: readonly string[], options?: BcSeedOptions): Promise<void> => {
    for (const contextName of lifecycleContextOrder) {
      const context = mountedContextsByName.get(contextName);
      if (!context) {
        throw new Error(`Runtime is missing mounted context '${contextName}' required by the test lifecycle order.`);
      }

      await syncContextProjectionGroups(runtime, context.contextName, {
        requiredOnly: true,
      });
      await seedApiModuleIfEmpty(context.module, context.pool, context.services, options);
      await syncContextProjectionGroups(runtime, context.contextName);
      await drainProjectionGroups(runtime, undefined, undefined, drainMemory);
    }

    // Visits every runner, so nothing above can have been passed over by mistake.
    await drainContextRuntime(runtime);
  };
}
