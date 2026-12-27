import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { closeContextPools, createContextPools } from "./context-pools";

const testContextRegistry = {
  contextNames: ["auth", "catalog", "payments"] as const,
  getContextDatabaseEnvName: (contextName: "auth" | "catalog" | "payments") =>
    `DATABASE_URL_${contextName.toUpperCase()}`,
};

describe("context pools", () => {
  it("reuses one pool when every context falls back to DATABASE_URL", async () => {
    const pools = createContextPools(testContextRegistry, {
      sharedDatabaseUrl: "postgresql://localhost/chase_sets",
      controlDatabaseUrl: "postgresql://localhost/chase_sets",
      contextDatabaseUrls: {},
    });

    try {
      expect(pools.auth).toBe(pools.catalog);
      expect(pools.catalog).toBe(pools.payments);
      expect(pools.control).toBe(pools.auth);
      expect(pools.workSignal).toBe(pools.control);
      expect(pools.contextWaiters.auth).toBe(pools.auth);
      expect(pools.contextWaiters.catalog).toBe(pools.catalog);
    } finally {
      await closeContextPools(pools);
    }
  });

  it("supports mixed per-context pools and a shared control pool", async () => {
    const pools = createContextPools(testContextRegistry, {
      sharedDatabaseUrl: "postgresql://localhost/shared",
      controlDatabaseUrl: "postgresql://localhost/control",
      contextDatabaseUrls: {
        auth: "postgresql://localhost/auth",
        payments: "postgresql://localhost/payments",
      },
    });

    try {
      expect(pools.auth).not.toBe(pools.catalog);
      expect(pools.payments).not.toBe(pools.catalog);
      expect(pools.control).not.toBe(pools.catalog);
      expect(pools.workSignal).toBe(pools.control);
      expect(pools.contextWaiters.auth).toBe(pools.auth);
      expect(pools.contextWaiters.catalog).toBe(pools.catalog);
      expect(pools.auth).not.toBe(pools.payments);
    } finally {
      await closeContextPools(pools);
    }
  });

  it("merges runtime pool overrides over registry defaults", async () => {
    const pools = createContextPools(
      {
        ...testContextRegistry,
        defaultPool: {
          max: 10,
          idleTimeoutMillis: 30_000,
          idleInTransactionSessionTimeoutMillis: 15_000,
          connectionTimeoutMillis: 5_000,
        },
      },
      {
        sharedDatabaseUrl: "postgresql://localhost/shared",
        controlDatabaseUrl: "postgresql://localhost/control",
        contextDatabaseUrls: {},
        pool: {
          max: 3,
          idleInTransactionSessionTimeoutMillis: undefined,
        },
      },
    );

    try {
      const poolOptions = pools.auth as unknown as {
        idleInTransactionSessionTimeoutMillis?: number;
        options: {
          max?: number;
          idleTimeoutMillis?: number;
          idle_in_transaction_session_timeout?: number;
          options?: string;
          connectionTimeoutMillis?: number;
          onConnect: (client: unknown) => Promise<void>;
        };
      };

      expect(poolOptions.options.max).toBe(3);
      expect(poolOptions.options.idleTimeoutMillis).toBe(30_000);
      expect(poolOptions.idleInTransactionSessionTimeoutMillis).toBe(15_000);
      expect(poolOptions.options.idle_in_transaction_session_timeout).toBeUndefined();
      expect(poolOptions.options.options).toBeUndefined();
      expect(poolOptions.options.connectionTimeoutMillis).toBe(5_000);

      const client = createFakeClient();
      await poolOptions.options.onConnect(client);
      expect(client.query).toHaveBeenCalledWith("SELECT set_config('idle_in_transaction_session_timeout', $1, false)", [
        "15000ms",
      ]);
    } finally {
      await closeContextPools(pools);
    }
  });

  it("uses a separate work-signal pool when a direct waiter URL is configured", async () => {
    const pools = createContextPools(testContextRegistry, {
      sharedDatabaseUrl: "postgresql://localhost/shared",
      controlDatabaseUrl: "postgresql://localhost/control-pooled",
      workSignalDatabaseUrl: "postgresql://localhost/control-direct",
      contextDatabaseUrls: {},
    });

    try {
      expect(pools.control).not.toBe(pools.workSignal);
      expect(pools.workSignal).not.toBe(pools.auth);
    } finally {
      await closeContextPools(pools);
    }
  });

  it("uses separate context waiter pools when direct waiter URLs are configured", async () => {
    const pools = createContextPools(testContextRegistry, {
      sharedDatabaseUrl: "postgresql://localhost/shared-pooled",
      controlDatabaseUrl: "postgresql://localhost/control-pooled",
      contextDatabaseUrls: {
        catalog: "postgresql://localhost/catalog-pooled",
      },
      contextWaiterDatabaseUrls: {
        catalog: "postgresql://localhost/catalog-direct",
      },
    });

    try {
      expect(pools.catalog).not.toBe(pools.contextWaiters.catalog);
      expect(pools.contextWaiters.auth).toBe(pools.auth);
      expect(pools.contextWaiters.payments).toBe(pools.payments);
    } finally {
      await closeContextPools(pools);
    }
  });

  describe("listener pool caps", () => {
    const poolMax = (pool: unknown) => (pool as { options: { max?: number } }).options.max;
    const registry = {
      ...testContextRegistry,
      defaultPool: { max: 10 },
      listenerPoolMax: { workSignal: 2, contextWaiters: { auth: 1, catalog: 3 } },
    };
    const config = {
      sharedDatabaseUrl: "postgresql://localhost/shared-pooled",
      controlDatabaseUrl: "postgresql://localhost/control-pooled",
      contextDatabaseUrls: {},
    };

    it("caps pools that only listeners use, whatever max is configured, and leaves query pools alone", async () => {
      const pools = createContextPools(registry, {
        ...config,
        workSignalDatabaseUrl: "postgresql://localhost/control-direct",
        contextWaiterDatabaseUrls: {
          catalog: "postgresql://localhost/catalog-direct",
          payments: "postgresql://localhost/payments-direct",
        },
        pool: { max: 40 },
      });
      try {
        expect(poolMax(pools.workSignal)).toBe(2);
        expect(poolMax(pools.contextWaiters.catalog)).toBe(3);
        expect(poolMax(pools.control)).toBe(40);
        expect(poolMax(pools.catalog)).toBe(40);
        // Payments has no cap, so its waiter pool keeps the configured size.
        expect(poolMax(pools.contextWaiters.payments)).toBe(40);
      } finally {
        await closeContextPools(pools);
      }
    });

    it("adds up the listeners that share one direct URL", async () => {
      const pools = createContextPools(registry, {
        ...config,
        workSignalDatabaseUrl: "postgresql://localhost/direct",
        contextWaiterDatabaseUrls: {
          auth: "postgresql://localhost/direct",
          catalog: "postgresql://localhost/direct",
        },
      });
      try {
        expect(pools.contextWaiters.auth).toBe(pools.workSignal);
        expect(pools.contextWaiters.catalog).toBe(pools.workSignal);
        expect(poolMax(pools.workSignal)).toBe(6);
      } finally {
        await closeContextPools(pools);
      }
    });

    it("never shrinks a query pool that a listener URL also names", async () => {
      const pools = createContextPools(registry, {
        ...config,
        workSignalDatabaseUrl: config.controlDatabaseUrl,
        // Auth's waiter is on the control database's URL and Catalog has no waiter URL.
        contextWaiterDatabaseUrls: { auth: config.controlDatabaseUrl },
      });
      try {
        expect(pools.workSignal).toBe(pools.control);
        expect(pools.contextWaiters.auth).toBe(pools.control);
        expect(pools.contextWaiters.catalog).toBe(pools.catalog);
        expect(poolMax(pools.control)).toBe(10);
        expect(poolMax(pools.catalog)).toBe(10);
      } finally {
        await closeContextPools(pools);
      }
    });

    it("keeps a smaller configured maximum", async () => {
      const pools = createContextPools(registry, {
        ...config,
        workSignalDatabaseUrl: "postgresql://localhost/control-direct",
        contextWaiterDatabaseUrls: { catalog: "postgresql://localhost/catalog-direct" },
        pool: { max: 1 },
      });
      try {
        expect(poolMax(pools.workSignal)).toBe(1);
        expect(poolMax(pools.contextWaiters.catalog)).toBe(1);
      } finally {
        await closeContextPools(pools);
      }
    });
  });

  it("supports deployable-specific control database fallback", async () => {
    const pools = createContextPools(
      {
        ...testContextRegistry,
        resolveControlDatabaseUrl: ({ contextNames, resolveContextDatabaseUrl }) =>
          resolveContextDatabaseUrl(contextNames[0]),
      },
      {
        sharedDatabaseUrl: null,
        contextDatabaseUrls: {
          auth: "postgresql://localhost/auth",
          catalog: "postgresql://localhost/catalog",
          payments: "postgresql://localhost/payments",
        },
      },
    );

    try {
      expect(pools.control).toBe(pools.auth);
      expect(pools.catalog).not.toBe(pools.auth);
    } finally {
      await closeContextPools(pools);
    }
  });

  it("reports the context-specific environment variable when a URL is missing", () => {
    expect(() =>
      createContextPools(testContextRegistry, {
        sharedDatabaseUrl: null,
        controlDatabaseUrl: "postgresql://localhost/control",
        contextDatabaseUrls: {
          auth: "postgresql://localhost/auth",
        },
      }),
    ).toThrow("Missing database URL for context 'catalog'. Set DATABASE_URL_CATALOG or DATABASE_URL.");
  });

  it("waits for every pool to close before it reports the one that failed", async () => {
    const failure = new Error("synthetic close failure");
    let settleSlow!: () => void;
    const auth = fakePool(async () => {
      throw failure;
    });
    const catalog = fakePool(() => new Promise<void>((resolve) => (settleSlow = resolve)));
    const settled = vi.fn();
    const closing = closeContextPools({ auth, identity: auth, catalog, contextWaiters: { auth, catalog } });
    closing.catch(settled);

    await new Promise((resolve) => setImmediate(resolve));
    expect(catalog.end).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    settleSlow();

    await expect(closing).rejects.toBe(failure);
    expect(auth.end).toHaveBeenCalledTimes(1);
    expect(catalog.end).toHaveBeenCalledTimes(1);
  });

  it("closes the other pools when one throws, and reports every failure", async () => {
    const thrown = new Error("synthetic throw");
    const rejected = new Error("synthetic rejection");
    const auth = fakePool(() => {
      throw thrown;
    });
    const catalog = fakePool(async () => {
      throw rejected;
    });
    const payments = fakePool(async () => undefined);

    // The log keeps an error's message only, so the message names each failure.
    await expect(closeContextPools({ auth, catalog, payments })).rejects.toMatchObject({
      errors: [thrown, rejected],
      message: "2 database pools failed to close: synthetic throw; synthetic rejection",
    });
    expect(payments.end).toHaveBeenCalledTimes(1);
  });
});

function fakePool(end: () => Promise<void>) {
  return { query: vi.fn(), connect: vi.fn(), end: vi.fn(end) };
}

function createFakeClient(): EventEmitter & { query: ReturnType<typeof vi.fn> } {
  const client = new EventEmitter() as EventEmitter & { query: ReturnType<typeof vi.fn> };
  client.query = vi.fn(async () => undefined);
  return client;
}
