import { afterEach, describe, expect, it, vi } from "vitest";
import { VoyageEmbeddingProviderError } from "../../features/search/integrations/voyage-embedding-provider";
import { createDiscoverySearchEmbeddingEnrichmentRunners } from "./worker-jobs";

function enrichment(processNextBatch: () => Promise<unknown>) {
  const input = {
    services: { discovery: { searchEmbeddings: { processNextBatch } } },
    config: { discoverySearchEmbeddings: { model: "voyage-4-lite", batchSize: 128, intervalMs: 1_000 } },
    controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: async () => undefined },
    logger: { info: vi.fn() },
  } as unknown as Parameters<typeof createDiscoverySearchEmbeddingEnrichmentRunners>[0];
  return createDiscoverySearchEmbeddingEnrichmentRunners(input)[0]!;
}

const askedToWait = (retryAfterMs: number) =>
  new VoyageEmbeddingProviderError("Voyage rate-limited the embedding request.", {
    kind: "rate-limit",
    retryable: true,
    status: 429,
    retryAfterMs,
  });

describe("Discovery search embedding enrichment job", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["as long as the provider asked", 120_000, 120_000],
    ["an hour at most", 86_400_000, 3_600_000],
  ])("stays away %s, then runs again", async (_name, retryAfterMs, pauseMs) => {
    vi.useFakeTimers();
    const processNextBatch = vi
      .fn()
      .mockRejectedValueOnce(askedToWait(retryAfterMs))
      .mockResolvedValue({ processed: 1, embedded: 1, totalTokens: 3 });
    const runner = enrichment(processNextBatch);

    await expect(runner.runOnce()).rejects.toMatchObject({ kind: "rate-limit" });
    vi.advanceTimersByTime(pauseMs - 1);
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(processNextBatch).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(processNextBatch).toHaveBeenCalledTimes(2);
  });

  it("runs again at its next turn after a failure without a requested wait", async () => {
    const processNextBatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("provider unavailable"))
      .mockResolvedValue({ processed: 0, embedded: 0, totalTokens: 0 });
    const runner = enrichment(processNextBatch);
    await expect(runner.runOnce()).rejects.toThrow("provider unavailable");
    await runner.runOnce();
    expect(processNextBatch).toHaveBeenCalledTimes(2);
  });
});
