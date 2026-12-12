import { afterEach, expect, it, vi } from "vitest";
import { discoverWorkerContexts } from "./worker-graph-contract";

afterEach(() => {
  vi.doUnmock("@chase-sets/bounded-context-runtime");
  vi.doUnmock("@chase-sets/platform-runtime/control-plane");
  vi.doUnmock("../src/config");
  vi.doUnmock("../src/database-pools");
  vi.restoreAllMocks();
});

it("real worker bootstrap consumers compile", async () => {
  const contexts = discoverWorkerContexts();
  const bootstrapContextDatabase = vi.fn(async () => undefined);
  const bootstrapPlatformControlPlane = vi.fn(async () => undefined);
  const closePlatformWorkerPools = vi.fn(async () => undefined);
  const fail = () => {
    throw new Error("Bootstrap ownership test must not access a database.");
  };
  const pools = Object.fromEntries(
    ["control", ...contexts.map(({ contextName }) => contextName)].map((name) => [
      name,
      { query: fail, connect: fail },
    ]),
  );
  vi.doMock("@chase-sets/bounded-context-runtime", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@chase-sets/bounded-context-runtime")>()),
    bootstrapContextDatabase,
  }));
  vi.doMock("@chase-sets/platform-runtime/control-plane", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@chase-sets/platform-runtime/control-plane")>()),
    bootstrapPlatformControlPlane,
  }));
  vi.doMock("../src/database-pools", () => ({
    createPlatformWorkerPools: () => pools,
    closePlatformWorkerPools,
  }));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  let runtimeProfile: "landing" | "proof" | "public";
  vi.doMock("../src/config", () => ({ loadConfig: () => ({ runtimeProfile }) }));

  for (runtimeProfile of ["landing", "proof", "public"] as const) {
    vi.resetModules();
    bootstrapPlatformControlPlane.mockClear();
    bootstrapContextDatabase.mockClear();
    closePlatformWorkerPools.mockClear();
    await import("../src/bootstrap");
    const { workerContextRegistry } = await import("../src/context-registry");
    const expectedNames = contexts.flatMap(({ contextName, manifest }) => {
      const active =
        manifest.runtimeDeployables?.includes("platform-worker") &&
        manifest.workerRuntimeProfiles?.includes(runtimeProfile);
      const sourceOnly =
        manifest.sourceRuntimeDeployables?.includes("platform-worker") &&
        manifest.sourceRuntimeProfiles?.includes(runtimeProfile);
      return active || sourceOnly ? [contextName] : [];
    });
    const byName = new Map<string, (typeof workerContextRegistry)[number]["module"]>(
      workerContextRegistry.map(({ contextName, module }) => [contextName, module]),
    );
    expect(bootstrapPlatformControlPlane).toHaveBeenCalledExactlyOnceWith(pools.control);
    expect(bootstrapContextDatabase.mock.calls).toEqual(
      expectedNames.map((contextName) => [byName.get(contextName), pools[contextName]]),
    );
    expect(bootstrapPlatformControlPlane.mock.invocationCallOrder[0]).toBeLessThan(
      bootstrapContextDatabase.mock.invocationCallOrder[0]!,
    );
    expect(closePlatformWorkerPools).toHaveBeenCalledExactlyOnceWith(pools);
    expect(closePlatformWorkerPools.mock.invocationCallOrder[0]).toBeGreaterThan(
      bootstrapContextDatabase.mock.invocationCallOrder.at(-1)!,
    );
  }
});
