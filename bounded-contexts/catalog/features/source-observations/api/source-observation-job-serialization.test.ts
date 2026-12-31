import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableJobHandoffError } from "@chase-sets/platform-runtime/durable-job-store";
import { createSourceObservationWorkUnitSideEffectRunner } from "./source-observation-job-serialization";

type RunnerArguments = Parameters<typeof createSourceObservationWorkUnitSideEffectRunner>;

const claimTtlMs = 90_000;

describe("work unit side effect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Claimed ten seconds before the side effect, which runs until it is told to stop.
  function start(renewClaim: () => Promise<boolean>, input: Partial<RunnerArguments[2]> = {}) {
    const store = { renewClaim: vi.fn(renewClaim) };
    const claim = { job: { jobId: "job_1" }, unit: { unitId: "unit_1" }, claimOwnerId: "worker", claimToken: "token" };
    const run = createSourceObservationWorkUnitSideEffectRunner(
      store as unknown as RunnerArguments[0],
      claim as unknown as RunnerArguments[1],
      { claimTtlMs, claimedAtMs: performance.now() - 10_000, ...input },
    );
    const work = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
    );
    let error: unknown;
    void run(work).catch((reason: unknown) => {
      error = reason;
    });
    return { store, work, error: () => error };
  }

  it("stops when a renewal never answers before the claim runs out", async () => {
    const effect = start(() => new Promise<never>(() => {}));

    await vi.advanceTimersByTimeAsync(79_999);
    expect(effect.work).toHaveBeenCalledTimes(1);
    expect(effect.error()).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    expect(effect.error()).toBeInstanceOf(DurableJobHandoffError);
    expect(effect.store.renewClaim).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["refused", async () => false, {}, 1],
    ["failed", async () => Promise.reject(new Error("connection lost")), {}, 1],
    [
      "not sent because the runner lost its lease",
      async () => true,
      {
        throwIfLeaseLost: () => {
          throw new Error("Lost lease 'lane'.");
        },
      },
      0,
    ],
  ])("stops when a renewal is %s", async (_case, renewClaim, input, sent) => {
    const effect = start(renewClaim, input);

    await vi.advanceTimersByTimeAsync(claimTtlMs / 3);

    expect(effect.error()).toBeInstanceOf(DurableJobHandoffError);
    expect(effect.store.renewClaim).toHaveBeenCalledTimes(sent);
  });

  it("does not start once the claim has run out", async () => {
    const effect = start(async () => true, { claimedAtMs: performance.now() - claimTtlMs });

    await vi.advanceTimersByTimeAsync(0);

    expect(effect.error()).toBeInstanceOf(DurableJobHandoffError);
    expect(effect.work).not.toHaveBeenCalled();
  });
});
