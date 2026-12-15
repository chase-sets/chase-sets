import { markTransactionPooledPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ApiHostRuntime } from "@chase-sets/platform-runtime/api";
import * as realtime from "@chase-sets/platform-runtime/realtime";
import { expect, it, vi } from "vitest";
import { buildPlatformApiApp } from "../src/app";
import { apiContextRegistry } from "../src/context-registry";
import { bindRealtimeLiveStores, selectRealtimeWakeListenerPools } from "../src/realtime-composition";

function poolWithHead(head: string): PgTransactionalPool {
  return {
    query: vi.fn(async (sql: string) => {
      expect(sql).toContain("MAX(outbox_id)");
      return { rows: [{ head }] };
    }) as PgTransactionalPool["query"],
    connect: vi.fn(async () => {
      throw new Error("Unexpected pool connection");
    }),
  };
}

function mountedContext(
  contextName: string,
  pool: PgTransactionalPool,
  options: Pick<ApiHostRuntime["mountedContexts"][number], "mountRole" | "notificationWaiterPool"> = {},
): ApiHostRuntime["mountedContexts"][number] {
  return {
    contextName,
    module: {
      contextName,
      routePrefix: `/${contextName}`,
      streamPrefix: `${contextName}-`,
      schemaSql: "",
      apiMounts: [],
      createServices: () => ({}),
      buildApis: () => [],
    },
    services: {},
    pool,
    projectionHandlerSets: [],
    ...options,
  };
}

function runtimeWith(mountedContexts: ApiHostRuntime["mountedContexts"]): ApiHostRuntime {
  return {
    accountCapabilityRegistry: [],
    mountedContexts,
    mountedModules: [],
    services: { auth: {}, identity: {} },
    projectionGroups: [],
    subscriptionRunners: [],
  };
}

it("declares the realtime stores on exactly their owning context modules", () => {
  const owners = apiContextRegistry.flatMap(({ contextName, module }) =>
    "realtime" in module ? [{ contextName, realtime: module.realtime }] : [],
  );

  expect(owners).toEqual(
    ["catalog", "discovery", "marketplace", "platform-operations", "pricing"].map((contextName) => ({
      contextName,
      realtime: expect.objectContaining({ store: expect.objectContaining({ contextName }) }),
    })),
  );
});

it("uses mounted store order and query pools, including Pricing and a source-only owner", async () => {
  const unsupported = poolWithHead("99");
  const waiter = poolWithHead("98");
  const app = buildPlatformApiApp(
    runtimeWith([
      mountedContext("pricing", poolWithHead("1")),
      mountedContext("inventory", unsupported),
      mountedContext("marketplace", poolWithHead("2"), { mountRole: "source-only" }),
      mountedContext("catalog", poolWithHead("3"), { notificationWaiterPool: waiter }),
    ]),
    { runtimeProfile: "proof" },
  );

  const response = await app.request("/internal/realtime/status");
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    stores: [
      { contextName: "pricing", head: "1", topicPrefixes: ["item:"] },
      { contextName: "marketplace", head: "2" },
      { contextName: "catalog", head: "3", topicPrefixes: ["catalog:admin:"] },
    ],
  });
  expect(unsupported.query).not.toHaveBeenCalled();
  expect(waiter.query).not.toHaveBeenCalled();
});

it("passes the fixed topic precedence to the real app transport even without mounted stores", () => {
  const createRoutes = vi.spyOn(realtime, "createRealtimeRoutes");
  try {
    buildPlatformApiApp(runtimeWith([]));
    const options = createRoutes.mock.lastCall?.[0];
    expect(options?.stores).toEqual([]);
    expect(options?.topicPolicyManifest?.policies.map(({ name }) => name)).toEqual([
      "catalog-admin-surface",
      "discovery-public-market",
      "discovery-public-entity",
      "marketplace-account-surface",
      "platform-operations-attention",
    ]);
  } finally {
    createRoutes.mockRestore();
  }
});

it("binds only mounted wake and maintenance owners in mount order with their original pool choices", () => {
  const pricing = poolWithHead("1");
  const discovery = poolWithHead("2");
  const operations = poolWithHead("3");
  const catalog = poolWithHead("4");
  const catalogWaiter = poolWithHead("5");
  const marketplace = poolWithHead("6");
  const inventory = poolWithHead("7");

  expect(
    bindRealtimeLiveStores([
      mountedContext("pricing", pricing),
      mountedContext("discovery", discovery),
      mountedContext("platform-operations", operations),
      mountedContext("catalog", catalog, { notificationWaiterPool: catalogWaiter }),
      mountedContext("inventory", inventory),
      mountedContext("marketplace", marketplace, { mountRole: "source-only" }),
    ]),
  ).toEqual([
    { contextName: "discovery", db: discovery, notificationWaiterPool: discovery },
    { contextName: "platform-operations", db: operations, notificationWaiterPool: operations },
    { contextName: "catalog", db: catalog, notificationWaiterPool: catalogWaiter },
    { contextName: "marketplace", db: marketplace, notificationWaiterPool: marketplace },
  ]);
  expect(bindRealtimeLiveStores([mountedContext("catalog", catalog)])).toEqual([
    { contextName: "catalog", db: catalog, notificationWaiterPool: catalog },
  ]);
});

it("omits wake listeners on transaction-pooled pools and keeps direct waiter pools (#12534)", async () => {
  // Platform Operations has no _WAITER URL, so its waiter falls back to the pooled query pool.
  const operations = markTransactionPooledPgPool(poolWithHead("1"));
  const discovery = markTransactionPooledPgPool(poolWithHead("2"));
  const discoveryWaiter = poolWithHead("3");
  const catalog = markTransactionPooledPgPool(poolWithHead("4"));
  const catalogWaiter = poolWithHead("5");
  const stores = bindRealtimeLiveStores([
    mountedContext("discovery", discovery, { notificationWaiterPool: discoveryWaiter }),
    mountedContext("platform-operations", operations),
    mountedContext("catalog", catalog, { notificationWaiterPool: catalogWaiter }),
  ]);

  expect(selectRealtimeWakeListenerPools(stores)).toEqual({
    listenerPools: [discoveryWaiter, catalogWaiter],
    pollingContextNames: ["platform-operations"],
  });

  // The composite waiter itself refuses too: a wake signal built on the pooled pool never connects.
  const wakeSignal = realtime.createRealtimeOutboxWakeSignal(operations);
  await expect(wakeSignal.wait(100, ["platform-operations:attention"])).resolves.toBe("timeout");
  await wakeSignal.stop?.();
  expect(operations.connect).not.toHaveBeenCalled();
});
