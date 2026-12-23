import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import ts from "@chase-sets/typescript-compiler-api";
import { createPgPool, isTransactionPooledPgPool } from "@chase-sets/event-core-postgres";
import {
  closePlatformWorkerPools,
  createPlatformWorkerPools,
  createWorkSignalListenerPool,
  selectSettlementBootstrapDatabaseUrl,
  WORKER_WORK_SIGNAL_LISTENER_POOL_MAX,
} from "../src/database-pools";
import type { PlatformWorkerConfig } from "../src/config";

describe("platform worker database pools", () => {
  it.each([
    ["staging", "postgresql://localhost:25061/pooled", "postgresql://localhost:25060/direct"],
    ["production", "postgresql://localhost:25061/pooled", "postgresql://localhost:25060/direct"],
    ["preview", "postgresql://localhost:25061/pooled", "postgresql://localhost:5432/direct"],
    ["dev", "postgresql://localhost:5432/local", "postgresql://localhost:5432/direct"],
  ])(
    "selects the direct Settlement bootstrap URL in %s without changing the query URL",
    (environment, queryUrl, directUrl) => {
      const config = {
        deploymentEnvironment: environment,
        contextDatabaseUrls: { settlement: queryUrl },
        sharedDatabaseUrl: null,
      } as unknown as PlatformWorkerConfig;
      expect(selectSettlementBootstrapDatabaseUrl(config, { BOOTSTRAP_DATABASE_URL_SETTLEMENT: directUrl })).toBe(
        directUrl,
      );
      expect(config.contextDatabaseUrls.settlement).toBe(queryUrl);
    },
  );

  it("bootstraps Settlement by its ordinary URL where the bootstrap URL is the development host's", () => {
    const ordinary = "postgresql://localhost:5432/settlement";
    const hosts = `${ordinary}?sslmode=verify-full&sslrootcert=%2Fdev%2Fca.crt&uselibpqcompat=true`;
    const config = {
      deploymentEnvironment: "dev",
      contextDatabaseUrls: { settlement: ordinary },
      sharedDatabaseUrl: null,
      discoveryLocalHost: { binary: "/dev/host", ca: "/dev/ca.crt", deploymentEnvironment: "dev" },
    } as unknown as PlatformWorkerConfig;

    expect(selectSettlementBootstrapDatabaseUrl(config, { BOOTSTRAP_DATABASE_URL_SETTLEMENT: hosts })).toBe(ordinary);
    // The worker's own client refuses the development CA.
    expect(() => createPgPool(hosts)).toThrow("remote-postgres-rootcert-path-unexpected");
  });

  it("uses the resolved staging environment even when the raw environment has different casing", () => {
    const config = {
      deploymentEnvironment: "staging",
      contextDatabaseUrls: { settlement: "postgresql://localhost:25061/pooled" },
      sharedDatabaseUrl: null,
    } as unknown as PlatformWorkerConfig;

    expect(() =>
      selectSettlementBootstrapDatabaseUrl(config, {
        DEPLOYMENT_ENVIRONMENT: "Staging",
        BOOTSTRAP_DATABASE_URL_SETTLEMENT: "postgresql://localhost:5432/direct",
      }),
    ).toThrow("WORKER_SETTLEMENT_DIRECT_DATABASE_URL_REQUIRED");
  });

  it.each([
    ["staging", "postgresql://localhost:25061/pooled"],
    ["production", "postgresql://localhost:25062/unknown"],
    ["preview", "postgresql://localhost:25061/pooled"],
    ["dev", "not a URL"],
    ["dev", "https://localhost:5432/not-postgres"],
  ])("refuses a non-direct Settlement bootstrap URL in %s without exposing it", (environment, queryUrl) => {
    const config = {
      deploymentEnvironment: environment,
      contextDatabaseUrls: { settlement: queryUrl },
      sharedDatabaseUrl: null,
    } as unknown as PlatformWorkerConfig;
    try {
      selectSettlementBootstrapDatabaseUrl(config, {});
      throw new Error("Expected a direct-URL rejection.");
    } catch (error) {
      expect(error).toMatchObject({ code: "WORKER_SETTLEMENT_DIRECT_DATABASE_URL_REQUIRED" });
      expect(String(error)).not.toContain(queryUrl);
    }
  });

  it("refuses a missing Settlement URL before opening a pool", () => {
    expect(() =>
      selectSettlementBootstrapDatabaseUrl(
        {
          deploymentEnvironment: "dev",
          contextDatabaseUrls: {},
          sharedDatabaseUrl: null,
        } as unknown as PlatformWorkerConfig,
        {},
      ),
    ).toThrow("WORKER_SETTLEMENT_DIRECT_DATABASE_URL_REQUIRED");
  });

  it("names fallback keys without exposing credentials when no dev URL is configured", () => {
    const config = {
      deploymentEnvironment: "dev",
      contextDatabaseUrls: {},
      sharedDatabaseUrl: null,
    } as unknown as PlatformWorkerConfig;
    expect(() => selectSettlementBootstrapDatabaseUrl(config, {})).toThrow(
      "BOOTSTRAP_DATABASE_URL_SETTLEMENT, DATABASE_URL_SETTLEMENT, or DATABASE_URL",
    );
  });

  it("sets an idle-in-transaction guardrail on context pools", async () => {
    const pools = createPlatformWorkerPools({
      runtimeProfile: "landing",
      sharedDatabaseUrl: "postgresql://localhost/shared",
      controlDatabaseUrl: "postgresql://localhost/control",
      workSignalDatabaseUrl: "postgresql://localhost/work-signal",
      contextDatabaseUrls: {},
      pool: {
        max: 3,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
      },
    } as unknown as PlatformWorkerConfig);

    try {
      const options = (
        pools.control as unknown as {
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
    } finally {
      await closePlatformWorkerPools(pools);
    }
  });
});

describe("platform worker work-signal connections", () => {
  const poolOptions = (pool: unknown) => (pool as { options: { max?: number; connectionString?: string } }).options;

  it("caps the direct work-signal listener pool at one connection on the work-signal URL", async () => {
    const config = {
      workSignalDatabaseUrl: "postgresql://localhost:25060/work-signal",
      controlDatabaseUrl: "postgresql://localhost:25061/control",
      pool: { max: 12, connectionTimeoutMillis: 10_000 },
    } as unknown as PlatformWorkerConfig;
    const pool = createWorkSignalListenerPool(config);
    try {
      expect(WORKER_WORK_SIGNAL_LISTENER_POOL_MAX).toBe(1);
      expect(poolOptions(pool).max).toBe(1);
      expect(poolOptions(pool).connectionString).toContain("/work-signal");
      expect(isTransactionPooledPgPool(pool)).toBe(false);
    } finally {
      await closePlatformWorkerPools({ pool });
    }
  });

  it("falls back to the control URL, where a transaction pool makes the dispatcher poll", async () => {
    const pool = createWorkSignalListenerPool({
      workSignalDatabaseUrl: null,
      controlDatabaseUrl: "postgresql://localhost:25061/control",
      pool: { max: 12, connectionTimeoutMillis: 10_000 },
    } as unknown as PlatformWorkerConfig);
    try {
      expect(poolOptions(pool).max).toBe(1);
      expect(isTransactionPooledPgPool(pool)).toBe(true);
    } finally {
      await closePlatformWorkerPools({ pool });
    }
  });

  it("runs work-signal queries on the pooled control pool and keeps the direct pool for the dispatcher LISTEN", () => {
    const source = ts.createSourceFile(
      "main.ts",
      readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"),
      ts.ScriptTarget.ES2022,
      true,
    );
    const calls = new Map<string, ts.CallExpression[]>();
    const workSignalPoolReferences: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        calls.set(node.expression.text, [...(calls.get(node.expression.text) ?? []), node]);
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "workSignal") {
        workSignalPoolReferences.push(node.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    const onlyCall = (name: string) => {
      expect(calls.get(name), name).toHaveLength(1);
      return calls.get(name)![0]!;
    };

    // No worker code reaches the context-pool registry's direct work-signal pool.
    expect(workSignalPoolReferences).toEqual([]);
    expect(onlyCall("createPostgresWorkSignalStore").arguments[0]!.getText(source)).toBe("pools.control");
    const controlPlaneOptions = onlyCall("createPostgresPlatformControlPlane").arguments[1]!.getText(source);
    expect(controlPlaneOptions).not.toContain("notificationWaiterPool");
    const dispatcherInput = onlyCall("startPostgresProjectionWakePushDispatcher").arguments[0]!;
    expect(dispatcherInput.getText(source)).toContain("listenerPool: workSignalListenerPool,");
    expect(onlyCall("createWorkSignalListenerPool").arguments.map((argument) => argument.getText(source))).toEqual([
      "config",
    ]);
  });
});

function createFakeClient(): EventEmitter & { query: ReturnType<typeof vi.fn> } {
  const client = new EventEmitter() as EventEmitter & { query: ReturnType<typeof vi.fn> };
  client.query = vi.fn(async () => undefined);
  return client;
}
