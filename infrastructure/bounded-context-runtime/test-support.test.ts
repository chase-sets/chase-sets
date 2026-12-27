import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { describe, expect, it, vi } from "vitest";
import { createPgPool, createPostgresAggregateSnapshotStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createAccountUserTestActor,
  createAdminTestActor,
  createAnonymousTestActor,
  createInternalSystemTestActor,
  createInternalSystemTestRequestContext,
  createMultiContextTestDatabaseUrls,
  createTestApp,
  createTestEventStoreContext,
  ensureMultiContextTestDatabases,
  resetMockState,
  resetMultiContextTestSchemas,
} from "./test-support";
import { ensureOwnedPostgresDatabases } from "./provisioning";

vi.mock("@chase-sets/event-core-postgres", async (original) => ({
  ...(await original<typeof import("@chase-sets/event-core-postgres")>()),
  createPgPool: vi.fn(),
}));

it("provisions vector and pg_trgm only in the Discovery test database", async () => {
  const calls: { url: string; sql: string }[] = [];
  vi.mocked(createPgPool).mockImplementation((url) => ({
    query: async <Row>(sql: string) => {
      calls.push({ url, sql });
      return { rows: [] as Row[] };
    },
    connect: async () => {
      throw new Error("unexpected transaction");
    },
    end: async () => undefined,
  }));
  await ensureMultiContextTestDatabases("postgresql://admin:fixture@localhost/postgres", {
    discovery: "postgresql://discovery:fixture@localhost/test_discovery",
    catalog: "postgresql://catalog:fixture@localhost/test_catalog",
  });
  expect(calls.filter((call) => call.sql.startsWith("CREATE EXTENSION"))).toEqual([
    { url: "postgresql://admin:fixture@localhost/test_discovery", sql: 'CREATE EXTENSION IF NOT EXISTS "vector"' },
    { url: "postgresql://admin:fixture@localhost/test_discovery", sql: 'CREATE EXTENSION IF NOT EXISTS "pg_trgm"' },
  ]);
});

function createFakeResetPool(connectionString: string) {
  const resetQueries: string[] = [];

  return {
    resetQueries,
    options: { connectionString },
    query: async (sql: string) => {
      resetQueries.push(sql);
      return { rows: [] };
    },
  };
}

type QueryCall = Readonly<{
  sql: string;
  params: readonly unknown[];
}>;

function createAdminPool(options?: { existingRoles?: readonly string[]; existingDatabases?: readonly string[] }) {
  const existingRoles = new Set(options?.existingRoles ?? []);
  const existingDatabases = new Set(options?.existingDatabases ?? []);
  const calls: QueryCall[] = [];

  return {
    calls,
    pool: {
      query: async (sql: string, params: readonly unknown[] = []) => {
        calls.push({ sql, params });

        if (sql.includes("FROM pg_roles")) {
          return {
            rows: [{ exists: existingRoles.has(String(params[0])) }],
          };
        }

        if (sql.includes("FROM pg_database")) {
          return {
            rows: [{ exists: existingDatabases.has(String(params[0])) }],
          };
        }

        return { rows: [] };
      },
    },
  };
}

describe("test-support API route helpers", () => {
  it("creates scenario actors with useful defaults and local overrides", () => {
    expect(createAnonymousTestActor()).toBeNull();

    expect(createAccountUserTestActor({ permissions: ["orders.view"], accountId: "acc_buyer" })).toMatchObject({
      sessionId: "ses_test",
      tenantId: "tnt_identity",
      accountId: "acc_buyer",
      roleKey: "owner",
      permissions: ["orders.view"],
    });

    expect(createAdminTestActor()).toMatchObject({
      userId: "usr_admin",
      accountId: "acc_admin",
      roleKey: "platform-admin",
      permissions: expect.arrayContaining(["security.manage"]),
    });

    expect(createInternalSystemTestActor()).toMatchObject({
      userId: "usr_system",
      accountId: "acc_system",
      roleKey: "system",
      permissions: ["system"],
    });
  });

  it("sets the supplied actor and derives the default audit context", async () => {
    type ApiEnv = {
      Variables: {
        actor: ReturnType<typeof createAccountUserTestActor> | null;
        context: EventStoreContext | null;
      };
    };
    const actor = createAccountUserTestActor({
      userId: "usr_buyer",
      accountId: "acc_buyer",
      permissions: ["orders.view"],
    });
    const app = createTestApp<ApiEnv>({
      actor,
      routes: (routeApp) => {
        routeApp.get("/who", (c) =>
          c.json({
            actor: c.var.actor,
            context: c.var.context,
          }),
        );
      },
    });

    const response = await app.request("/who");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      actor: {
        userId: "usr_buyer",
        accountId: "acc_buyer",
      },
      context: {
        tenantId: "tnt_identity",
        audit: {
          performedByUserId: "usr_buyer",
          forAccountId: "acc_buyer",
        },
      },
    });
  });

  it("honors explicit context for anonymous routes that still need system audit metadata", async () => {
    type ApiEnv = {
      Variables: {
        actor: ReturnType<typeof createAnonymousTestActor>;
        context: EventStoreContext;
      };
    };
    const system = createInternalSystemTestRequestContext({
      context: {
        tenantId: "ten_test",
        trace: { traceId: "trc_test" as never },
      },
    });
    const app = createTestApp<ApiEnv>({
      actor: createAnonymousTestActor(),
      context: system.context ?? createTestEventStoreContext(createInternalSystemTestActor()),
      routes: (routeApp) => {
        routeApp.get("/bootstrap", (c) =>
          c.json({
            actor: c.var.actor,
            context: c.var.context,
          }),
        );
      },
    });

    const response = await app.request("/bootstrap");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      actor: null,
      context: {
        tenantId: "ten_test",
        audit: {
          performedByUserId: "usr_system",
          forAccountId: "acc_system",
        },
        trace: {
          traceId: "trc_test",
        },
      },
    });
  });

  it("clears all mock calls and resets explicitly listed mock implementations", () => {
    const cleared = vi.fn();
    const reset = vi.fn(() => "before-reset");
    cleared("called");
    reset.mockReturnValue("configured");

    resetMockState(reset);

    expect(cleared).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(reset()).toBe("before-reset");
  });
});

describe("test-support database ownership", () => {
  it("creates per-context owned database URLs from an admin connection", () => {
    const urls = createMultiContextTestDatabaseUrls(
      "postgresql://postgres:postgres@localhost:5432/postgres",
      ["catalog", "identity"] as const,
      "acceptance_suite",
    );

    const catalogUrl = new URL(urls.catalog);
    expect(catalogUrl.pathname).toMatch(/^\/acceptance_suite_catalog_/);
    expect(catalogUrl.username).toBe(catalogUrl.pathname.slice(1));
    expect(catalogUrl.password).toBe(catalogUrl.pathname.slice(1));

    const identityUrl = new URL(urls.identity);
    expect(identityUrl.pathname).toMatch(/^\/acceptance_suite_identity_/);
    expect(identityUrl.username).toBe(identityUrl.pathname.slice(1));
    expect(identityUrl.password).toBe(identityUrl.pathname.slice(1));
  });

  it("creates missing roles and databases with matching ownership", async () => {
    const { calls, pool } = createAdminPool();

    await ensureOwnedPostgresDatabases(pool as never, {
      auth: "postgresql://auth:auth@localhost:5432/auth",
      identity: "postgresql://identity:identity@localhost:5432/identity",
    });

    expect(calls.map((call) => call.sql)).toContain(`CREATE ROLE "auth" WITH LOGIN PASSWORD 'auth'`);
    expect(calls.map((call) => call.sql)).toContain(`CREATE DATABASE "auth" OWNER "auth"`);
    expect(calls.map((call) => call.sql)).toContain(`GRANT ALL PRIVILEGES ON DATABASE "identity" TO "identity"`);
  });

  it("is idempotent for existing roles and databases", async () => {
    const { calls, pool } = createAdminPool({
      existingRoles: ["auth"],
      existingDatabases: ["auth"],
    });

    await ensureOwnedPostgresDatabases(pool as never, {
      auth: "postgresql://auth:auth@localhost:5432/auth",
    });

    expect(calls.map((call) => call.sql)).not.toContain(`CREATE ROLE "auth" WITH LOGIN PASSWORD 'auth'`);
    expect(calls.map((call) => call.sql)).not.toContain(`CREATE DATABASE "auth" OWNER "auth"`);
    expect(calls.map((call) => call.sql)).toContain(`ALTER ROLE "auth" WITH LOGIN PASSWORD 'auth'`);
    expect(calls.map((call) => call.sql)).toContain(`ALTER DATABASE "auth" OWNER TO "auth"`);
  });
});

describe("resetMultiContextTestSchemas", () => {
  it("issues one reset statement per resolved database, not one per distinct pool object", async () => {
    const sharedDatabaseUrl = "postgresql://acc_suite:acc_suite@localhost:5432/acc_suite_catalog";
    const otherDatabaseUrl = "postgresql://acc_suite:acc_suite@localhost:5432/acc_suite_identity";

    const catalogPoolA = createFakeResetPool(sharedDatabaseUrl);
    const catalogPoolB = createFakeResetPool(sharedDatabaseUrl);
    const identityPool = createFakeResetPool(otherDatabaseUrl);

    await resetMultiContextTestSchemas({
      catalogA: catalogPoolA,
      catalogB: catalogPoolB,
      identity: identityPool,
    });

    expect(catalogPoolA.resetQueries.length + catalogPoolB.resetQueries.length).toBe(1);
    expect(identityPool.resetQueries).toHaveLength(1);
  });
});

describe("snapshot saves that a test left running", () => {
  it.each([
    ["resetMultiContextTestSchemas", resetMultiContextTestSchemas],
    ["closeMultiContextTestPools", closeMultiContextTestPools],
  ])("lets every save finish, also a refused one, before %s touches the database", async (_name, cleanUp) => {
    const steps: string[] = [];
    const finishSaves: (() => void)[] = [];
    const db: PgQueryable = {
      query: async () => {
        const first = finishSaves.length === 0;
        await new Promise<void>((resolve) => finishSaves.push(resolve));
        steps.push("save finished");
        if (first) throw new Error("refused");
        return { rows: [] };
      },
    };
    const store = createPostgresAggregateSnapshotStore<number>({ db });
    const save = (streamId: string) => store.save({ streamId, streamVersion: 1, schemaVersion: 1, state: 1 });
    const touch = async () => {
      steps.push("database touched");
      return { rows: [] };
    };

    const refused = expect(save("counter-1")).rejects.toThrow("refused");
    const cleanedUp = cleanUp({ context: { query: touch, end: touch } });
    const startedMeanwhile = save("counter-2");
    finishSaves[0]!();
    await refused;
    finishSaves[1]!();
    await startedMeanwhile;
    await cleanedUp;

    expect(steps).toEqual(["save finished", "save finished", "database touched"]);
  });
});
