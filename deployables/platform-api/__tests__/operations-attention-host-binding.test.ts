import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { module as platformOperations } from "@chase-sets/platform-operations";
import * as observations from "@chase-sets/platform-runtime/projection-operations-routes";
import { afterEach, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

function composeHost() {
  const unexpectedDbCall = async (): Promise<never> => {
    throw new Error("Unexpected database access in the Operations Attention host test.");
  };
  const pools = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile("public").map((name) => [
      name,
      { query: unexpectedDbCall, connect: unexpectedDbCall },
    ]),
  );

  return createPlatformApiHost({
    runtimeProfile: "public",
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
}

afterEach(() => vi.restoreAllMocks());

it("refuses both reads before runtime assignment and normalizes the mounted observations lazily", async () => {
  const loadProjection = vi.spyOn(observations, "loadBlockedProjectionState");
  const loadWake = vi.spyOn(observations, "loadWakeStatus");
  const createServices = platformOperations.createServices;
  let beforeRuntime: Promise<unknown> | undefined;
  const composeOperations = vi.spyOn(platformOperations, "createServices").mockImplementation((...args) => {
    const services = createServices(...args);
    const reads = services.operationsAttentionRuntimeReads;
    if (!reads) throw new Error("Operations Attention reads were not wired.");
    beforeRuntime = Promise.all([
      expect(reads.loadBlockedProjections()).rejects.toThrow(/^Platform API runtime is not initialized\.$/),
      expect(reads.loadWakeStatus()).rejects.toThrow(/^Platform API runtime is not initialized\.$/),
    ]);
    return services;
  });

  const runtime = composeHost();
  expect(beforeRuntime).toBeDefined();
  await beforeRuntime;
  expect(loadProjection).not.toHaveBeenCalled();
  expect(loadWake).not.toHaveBeenCalled();

  const result = composeOperations.mock.results[0];
  const reads = result?.type === "return" ? result.value.operationsAttentionRuntimeReads : undefined;
  if (!reads) throw new Error("Operations Attention reads were not mounted.");
  expect(result?.type === "return" && result.value.listOrdersPastPaymentDeadline).toBeTypeOf("function");
  expect(result?.type === "return" && result.value.listOrdersHeldAfterLostDispute).toBeTypeOf("function");
  expect(result?.type === "return" && result.value.listPaymentFraudSignals).toBeTypeOf("function");

  loadProjection.mockResolvedValueOnce({
    projectionGroups: [],
    projectionStatusSource: "runtime-memory",
    blockedProjections: [
      {
        projectionKey: "synthetic/projection",
        blockedStreamCount: 1,
        poisonEventCount: 0,
        blockedStreams: [{ streamId: "synthetic-stream", deferredEventCount: "2" }],
        poisonEvents: [],
      },
    ],
  });

  await expect(reads.loadBlockedProjections()).resolves.toEqual([
    {
      projectionKey: "synthetic/projection",
      blockedStreams: [expect.objectContaining({ streamId: "synthetic-stream", deferredEventCount: 0 })],
      poisonEvents: [],
    },
  ]);
  await expect(reads.loadWakeStatus()).resolves.toEqual({
    generatedAt: expect.any(String),
    wakeStore: expect.objectContaining({
      available: false,
      intentSummary: expect.objectContaining({ failedCount: 0 }),
    }),
  });

  expect(loadProjection).toHaveBeenCalledExactlyOnceWith(runtime, undefined);
  expect(loadWake).toHaveBeenCalledExactlyOnceWith(undefined);

  const projectionFailure = new Error("Synthetic projection observation failed");
  const wakeFailure = new Error("Synthetic wake observation failed");
  loadProjection.mockRejectedValueOnce(projectionFailure);
  loadWake.mockRejectedValueOnce(wakeFailure);

  await expect(reads.loadBlockedProjections()).rejects.toBe(projectionFailure);
  await expect(reads.loadWakeStatus()).rejects.toBe(wakeFailure);
  expect(loadProjection).toHaveBeenCalledTimes(2);
  expect(loadWake).toHaveBeenCalledTimes(2);
});
