import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION } from "@chase-sets/settlement/server";

const syntheticActivation = {
  policyVersion: MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION,
  activatedAt: "2030-01-01T00:00:00.000Z",
} as const;

describe("marketplace label postage worker startup", () => {
  it("does not bootstrap Settlement through the pooled worker query connection", async () => {
    const mainSource = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(mainSource).not.toContain("bootstrapContextDatabase(settlementModule, pools.settlement)");
  });

  async function executeMainStartupComposition(
    input: Readonly<{
      runtimeProfile: "landing" | "public";
      bootstrapContextDatabase: (module: unknown, pool: unknown) => Promise<void>;
      activateMarketplaceLabelPostage: (pool: unknown) => Promise<typeof syntheticActivation>;
      constructWorkerRuntime: (activation?: typeof syntheticActivation) => unknown;
      composeJobs?: (runtime: unknown) => unknown;
      logger: Readonly<{
        info: ReturnType<typeof vi.fn>;
        error: ReturnType<typeof vi.fn>;
      }>;
      calls: string[];
    }>,
  ) {
    const mainSource = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
    // The composition runs inside the try that frees the startup admission when it fails.
    const compositionStart = mainSource.search(/try \{\s*if \(config\.runtimeProfile === "landing"\) \{/u);
    const compositionEnd = mainSource.indexOf("\n}\n", mainSource.indexOf("\n} catch (error) {", compositionStart)) + 2;
    expect(compositionStart).toBeGreaterThan(-1);
    expect(compositionEnd).toBeGreaterThan(compositionStart);

    const compositionSource = mainSource.slice(compositionStart, compositionEnd);
    const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
      ...args: string[]
    ) => (...values: unknown[]) => Promise<unknown>;
    const execute = new AsyncFunction(
      "config",
      "constructWorkerRuntime",
      "composeJobs",
      "runWorkerStartupDatabaseStep",
      "bootstrapContextDatabase",
      "settlementModule",
      "pools",
      "createSettlementBootstrapPool",
      "closeContextPools",
      "activateMarketplaceLabelPostage",
      "logger",
      "discoveryCategoryStartup",
      `"use strict"; let runtime, jobComposition; ${compositionSource}; return runtime;`,
    );

    return execute(
      { runtimeProfile: input.runtimeProfile },
      input.constructWorkerRuntime,
      input.composeJobs ?? (() => ({})),
      async (operationName: string, run: () => Promise<unknown>) => {
        input.calls.push(`step:${operationName}`);
        return run();
      },
      input.bootstrapContextDatabase,
      { kind: "synthetic-settlement-module" },
      { settlement: { kind: "synthetic-settlement-pool" } },
      () => {
        input.calls.push("create:direct-settlement-pool");
        return { kind: "synthetic-direct-settlement-pool" };
      },
      async () => {
        input.calls.push("close:direct-settlement-pool");
      },
      input.activateMarketplaceLabelPostage,
      input.logger,
      {
        end: async () => {
          input.calls.push("end:startup-admission");
        },
      },
    );
  }

  it("worker startup and job behavior survive factory relocation", async () => {
    const calls: string[] = [];
    const runtime = { kind: "synthetic-worker-runtime" } as const;
    const logger = { info: vi.fn(), error: vi.fn() };

    await expect(
      executeMainStartupComposition({
        runtimeProfile: "public",
        bootstrapContextDatabase: async (_module, pool) => {
          expect(pool).toEqual({ kind: "synthetic-direct-settlement-pool" });
          calls.push("bootstrap");
        },
        activateMarketplaceLabelPostage: async (pool) => {
          expect(pool).toEqual({ kind: "synthetic-settlement-pool" });
          calls.push("activate");
          return syntheticActivation;
        },
        constructWorkerRuntime: (activation) => {
          if (!activation) throw new Error("Synthetic activation was not supplied.");
          calls.push(`construct:${activation.activatedAt}`);
          return runtime;
        },
        logger,
        calls,
      }),
    ).resolves.toBe(runtime);

    expect(calls).toEqual([
      "create:direct-settlement-pool",
      "step:bootstrap Settlement database",
      "bootstrap",
      "close:direct-settlement-pool",
      "step:activate marketplace label postage",
      "activate",
      `construct:${syntheticActivation.activatedAt}`,
    ]);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("closes the direct pool and refuses activation when Settlement bootstrap fails", async () => {
    const calls: string[] = [];
    const failure = new Error("synthetic-bootstrap-failure");
    const activateMarketplaceLabelPostage = vi.fn();
    await expect(
      executeMainStartupComposition({
        runtimeProfile: "public",
        bootstrapContextDatabase: async () => {
          throw failure;
        },
        activateMarketplaceLabelPostage,
        constructWorkerRuntime: vi.fn(),
        logger: { info: vi.fn(), error: vi.fn() },
        calls,
      }),
    ).rejects.toBe(failure);
    expect(calls).toEqual([
      "create:direct-settlement-pool",
      "step:bootstrap Settlement database",
      "close:direct-settlement-pool",
      // A failed startup frees the fleet-wide admission at once.
      "end:startup-admission",
    ]);
    expect(activateMarketplaceLabelPostage).not.toHaveBeenCalled();
  });

  it("frees the startup admission when the worker's jobs cannot be composed", async () => {
    const calls: string[] = [];
    const failure = new Error("synthetic-composition-failure");
    await expect(
      executeMainStartupComposition({
        runtimeProfile: "landing",
        bootstrapContextDatabase: async () => undefined,
        activateMarketplaceLabelPostage: async () => syntheticActivation,
        constructWorkerRuntime: () => ({ kind: "synthetic-worker-runtime" }),
        composeJobs: () => {
          throw failure;
        },
        logger: { info: vi.fn(), error: vi.fn() },
        calls,
      }),
    ).rejects.toBe(failure);
    expect(calls).toEqual(["end:startup-admission"]);
  });

  it.each(["missing", "malformed version", "malformed timestamp"])(
    "fails closed when the Settlement activation operation refuses %s provenance",
    async (reason) => {
      const calls: string[] = [];
      const logger = { info: vi.fn(), error: vi.fn() };
      const constructWorkerRuntime = vi.fn();
      const activationError = new Error(`synthetic-${reason}`);

      await expect(
        executeMainStartupComposition({
          runtimeProfile: "public",
          bootstrapContextDatabase: async () => undefined,
          activateMarketplaceLabelPostage: async () => {
            throw activationError;
          },
          constructWorkerRuntime,
          logger,
          calls,
        }),
      ).rejects.toBe(activationError);

      expect(calls.at(-1)).toBe("end:startup-admission");
      expect(constructWorkerRuntime).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith("Marketplace label postage runner activation refused.", {
        type: "settlement.marketplace_label_postage.activation_refused",
        error: activationError,
      });
    },
  );

  it("keeps activation creation out of bootstrap and API startup paths", async () => {
    const [mainSource, bootstrapSource, apiRuntimeSource] = await Promise.all([
      readFile(new URL("../src/main.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/bootstrap.ts", import.meta.url), "utf8"),
      readFile(new URL("../../../infrastructure/platform-runtime/api.ts", import.meta.url), "utf8"),
    ]);

    expect(mainSource.match(/activateMarketplaceLabelPostage\(/g)).toHaveLength(1);
    expect(mainSource).toContain('config.runtimeProfile === "landing"');
    expect(bootstrapSource).not.toContain("activateMarketplaceLabelPostage(");
    expect(bootstrapSource).not.toContain("createWorkerHost(");
    expect(apiRuntimeSource).not.toContain("activateMarketplaceLabelPostage(");
  });
});
