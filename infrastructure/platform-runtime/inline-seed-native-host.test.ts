import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetMockPoolState } from "../bounded-context-runtime/index-test-harness";

vi.mock("@chase-sets/event-core", async (original) => ({
  ...(await original<object>()),
  ...(await import("../bounded-context-runtime/index-test-harness")).createEventCoreMock(),
}));
vi.mock("@chase-sets/event-core-postgres", async (original) => ({
  ...(await original<object>()),
  ...(await import("../bounded-context-runtime/index-test-harness")).createEventCorePostgresMock(),
}));
vi.mock("../bounded-context-runtime/index", async (original) => ({
  ...(await original<object>()),
  bootstrapContextDatabase: vi.fn(async () => undefined),
  countEventsWithPrefix: vi.fn(async () => 1),
  seedApiModuleIfEmpty: vi.fn(async (module: { seed?: () => Promise<void> }) => module.seed?.()),
}));
// The synthetic alpha group stands in for a group the native Discovery host owns.
const hostOwned = vi.hoisted(() => ({ alpha: true }));
vi.mock("./native-host-projections", async (original) => {
  const actual = await original<typeof import("./native-host-projections")>();
  return {
    ...actual,
    withoutNativeHostProjections: <T extends Parameters<typeof actual.withoutNativeHostProjections>[0]>(runtime: T) =>
      actual.withoutNativeHostProjections(
        runtime,
        hostOwned.alpha ? [{ targetContextName: "alpha", projectionName: "alpha-items" }] : [],
      ),
  };
});

import { seedApiHostIfEmpty } from "./api";
import { createInlineSeedHarness, heldBootstrapLock, syntheticGroupKeys } from "./inline-seed-test-support";

const fullScenarioProfiles = ["critical-bootstrap", "scenario-seed"] as const;

async function seedIn(environmentName: string) {
  const state = createInlineSeedHarness();
  await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, {
    enabledDataProfiles: fullScenarioProfiles,
    environmentName,
    schemaBootstrapLockAcquisition: heldBootstrapLock(false),
    projectionGroupLeasePort: state.port,
  });
  return (groupKey: string) => state.writes.filter((write) => write.groupKey === groupKey);
}

describe("inline seed with the native Discovery host", () => {
  beforeEach(() => {
    resetMockPoolState();
    vi.restoreAllMocks();
    hostOwned.alpha = true;
  });

  it.each(["staging", "production", "preview", "dev", "test"])(
    "leaves the host's groups to the host and drains the rest in %s",
    async (environment) => {
      const writes = await seedIn(environment);
      expect(writes(syntheticGroupKeys.alpha)).toEqual([]);
      for (const groupKey of [syntheticGroupKeys.beta, syntheticGroupKeys.gamma, syntheticGroupKeys.delta]) {
        expect(writes(groupKey).length, groupKey).toBeGreaterThan(0);
      }
    },
  );

  it("drains the same group when the host does not own it", async () => {
    hostOwned.alpha = false;
    const writes = await seedIn("test");
    expect(writes(syntheticGroupKeys.alpha).map((write) => write.operation)).toEqual(
      expect.arrayContaining(["handler"]),
    );
  });
});
