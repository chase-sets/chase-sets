import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import {
  drainContextRuntime,
  drainProjectionGroups,
  syncContextProjectionGroups,
} from "../bounded-context-runtime/index";
import {
  seedApiHostIfEmpty,
  representativeCommerceStateDataProfiles,
  type ApiContextRegistry,
  type ApiHostRuntime,
} from "./api";

// Each pause between two passes moves the test clock instead of waiting.
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => void vi.setSystemTime(Date.now() + ms),
}));
vi.mock("../bounded-context-runtime/index", async (original) => ({
  ...(await original<object>()),
  bootstrapContextDatabase: vi.fn(),
  withSchemaBootstrapLock: async (
    _pool: unknown,
    _options: unknown,
    run: (lock: { waited: boolean }) => Promise<void>,
  ) => run({ waited: false }),
  syncContextProjectionGroups: vi.fn(),
  drainContextRuntime: vi.fn(),
  drainProjectionGroups: vi.fn(),
}));

const testProjectionGroupLeasePort = {
  runWithLease: async <T>(
    _group: unknown,
    _signal: AbortSignal | undefined,
    work: (context: never) => Promise<T>,
  ): Promise<T> => work(undefined as never),
};

function fixture(retained = false) {
  const operations: string[] = [];
  let committed = retained;
  let projected = false;
  let creations = 0;
  let interrupt = false;
  const query = vi.fn(async () => ({ rows: [{ count: committed ? "1" : "0" }] }));
  const seed = vi.fn(async () => {
    operations.push("seed");
    if (committed && !projected) throw new Error("synthetic retained prerequisite has not projected");
    if (!committed) {
      committed = true;
      creations += 1;
      if (interrupt) throw new Error("synthetic interruption after prerequisite commit");
    }
  });
  const module = {
    contextName: "synthetic-seed-owner",
    streamPrefix: "synthetic.",
    seedProfiles: ["representative-commerce-state"],
    seed,
  };
  const registry = [
    {
      contextName: module.contextName,
      manifest: { contextName: module.contextName, apiDeployables: ["platform-api"] },
      module,
    },
  ] as unknown as ApiContextRegistry;
  const runtime = {
    projectionGroups: [],
    subscriptionRunners: [],
    mountedContexts: [{ contextName: module.contextName, module, pool: { query }, services: {}, mountRole: "active" }],
  } as unknown as ApiHostRuntime;
  vi.mocked(syncContextProjectionGroups).mockImplementation(async (_runtime, context) => {
    expect(context).toBe(module.contextName);
    operations.push("sync");
    projected = committed;
  });
  return {
    registry,
    runtime,
    operations,
    seed,
    creations: () => creations,
    interrupt: () => {
      interrupt = true;
    },
  };
}

describe("representative seed-owner convergence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(drainContextRuntime).mockResolvedValue(undefined);
    vi.mocked(drainProjectionGroups).mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reaches the canary within the same budget while the ordinary full drain stalls on unrelated runners", async () => {
    const state = fixture(true);
    const unrelated = vi.fn(
      async (_runtime: unknown, context: { signal?: AbortSignal } | undefined) =>
        new Promise<void>((_resolve, reject) => {
          context?.signal?.addEventListener("abort", () => reject(new Error("synthetic drain aborted")), {
            once: true,
          });
        }),
    );
    vi.mocked(drainProjectionGroups).mockImplementation(unrelated);
    const options = {
      enabledDataProfiles: representativeCommerceStateDataProfiles,
      environmentName: "staging",
      substepTimeoutMs: 20,
    };
    const full = seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, {
      ...options,
      fullBootstrapDrain: true,
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    });
    const rejected = expect(full).rejects.toThrow("projection-drain:synthetic-seed-owner");
    await vi.advanceTimersByTimeAsync(21);
    await rejected;
    expect(unrelated).toHaveBeenCalledTimes(1);
    unrelated.mockClear();
    const canary = vi.fn();
    await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, {
      ...options,
      seedContextDrain: true,
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    }).then(canary);
    expect(canary).toHaveBeenCalledTimes(1);
    expect(unrelated).not.toHaveBeenCalled();
    expect(state.creations()).toBe(0);
  });

  it.each([false, true])(
    "projects before/after seed and reconciles fresh=%s without duplicate creation",
    async (retained) => {
      const state = fixture(retained);
      const options = {
        enabledDataProfiles: representativeCommerceStateDataProfiles,
        seedContextDrain: true,
        projectionGroupLeasePort: testProjectionGroupLeasePort,
      };
      await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, options);
      expect(state.operations).toEqual(["sync", "seed", "sync", "seed", "sync", "seed", "sync"]);
      await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, options);
      expect(state.creations()).toBe(retained ? 0 : 1);
      expect(drainContextRuntime).not.toHaveBeenCalled();
      expect(syncContextProjectionGroups).toHaveBeenCalledWith(state.runtime, "synthetic-seed-owner", {
        requiredOnly: false,
        context: expect.objectContaining({ signal: expect.any(AbortSignal) }),
        runWithLease: expect.any(Function),
      });
    },
  );

  it("takes another pass when a fact lands between two groups, and only for that", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const options = {
      enabledDataProfiles: representativeCommerceStateDataProfiles,
      seedContextDrain: true,
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    };
    const state = fixture();
    vi.mocked(syncContextProjectionGroups).mockRejectedValueOnce(
      createTransientProjectionError("an earlier group has not applied this fact yet"),
    );
    await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, options);
    expect(state.operations).toEqual(["sync", "seed", "sync", "seed", "sync", "seed", "sync"]);
    expect(syncContextProjectionGroups).toHaveBeenCalledTimes(5);
    expect(warn).toHaveBeenCalledTimes(1);

    const broken = fixture();
    vi.mocked(syncContextProjectionGroups).mockClear();
    vi.mocked(syncContextProjectionGroups).mockRejectedValueOnce(new Error("synthetic handler defect"));
    await expect(seedApiHostIfEmpty(broken.registry, "platform-api", broken.runtime, options)).rejects.toThrow(
      "synthetic handler defect",
    );
    expect(syncContextProjectionGroups).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "one fact nothing applies", reason: () => "nothing applies this fact", passes: 61 },
    { name: "facts that never stop landing", reason: (pass: number) => `fact ${pass}`, passes: 301 },
  ])("gives up on $name, counting from the first wait", async ({ reason, passes }) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const state = fixture();
    let pass = 0;
    vi.mocked(syncContextProjectionGroups).mockImplementation(async () => {
      pass += 1;
      // A long backlog before the first wait takes nothing from the time to retry.
      if (pass === 1) vi.setSystemTime(Date.now() + 120_000);
      throw createTransientProjectionError(reason(pass));
    });
    await expect(
      seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, {
        enabledDataProfiles: representativeCommerceStateDataProfiles,
        seedContextDrain: true,
        projectionGroupLeasePort: testProjectionGroupLeasePort,
      }),
    ).rejects.toThrow(reason(passes));
    expect(syncContextProjectionGroups).toHaveBeenCalledTimes(passes);
  });

  it("resumes a prerequisite committed before an interrupted seed's projection", async () => {
    const state = fixture();
    state.interrupt();
    const options = {
      enabledDataProfiles: representativeCommerceStateDataProfiles,
      seedContextDrain: true,
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    };
    await expect(seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, options)).rejects.toThrow(
      "after prerequisite commit",
    );
    await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, options);
    expect(state.creations()).toBe(1);
    expect(drainContextRuntime).not.toHaveBeenCalled();
  });

  it("keeps ordinary scenario bootstrap's whole-runtime convergence", async () => {
    const state = fixture();
    await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, {
      enabledDataProfiles: [...representativeCommerceStateDataProfiles, "scenario-seed"],
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    });
    expect(drainProjectionGroups).toHaveBeenCalledTimes(5);
    expect(drainProjectionGroups).toHaveBeenLastCalledWith(
      state.runtime,
      { signal: expect.any(AbortSignal), settleIdleCheckpoints: true },
      expect.any(Function),
    );
  });
});
