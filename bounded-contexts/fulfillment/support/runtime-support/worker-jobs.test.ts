import { describe, expect, it, vi } from "vitest";

import {
  createFulfillmentPostageLabelVoidReconciliationRunners,
  createFulfillmentSupportReturnLabelRunners,
} from "./worker-jobs";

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

describe("return labels for support cases", () => {
  it("names each case whose label was not settled", async () => {
    const problem = { supportRequestId: "sup_1", operation: "issue", attempts: 2, problem: "error", detail: "Error" };
    const warn = vi.fn();
    const [runner] = createFulfillmentSupportReturnLabelRunners({
      services: {
        fulfillment: {
          returnShipments: { runSupportReturnLabelWork: async () => ({ checked: 3, problems: [problem] }) },
        },
      },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { warn },
    } as unknown as Input);
    expect(await runner!.runOnce()).toMatchObject({ processed: 3 });
    expect(warn).toHaveBeenCalledExactlyOnceWith("A support case's return label was not settled.", {
      type: "fulfillment.support-return-labels",
      ...problem,
    });
  });
});
