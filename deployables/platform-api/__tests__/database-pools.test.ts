import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import ts from "@chase-sets/typescript-compiler-api";
import { isTransactionPooledPgPool, managedPostgresPodCaPath } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { module as authModule } from "@chase-sets/auth";
import type { CatalogServices } from "@chase-sets/catalog/server";
import type { InventoryServices } from "@chase-sets/inventory/server";
import { createPostgresPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { createRealtimeOutboxWakeSignal } from "@chase-sets/platform-runtime/realtime";
import { createRuntimeLifecycleRegistry } from "@chase-sets/platform-runtime/runtime-lifecycle";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";
import type { PricingServices } from "@chase-sets/pricing/server";
import { createPlatformApiHost } from "../src/app";
import type { PlatformApiBaseConfig } from "../src/config";
import {
  CONTEXT_WAITER_POOL_MAX,
  PENDING_REGISTRATION_LOCK_POOL_MAX,
  WORK_SIGNAL_LISTENER_POOL_MAX,
  closePlatformApiPools,
  createPendingRegistrationLockPool,
  createPlatformApiPools,
  createPlatformApiRuntimePools,
  runPlatformApiStartup,
} from "../src/database-pools";
import { bindRealtimeLiveStores, selectRealtimeWakeListenerPools } from "../src/realtime-composition";
import { resolveApiHostMounts } from "@chase-sets/platform-runtime/api";
import { startGracefulHttpServer } from "@chase-sets/platform-runtime/process-lifecycle";
import { serve } from "@hono/node-server";

describe("platform api database pools", () => {
  it("binds the shared pool factory to the platform API host registry", async () => {
    const pools = createPlatformApiPools({
      runtimeProfile: "public",
      sharedDatabaseUrl: "postgresql://localhost/shared",
      workSignalDatabaseUrl: "postgresql://localhost/control-direct",
      contextDatabaseUrls: {
        auth: "postgresql://localhost/auth",
        catalog: "postgresql://localhost/catalog",
        payments: "postgresql://localhost/payments",
      },
      contextWaiterDatabaseUrls: {
        catalog: "postgresql://localhost/catalog-direct",
      },
      port: 6182,
    });

    try {
      const runtime = createPlatformApiHost({
        runtimeProfile: "public",
        pools,
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
        },
      });

      expect(pools.auth).not.toBe(pools.catalog);
      expect(pools.payments).not.toBe(pools.catalog);
      expect(pools.workSignal).not.toBe(pools.control);
      expect(pools.contextWaiters.catalog).not.toBe(pools.catalog);
      expect(pools.contextWaiters.auth).toBe(pools.auth);
      const options = (
        pools.auth as unknown as {
          options: {
            idle_in_transaction_session_timeout?: number;
            options?: string;
            onConnect: (client: unknown) => Promise<void>;
          };
        }
      ).options;

      expect(options.idle_in_transaction_session_timeout).toBeUndefined();
      expect(options.options).toBeUndefined();
      const client = createFakeClient();
      await options.onConnect(client);
      expect(client.query).toHaveBeenCalledWith("SELECT set_config('idle_in_transaction_session_timeout', $1, false)", [
        "15000ms",
      ]);
      expect(runtime.mountedContexts.length).toBeGreaterThan(0);
      expect(runtime.mountedContexts.find((entry) => entry.contextName === "auth")?.pool).toBe(pools.auth);
      expect(runtime.mountedContexts.find((entry) => entry.contextName === "catalog")?.pool).toBe(pools.catalog);
      expect(runtime.mountedContexts.find((entry) => entry.contextName === "catalog")?.notificationWaiterPool).toBe(
        pools.contextWaiters.catalog,
      );
      expect(runtime.mountedContexts.find((entry) => entry.contextName === "payments")?.pool).toBe(pools.payments);
      const pricing = runtime.services.pricing as PricingServices;
      expect(pricing.evaluationAuthority?.prepare).toBeTypeOf("function");
    } finally {
      await closePlatformApiPools(pools);
    }
  });

  it("binds landing profile pools to the landing context set", async () => {
    const pools = createPlatformApiPools({
      runtimeProfile: "landing",
      sharedDatabaseUrl: "postgresql://localhost/shared",
      contextDatabaseUrls: {},
      port: 6182,
    });

    try {
      const runtime = createPlatformApiHost({
        runtimeProfile: "landing",
        pools,
        hostPorts: { capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" } },
      });
      const mountedContextNames = runtime.mountedContexts.map((entry) => entry.contextName);

      expect(mountedContextNames).toEqual([
        "auth",
        "catalog",
        "commercial-terms",
        "fulfillment",
        "identity",
        "marketplace",
        "ordering",
        "platform-operations",
        "public-presence",
        "settlement",
      ]);
      expect(mountedContextNames).not.toContain("checkout");
      expect(mountedContextNames).not.toContain("payments");
      expect(runtime.mountedContexts.find((entry) => entry.contextName === "commercial-terms")?.mountRole).toBe(
        "source-only",
      );
      expect(runtime.mountedContexts.find((entry) => entry.contextName === "settlement")?.mountRole).toBe(
        "source-only",
      );
      const mountedApiPaths = resolveApiHostMounts(runtime).map((mount) => mount.mountPath);
      expect(mountedApiPaths).not.toContain("/api/commercial-terms");
      expect(mountedApiPaths).not.toContain("/api/public/commercial-terms");
      expect(mountedApiPaths).not.toContain("/api/settlement");
      expect(mountedApiPaths).not.toContain("/api/settlement/provider");
    } finally {
      await closePlatformApiPools(pools);
    }
  });
});

describe("platform api listener connections", () => {
  type ListenerPool = { options: { max?: number }; Client: unknown; totalCount: number; waitingCount: number };
  const internals = (pool: unknown) => pool as ListenerPool;
  const waiterContexts = Object.keys(CONTEXT_WAITER_POOL_MAX) as (keyof typeof CONTEXT_WAITER_POOL_MAX)[];
  const hosted: PlatformApiBaseConfig = {
    runtimeProfile: "public",
    sharedDatabaseUrl: "postgresql://localhost:25061/shared",
    controlDatabaseUrl: "postgresql://localhost:25061/control",
    workSignalDatabaseUrl: "postgresql://localhost:25060/control",
    contextDatabaseUrls: {},
    contextWaiterDatabaseUrls: Object.fromEntries(
      waiterContexts.map((name) => [name, `postgresql://localhost:25060/${name}`]),
    ),
    pool: { max: 40, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 200 },
    port: 6182,
  };

  it("caps the direct listener pools over any pool override and leaves the query pools alone", async () => {
    const pools = createPlatformApiPools(hosted);
    try {
      expect(internals(pools.workSignal).options.max).toBe(WORK_SIGNAL_LISTENER_POOL_MAX);
      expect(isTransactionPooledPgPool(pools.workSignal)).toBe(false);
      for (const name of waiterContexts) {
        expect(internals(pools.contextWaiters[name]).options.max, name).toBe(CONTEXT_WAITER_POOL_MAX[name]);
      }
      expect(internals(pools.control).options.max).toBe(40);
      expect(isTransactionPooledPgPool(pools.control)).toBe(true);
      expect(internals(pools.catalog).options.max).toBe(40);
    } finally {
      await closePlatformApiPools(pools);
    }
    expect(pools.workSignal).toHaveProperty("ended", true);
    expect(pools.contextWaiters.catalog).toHaveProperty("ended", true);
  });

  it("shares the uncapped query pools when no direct URL is configured", async () => {
    const pools = createPlatformApiPools({
      ...hosted,
      workSignalDatabaseUrl: undefined,
      contextWaiterDatabaseUrls: undefined,
    });
    try {
      expect(pools.workSignal).toBe(pools.control);
      expect(pools.contextWaiters.catalog).toBe(pools.catalog);
      expect(internals(pools.control).options.max).toBe(40);
      expect(internals(pools.catalog).options.max).toBe(40);
    } finally {
      await closePlatformApiPools(pools);
    }
  });

  it("has exactly one connection for every listener the process can hold at once", async () => {
    const pools = createPlatformApiPools(hosted);
    const lifecycle = createRuntimeLifecycleRegistry();
    const listenerPools = { control: pools.workSignal, ...pools.contextWaiters };
    const listened = new Map<string, string[]>();
    for (const [name, pool] of Object.entries(listenerPools)) {
      if (name !== "control" && !(waiterContexts as string[]).includes(name)) continue;
      const channels: string[] = [];
      listened.set(name, channels);
      internals(pool).Client = createListenClient(channels);
    }
    const runtime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      runtimeLifecycle: lifecycle,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
      },
    });
    const catalog = runtime.services.catalog as CatalogServices;
    const inventory = runtime.services.inventory as InventoryServices;
    const controlPlane = createPostgresPlatformControlPlane(pools.control, {
      lifecycle,
      notificationWaiterPool: pools.workSignal,
    });
    const workSignalStore = createPostgresWorkSignalStore(
      { query: async () => ({ rows: [], rowCount: 0 }) },
      { readConsistencyGateway: { waitForReadinessNotifications: true, readinessListenerPool: pools.workSignal } },
    );
    const liveStores = bindRealtimeLiveStores(runtime.mountedContexts);
    const realtimeWakes = selectRealtimeWakeListenerPools(liveStores).listenerPools.map((pool) =>
      createRealtimeOutboxWakeSignal(pool),
    );
    const aborted = new AbortController();
    try {
      const waits = [
        catalog.sourceObservations.waitForBulkReviewJobEvents("job", aborted.signal),
        catalog.sourceObservations.waitForIntegrationJobEvents("job", aborted.signal),
        inventory.importBatches.waitForImportBatchJobEvents("job", aborted.signal),
        controlPlane.waitForProjectionOperationEvents({ operationId: "operation", signal: aborted.signal }),
        workSignalStore.readConsistencyGateway!.waitForReadiness!({
          requests: [
            {
              sourceContextName: "marketplace",
              targetContextName: "checkout",
              projectionName: "checkout-session-pages",
              checkpointKey: "checkout-session-pages:marketplace:v1",
              requiredPosition: "42",
            },
          ],
          timeoutMs: 300,
        }),
        ...realtimeWakes.map((wake) => wake.wait(300, ["probe"])),
      ];

      // Each listener reaches LISTEN while all the others hold their sessions, and none queues.
      await vi.waitFor(() => {
        expect(listened.get("control")).toHaveLength(WORK_SIGNAL_LISTENER_POOL_MAX);
        for (const name of waiterContexts) {
          expect(listened.get(name), name).toHaveLength(CONTEXT_WAITER_POOL_MAX[name]);
        }
      });
      for (const name of listened.keys()) {
        const pool = internals(listenerPools[name as keyof typeof listenerPools]);
        expect([pool.totalCount, pool.waitingCount], name).toEqual([pool.options.max, 0]);
      }
      aborted.abort();
      await Promise.all(waits);
    } finally {
      aborted.abort();
      await Promise.all(realtimeWakes.map((wake) => wake.stop?.()));
      await lifecycle.stopAll();
      // The readiness listener has no stop hook, so end its session the way a lost connection would.
      for (const client of (pools.workSignal as unknown as { _clients: EventEmitter[] })._clients) {
        client.emit("error", new Error("synthetic connection loss"));
      }
      await closePlatformApiPools(pools);
    }
  });

  it("runs work-signal queries on the pooled control pool and gives the direct pool to listeners only", () => {
    const source = ts.createSourceFile(
      "main.ts",
      readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"),
      ts.ScriptTarget.ES2022,
      true,
    );
    const firstArguments = new Map<string, string[]>();
    const workSignalPoolUses: string[] = [];
    const waiterPoolUses: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments[0]) {
        const name = node.expression.text;
        firstArguments.set(name, [...(firstArguments.get(name) ?? []), node.arguments[0].getText(source)]);
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "workSignal") {
        workSignalPoolUses.push(node.parent.getText(source));
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "contextWaiters") {
        waiterPoolUses.push(node.parent.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(firstArguments.get("createPostgresWorkSignalStore")).toEqual(["pools.control"]);
    expect(firstArguments.get("createPostgresPlatformControlPlane")).toEqual(["pools.control"]);
    expect(workSignalPoolUses).toEqual([
      "notificationWaiterPool: pools.workSignal",
      "readinessListenerPool: pools.workSignal",
    ]);
    // Waiter pools reach listeners only through the host and the realtime composition.
    expect(waiterPoolUses).toEqual([]);
  });
});

describe("Pending Registration lock pool", () => {
  type PoolOptions = { max: number; connectionTimeoutMillis: number; connectionString: string };
  const optionsOf = (pool: unknown) => (pool as { options: PoolOptions }).options;
  const end = (pool: unknown) => (pool as { end: () => Promise<void> }).end();
  // Pod URLs verify TLS against the pod's managed Postgres CA mount.
  const podManagedUrl = (url: string, caPath = managedPostgresPodCaPath) => {
    const managed = new URL(url);
    managed.searchParams.set("sslmode", "verify-full");
    managed.searchParams.set("uselibpqcompat", "true");
    managed.searchParams.set("sslrootcert", caPath);
    return managed.toString();
  };
  const runtimeAuthUrl = podManagedUrl("postgresql://auth_runtime:synthetic-secret@db.example.test:25061/auth_pool");
  const directAuthUrl = podManagedUrl("postgresql://auth_runtime:synthetic-secret@db.example.test:25060/auth");

  beforeEach(() => {
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.245.0.1");
    vi.stubEnv("GITHUB_ACTIONS", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const managed = (environment: "staging" | "production", authUrl = runtimeAuthUrl): PlatformApiBaseConfig => ({
    runtimeProfile: "public",
    sharedDatabaseUrl: null,
    contextDatabaseUrls: { auth: authUrl },
    pool: { max: 40, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 7_000 },
    deploymentEnvironment: environment,
    port: 6182,
  });

  it.each([
    ["the Auth URL", { auth: "postgresql://localhost/auth" }, "postgresql://localhost/shared", "/auth"],
    ["the shared URL", {}, "postgresql://localhost/shared", "/shared"],
  ] as const)(
    "caps a local lock pool on %s at two connections over any pool override",
    async (_, urls, shared, path) => {
      const locks = createPendingRegistrationLockPool(
        {
          runtimeProfile: "public",
          sharedDatabaseUrl: shared,
          contextDatabaseUrls: urls,
          pool: { max: 40, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 7_000 },
          port: 6182,
        },
        {},
      );
      try {
        expect(locks.refusal).toBeNull();
        expect(optionsOf(locks.pool)).toMatchObject({
          max: PENDING_REGISTRATION_LOCK_POOL_MAX,
          connectionTimeoutMillis: 7_000,
        });
        expect(PENDING_REGISTRATION_LOCK_POOL_MAX).toBe(2);
        expect(new URL(optionsOf(locks.pool).connectionString).pathname).toBe(path);
      } finally {
        if (locks.pool) await end(locks.pool);
      }
    },
  );

  it.each(["staging", "production"] as const)(
    "uses only the direct Auth URL in %s, with the runtime user and TLS settings",
    async (environment) => {
      vi.stubEnv("DEPLOYMENT_ENVIRONMENT", environment);
      const locks = createPendingRegistrationLockPool(managed(environment), {
        BOOTSTRAP_DATABASE_URL_AUTH: directAuthUrl,
      });
      try {
        expect(locks.refusal).toBeNull();
        expect(optionsOf(locks.pool)).toMatchObject({ max: 2, connectionString: directAuthUrl });
      } finally {
        if (locks.pool) await end(locks.pool);
      }
    },
  );

  it.each([
    ["missing", managed("staging"), undefined, "BOOTSTRAP_DATABASE_URL_AUTH is not set"],
    ["malformed", managed("staging"), "not a database url", "the lock URL is not a postgres:// URL"],
    ["not postgres", managed("staging"), "https://db.example.test:25060/auth", "the lock URL is not a postgres:// URL"],
    ["a transaction pool", managed("staging"), runtimeAuthUrl, "the lock URL names a transaction pool"],
    [
      "on another port",
      managed("production"),
      directAuthUrl.replace(":25060", ":5432"),
      "BOOTSTRAP_DATABASE_URL_AUTH is not a direct port 25060 URL",
    ],
    [
      "another user",
      managed("staging"),
      directAuthUrl.replace("auth_runtime", "doadmin"),
      "BOOTSTRAP_DATABASE_URL_AUTH does not use the Auth runtime user",
    ],
    [
      "a malformed user name escape",
      managed("production"),
      directAuthUrl.replace("auth_runtime", "auth%zzruntime"),
      "BOOTSTRAP_DATABASE_URL_AUTH does not use the Auth runtime user",
    ],
    [
      "a different TLS CA path",
      managed("staging"),
      podManagedUrl(directAuthUrl, "/tmp/other-ca.crt"),
      "BOOTSTRAP_DATABASE_URL_AUTH does not use the Auth runtime TLS settings",
    ],
    [
      "without libpq compatibility",
      managed("production"),
      directAuthUrl.replace("uselibpqcompat=true", "uselibpqcompat=false"),
      "BOOTSTRAP_DATABASE_URL_AUTH does not use the Auth runtime TLS settings",
    ],
    [
      "no local URL",
      { runtimeProfile: "public", sharedDatabaseUrl: null, contextDatabaseUrls: {}, port: 6182 },
      undefined,
      "no Auth or shared database URL",
    ],
  ] as const)("refuses a lock URL that is %s without naming a credential", (_, config, lockUrl, reason) => {
    const locks = createPendingRegistrationLockPool(config as PlatformApiBaseConfig, {
      BOOTSTRAP_DATABASE_URL_AUTH: lockUrl,
    });

    expect(locks).toEqual({ pool: null, refusal: `Pending Registration lock pool is absent: ${reason}.` });
    expect(locks.refusal).not.toMatch(/synthetic-secret|auth_runtime|doadmin|db\.example/);
  });

  // Production exports direct query URLs today (`--query-connection-mode direct`), so its
  // runtime Auth URL and BOOTSTRAP_DATABASE_URL_AUTH are the same direct URL; staging is pooled.
  it.each(["direct", "pooled"] as const)(
    "serves a separate lock pool from the Auth URLs the %s query mode exports",
    async (queryConnectionMode) => {
      vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production");
      const { buildManagedPostgresDatabaseEnv } = await import(
        new URL("../../../scripts/platform-kubernetes-secret.mjs", import.meta.url).href
      );
      const exported = buildManagedPostgresDatabaseEnv({
        terraformState: authTerraformState(),
        environment: "production",
        queryConnectionMode,
        secretKeys: ["BOOTSTRAP_DATABASE_URL_AUTH", "DATABASE_URL_AUTH"],
      }) as Record<"BOOTSTRAP_DATABASE_URL_AUTH" | "DATABASE_URL_AUTH", string>;
      expect(new URL(exported.DATABASE_URL_AUTH).port).toBe(queryConnectionMode === "direct" ? "25060" : "25061");
      expect(exported.DATABASE_URL_AUTH === exported.BOOTSTRAP_DATABASE_URL_AUTH).toBe(
        queryConnectionMode === "direct",
      );

      const runtimePools = createPlatformApiRuntimePools(
        { ...managed("production", exported.DATABASE_URL_AUTH), sharedDatabaseUrl: "postgresql://localhost/shared" },
        { BOOTSTRAP_DATABASE_URL_AUTH: exported.BOOTSTRAP_DATABASE_URL_AUTH },
      );
      try {
        expect(runtimePools.pendingRegistrationLockRefusal).toBeNull();
        expect(runtimePools.pendingRegistrationLocks).not.toBeNull();
        expect(runtimePools.pendingRegistrationLocks).not.toBe(runtimePools.auth);
        expect(optionsOf(runtimePools.pendingRegistrationLocks)).toMatchObject({
          max: PENDING_REGISTRATION_LOCK_POOL_MAX,
          connectionString: exported.BOOTSTRAP_DATABASE_URL_AUTH,
        });
        expect(optionsOf(runtimePools.auth).connectionString).toBe(exported.DATABASE_URL_AUTH);
      } finally {
        await closePlatformApiPools(runtimePools);
      }
    },
  );

  function authTerraformState() {
    const indexed = (type: string, name: string, attributes: Record<string, unknown>) => ({
      type,
      name,
      instances: [{ index_key: "auth", attributes }],
    });
    return {
      resources: [
        {
          type: "digitalocean_database_cluster",
          name: "postgres",
          instances: [{ attributes: { host: "db.example.test", port: 25060 } }],
        },
        indexed("digitalocean_database_db", "contexts", { name: "auth" }),
        indexed("digitalocean_database_user", "contexts", { name: "auth_runtime", password: "synthetic-secret" }),
        indexed("digitalocean_database_connection_pool", "contexts", {
          name: "auth_pool",
          mode: "transaction",
          host: "db.example.test",
          port: 25061,
          user: "auth_runtime",
          password: "",
        }),
      ],
    };
  }

  it("serves the ordinary pools with no lock pool when the lock URL's user name has a malformed escape", async () => {
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "staging");
    const runtimePools = createPlatformApiRuntimePools(
      { ...managed("staging"), sharedDatabaseUrl: "postgresql://localhost/shared" },
      { BOOTSTRAP_DATABASE_URL_AUTH: directAuthUrl.replace("auth_runtime", "auth%zzruntime") },
    );
    try {
      expect(runtimePools.pendingRegistrationLocks).toBeNull();
      expect(runtimePools.pendingRegistrationLockRefusal).toBe(
        "Pending Registration lock pool is absent: BOOTSTRAP_DATABASE_URL_AUTH does not use the Auth runtime user.",
      );
      expect(runtimePools.auth).toBeDefined();
      expect(new URL(optionsOf(runtimePools.auth).connectionString).port).toBe("25061");
    } finally {
      await closePlatformApiPools(runtimePools);
    }
  });

  it("hands the serving process's lock pool to Auth only, and closes it with the context pools", async () => {
    const runtimePools = createPlatformApiRuntimePools(
      {
        runtimeProfile: "public",
        sharedDatabaseUrl: "postgresql://localhost/shared",
        contextDatabaseUrls: { auth: "postgresql://localhost/auth" },
        port: 6182,
      },
      {},
    );
    const { pendingRegistrationLocks, pendingRegistrationLockRefusal, ...pools } = runtimePools;
    try {
      expect(pendingRegistrationLockRefusal).toBeNull();
      expect(pendingRegistrationLocks).not.toBe(pools.auth);
      expect(Object.values(pools)).not.toContain(pendingRegistrationLocks);
      const runtime = createPlatformApiHost({
        runtimeProfile: "public",
        pools,
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
          pendingRegistrationLocks: pendingRegistrationLocks!,
        },
      });
      const auth = runtime.services.auth as ReturnType<typeof authModule.createServices>;
      expect(auth.pendingRegistrationLocks).toBe(pendingRegistrationLocks);
      expect(runtime.mountedContexts.find((entry) => entry.contextName === "auth")?.pool).toBe(pools.auth);
    } finally {
      await closePlatformApiPools(runtimePools);
    }
    expect((pendingRegistrationLocks as unknown as { ended: boolean }).ended).toBe(true);
    expect((pools.auth as unknown as { ended: boolean }).ended).toBe(true);

    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toContain("const runtimePools = createPlatformApiRuntimePools(config);");
    expect(main).toContain(
      "const { pendingRegistrationLocks, pendingRegistrationLockRefusal, ...pools } = runtimePools;",
    );
    expect(main).toContain("...(pendingRegistrationLocks ? { pendingRegistrationLocks } : {}),");
    expect(main).toContain("closePlatformApiPools(runtimePools)");
    // The first pool use and the listen call both sit inside the awaited startup boundary.
    const boundary = main.indexOf("\nawait runPlatformApiStartup(runtimePools, logger, async () => {\n");
    expect(boundary).toBeGreaterThan(main.indexOf("const runtimePools = createPlatformApiRuntimePools(config);"));
    expect(main.indexOf("\n  await bootstrapPlatformControlPlane(pools.control);\n")).toBeGreaterThan(boundary);
    const listen = main.indexOf("\n  const server = startGracefulHttpServer({\n");
    expect(listen).toBeGreaterThan(boundary);
    // Startup ends only once the server listens, so a bind error is a failed startup.
    expect(main.slice(listen)).toMatch(/\n  }\);\n  await server\.listening;\n}\);\n/);
    expect(main).not.toMatch(/^await (?!runPlatformApiStartup\()|^startGracefulHttpServer\(|uncaughtExceptionMonitor/m);
  });

  function fakePools() {
    const pool = () => ({ query: vi.fn(), connect: vi.fn(), end: vi.fn(async () => undefined) });
    const auth = pool();
    const locks = pool();
    return {
      auth,
      locks,
      pools: { auth, identity: auth, pendingRegistrationLocks: locks, pendingRegistrationLockRefusal: null },
    };
  }

  it("ends every distinct pool exactly once however many paths close them", async () => {
    const { auth, locks, pools } = fakePools();

    const first = closePlatformApiPools(pools);
    const second = closePlatformApiPools(pools);
    await Promise.all([first, second]);

    expect(second).toBe(first);
    expect(auth.end).toHaveBeenCalledTimes(1);
    expect(locks.end).toHaveBeenCalledTimes(1);
  });

  function deferredPool(name: string, order: string[]) {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const end = vi.fn(async () => {
      await settled;
      order.push(`${name} ended`);
    });
    return { pool: { query: vi.fn(), connect: vi.fn(), end }, settle };
  }

  it("propagates a failed startup only after each distinct pool's end settles", async () => {
    const order: string[] = [];
    const auth = deferredPool("auth", order);
    const locks = deferredPool("locks", order);
    const pools = {
      auth: auth.pool,
      identity: auth.pool,
      pendingRegistrationLocks: locks.pool,
      pendingRegistrationLockRefusal: null,
    };
    const failure = new Error("synthetic startup failure");

    const startup = runPlatformApiStartup(pools, {}, async () => {
      throw failure;
    }).catch((error: unknown) => {
      order.push("startup rejected");
      throw error;
    });

    await vi.waitFor(() => expect(locks.pool.end).toHaveBeenCalledTimes(1));
    expect(auth.pool.end).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([]);
    auth.settle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(["auth ended"]);
    locks.settle();
    await expect(startup).rejects.toBe(failure);
    expect(order).toEqual(["auth ended", "locks ended", "startup rejected"]);
    expect(auth.pool.end).toHaveBeenCalledTimes(1);
    expect(locks.pool.end).toHaveBeenCalledTimes(1);
  });

  it("propagates a bind error only after each distinct pool's end settles", async () => {
    const order: string[] = [];
    const auth = deferredPool("auth", order);
    const locks = deferredPool("locks", order);
    const pools = { auth: auth.pool, identity: auth.pool, pendingRegistrationLocks: locks.pool };
    const start = (port: number) =>
      startGracefulHttpServer({ name: "test-api", port, serve, fetch: () => new Response("ok"), signals: [] });
    let holderPort = 0;
    const holder = serve({ fetch: () => new Response("ok"), port: 0 }, (info) => (holderPort = info.port));
    try {
      await vi.waitFor(() => expect(holderPort).toBeGreaterThan(0));

      const startup = runPlatformApiStartup(pools, {}, async () => {
        await start(holderPort).listening;
      }).catch((error: unknown) => {
        order.push("startup rejected");
        throw error;
      });
      const rejected = expect(startup).rejects.toMatchObject({ code: "EADDRINUSE", port: holderPort });

      await vi.waitFor(() => expect(locks.pool.end).toHaveBeenCalledTimes(1));
      auth.settle();
      await new Promise((resolve) => setImmediate(resolve));
      expect(order).toEqual(["auth ended"]);
      locks.settle();
      await rejected;
      expect(order).toEqual(["auth ended", "locks ended", "startup rejected"]);
      // A signal that arrives while the process exits closes nothing twice.
      await closePlatformApiPools(pools);
      expect(auth.pool.end).toHaveBeenCalledTimes(1);
      expect(locks.pool.end).toHaveBeenCalledTimes(1);
    } finally {
      holder.close();
    }
  });

  it("logs the startup error before it waits for the pools to close", async () => {
    const order: string[] = [];
    const locks = deferredPool("locks", order);
    const failure = new Error("synthetic startup failure");
    const error = vi.fn();

    const startup = runPlatformApiStartup({ pendingRegistrationLocks: locks.pool }, { error }, async () => {
      throw failure;
    });
    const rejected = expect(startup).rejects.toBe(failure);

    await vi.waitFor(() => expect(locks.pool.end).toHaveBeenCalledTimes(1));
    expect(order).toEqual([]);
    expect(error).toHaveBeenCalledExactlyOnceWith("Platform API startup failed.", {
      type: "platform-api.startup_failed",
      error: failure,
    });
    locks.settle();
    await rejected;
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("logs a pool that fails to close, and still propagates the startup error", async () => {
    const { auth, locks, pools } = fakePools();
    const closeFailure = new Error("synthetic close failure");
    auth.end.mockRejectedValue(closeFailure);
    const failure = new Error("synthetic startup failure");
    const error = vi.fn();

    await expect(
      runPlatformApiStartup(pools, { error }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(locks.end).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      "Runtime lifecycle operation failed.",
      expect.objectContaining({ operationName: "platform-api.close-pools", error: closeFailure }),
    );
  });

  it("leaves the pools open for graceful shutdown when startup succeeds", async () => {
    const { auth, locks, pools } = fakePools();

    await expect(runPlatformApiStartup(pools, {}, async () => "listening")).resolves.toBe("listening");

    expect(auth.end).not.toHaveBeenCalled();
    expect(locks.end).not.toHaveBeenCalled();
  });
});

function createListenClient(channels: string[]) {
  return class ListenClient extends EventEmitter {
    connect(callback: (error?: Error) => void) {
      callback();
    }
    async query(sql: string) {
      const channel = /^LISTEN (\w+)$/.exec(sql)?.[1];
      if (channel) channels.push(channel);
      else if (!/^UNLISTEN |set_config\(/.test(sql)) throw new Error(`A listener pool ran a query: ${sql}`);
      return { rows: [], rowCount: 0 };
    }
    end() {
      this.emit("end");
    }
  };
}

function createFakeClient(): EventEmitter & { query: ReturnType<typeof vi.fn> } {
  const client = new EventEmitter() as EventEmitter & { query: ReturnType<typeof vi.fn> };
  client.query = vi.fn(async () => undefined);
  return client;
}
