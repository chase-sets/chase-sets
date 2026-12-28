import { describe, expect, it, vi } from "vitest";
import type { MarketplaceServices } from "@chase-sets/marketplace/server";
import { createRegisteredScheduledRunners } from "./scheduled-job-test-support";

describe("registered unlisted stock entrypoint", () => {
  it("runs the seller reviews that the scheduled job is declared for", async () => {
    const run = vi.fn<MarketplaceServices["unlistedStock"]["run"]>(async (onWait) => {
      onWait?.({ accountId: "acc_late", waitsFor: "account-terms" });
      return 0;
    });
    // The registry's test support sends errors to the same place as warnings.
    const warn = vi.fn();
    const runners = createRegisteredScheduledRunners({
      services: {
        marketplace: { unlistedStock: { run }, db: { query: vi.fn() }, policies: {}, listings: {}, reviews: {} },
      },
      config: {} as never,
      controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: vi.fn() } as never,
      logger: { info: vi.fn(), warn },
      workSignalCleanup: () => ({ workSignalStore: { cleanupExpiredWorkSignals: vi.fn() } }),
      retentionSweep: () => ({ targets: [] }),
    });
    await runners.find((runner) => runner.name === "marketplace.unlisted-stock-work")!.runOnce();
    expect(run).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(([, fields]) => fields)).toEqual([
      { type: "marketplace.unlisted-stock-work", item: "acc_late", errorCode: "prices-wait-account-terms" },
    ]);
  });
});
