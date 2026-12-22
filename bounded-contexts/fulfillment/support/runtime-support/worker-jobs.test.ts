import { describe, expect, it, vi } from "vitest";

import { createFulfillmentPostageLabelVoidReconciliationRunners } from "./worker-jobs";

type Input = Parameters<typeof createFulfillmentPostageLabelVoidReconciliationRunners>[0];

describe("postage label void reconciliation", () => {
  it("follows channel order label voids along with marketplace ones", async () => {
    const settleVoids = vi.fn(async () => ({ checked: 2, failed: 1 }));
    const reconcileStalePostageLabelVoids = vi.fn(async () => ({ checked: 3 }));
    const [runner] = createFulfillmentPostageLabelVoidReconciliationRunners({
      services: {
        fulfillment: {
          shipments: { reconcileStalePostageLabelVoids },
          channelFulfillment: { postage: { settleVoids } },
        },
      },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { info: vi.fn() },
    } as unknown as Input);
    expect(await runner!.runOnce()).toMatchObject({ processed: 5 });
    expect(settleVoids).toHaveBeenCalledOnce();
    expect(reconcileStalePostageLabelVoids).toHaveBeenCalledOnce();
  });
});
