import { describe, expect, it, vi } from "vitest";
import type { MarketplaceServices } from "@chase-sets/marketplace/server";
import { createRegisteredScheduledRunners } from "./scheduled-job-test-support";

describe("registered unlisted stock entrypoint", () => {
  it("runs the seller reviews that the scheduled job is declared for", async () => {
    const run = vi.fn<MarketplaceServices["unlistedStock"]["run"]>(async () => 1);
    const runners = createRegisteredScheduledRunners({
      services: {
        marketplace: { unlistedStock: { run }, db: { query: vi.fn() }, policies: {}, listings: {}, reviews: {} },
      },
      config: {} as never,
      controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: vi.fn() } as never,
      logger: { info: vi.fn(), warn: vi.fn() },
      workSignalCleanup: () => ({ workSignalStore: { cleanupExpiredWorkSignals: vi.fn() } }),
      retentionSweep: () => ({ targets: [] }),
    });
    await runners.find((runner) => runner.name === "marketplace.unlisted-stock-work")!.runOnce();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
