import { describe, expect, it, vi } from "vitest";

import { FulfillmentDomainError } from "../../features/shipments/domain/common";
import {
  createFulfillmentCarrierEventRetryRunners,
  createFulfillmentChannelLabelPurchaseReconciliationRunners,
  createFulfillmentPostageLabelVoidReconciliationRunners,
  createFulfillmentPostageOperationReconciliationRunners,
  createFulfillmentReturnLabelPurchaseReconciliationRunners,
  createFulfillmentReturnShipmentDeadlineSweepRunners,
  createFulfillmentSupportReturnLabelRunners,
} from "./worker-jobs";

type Input = Parameters<typeof createFulfillmentPostageLabelVoidReconciliationRunners>[0];

describe("postage label void reconciliation", () => {
  it("follows channel order label voids", async () => {
    const settleVoids = vi.fn(async () => ({ checked: 2, failed: 1 }));
    const [runner] = createFulfillmentPostageLabelVoidReconciliationRunners({
      services: {
        fulfillment: {
          channelFulfillment: { postage: { settleVoids } },
        },
      },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { info: vi.fn() },
    } as unknown as Input);
    expect(await runner!.runOnce()).toMatchObject({ processed: 2 });
    expect(settleVoids).toHaveBeenCalledOnce();
  });

  it("follows the refunds of shipment labels too, and names each one that needs attention", async () => {
    const problem = {
      operationId: "pop_1",
      shipmentId: "shp_1",
      since: "2026-12-01T12:00:00.000Z",
      problem: "undecided",
    };
    const counts = { checked: 3, settled: 2, waiting: 1, failed: 0 };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const [runner] = createFulfillmentPostageLabelVoidReconciliationRunners({
      services: {
        fulfillment: {
          channelFulfillment: { postage: { settleVoids: async () => ({ checked: 2, failed: 0 }) } },
          shipments: { settleUndecidedLabelRefunds: async () => ({ ...counts, problems: [problem] }) },
        },
      },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger,
    } as unknown as Input);
    expect(await runner!.runOnce()).toMatchObject({ processed: 5 });
    const type = "fulfillment.postage-label-void-reconciliation";
    expect(logger.warn.mock.calls).toEqual([["A shipment label's refund needs attention.", { type, ...problem }]]);
    expect(logger.info).toHaveBeenCalledWith("Undecided shipment label refunds followed up.", { type, result: counts });
  });
});

describe("channel label purchase reconciliation", () => {
  const controlPlane = {
    claimScheduledRunner: async () => true,
    recordScheduledRunnerCompleted: async () => undefined,
  };

  it("names each purchase that needs attention and reports what it followed", async () => {
    const problem = {
      operationId: "pop_1",
      sellerAccountId: "acct_1",
      recordId: "cfr_1",
      status: "ambiguous",
      since: "2026-12-14T12:00:00.000Z",
      problem: "outcome-unknown",
    };
    const settlePurchases = vi.fn(async () => ({
      checked: 3,
      finished: 2,
      waiting: 1,
      failed: 0,
      problems: [problem],
    }));
    const warn = vi.fn();
    const info = vi.fn();
    const [runner] = createFulfillmentChannelLabelPurchaseReconciliationRunners({
      services: { fulfillment: { channelFulfillment: { postage: { settlePurchases } } } },
      controlPlane,
      logger: { warn, info },
    } as unknown as Input);
    expect(runner!.name).toBe("fulfillment.channel-label-purchase-reconciliation");
    expect(await runner!.runOnce()).toMatchObject({ processed: 3 });
    expect(settlePurchases).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([
      [
        "A channel order label purchase needs attention.",
        { type: "fulfillment.channel-label-purchase-reconciliation", ...problem },
      ],
    ]);
    expect(info.mock.calls).toEqual([
      [
        "Channel order label purchases followed up.",
        {
          type: "fulfillment.channel-label-purchase-reconciliation",
          result: { checked: 3, finished: 2, waiting: 1, failed: 0 },
        },
      ],
    ]);
  });

  it("does not run where channel postage is not set up", () => {
    expect(
      createFulfillmentChannelLabelPurchaseReconciliationRunners({
        services: { fulfillment: {} },
        controlPlane,
        logger: { warn: vi.fn(), info: vi.fn() },
      } as unknown as Input),
    ).toEqual([]);
  });
});

describe("carrier event retry", () => {
  it("names each event that needs attention and reports the rest as counts", async () => {
    const problem = {
      providerEventId: "evt_1",
      eventKind: "tracking-status",
      lastTry: true,
      problem: "no-subject-found",
    };
    const counts = { checked: 3, settled: 1, waiting: 1, givenUp: 1, failed: 0 };
    const retryUnmatchedCarrierEvents = vi.fn(async () => ({ ...counts, problems: [problem] }));
    const warn = vi.fn();
    const info = vi.fn();
    const [runner] = createFulfillmentCarrierEventRetryRunners({
      services: { fulfillment: { shipments: { retryUnmatchedCarrierEvents } } },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { warn, info },
    } as unknown as Input);
    const type = "fulfillment.carrier-event-retry";
    expect(runner!.name).toBe(type);
    expect(await runner!.runOnce()).toMatchObject({ processed: 3 });
    expect(retryUnmatchedCarrierEvents).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([["A carrier event needs attention.", { type, ...problem }]]);
    expect(info.mock.calls).toEqual([["Carrier events without a shipment tried again.", { type, result: counts }]]);
  });
});

describe("postage operation reconciliation", () => {
  function pass(reconcile: () => Promise<unknown>) {
    const warn = vi.fn();
    const info = vi.fn();
    const [runner] = createFulfillmentPostageOperationReconciliationRunners({
      services: {
        fulfillment: {
          shipments: {
            listStalePostageOperationLocators: async () => [
              { operationId: "op_1", subjectId: "shp_1" },
              { operationId: "op_2", subjectId: "shp_2" },
            ],
            reconcilePostageOperationLocator: reconcile,
          },
        },
      },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { warn, info },
    } as unknown as Input);
    return { runner: runner!, warn, info };
  }

  it("fails when it could settle none", async () => {
    const reconcile = vi.fn().mockRejectedValue(new Error("connection lost"));
    const { runner, warn } = pass(reconcile);
    await expect(runner.runOnce()).rejects.toThrow("connection lost");
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ detail: "Error" }));
  });

  it("settles the operations after one it cannot settle", async () => {
    const reconcile = vi
      .fn()
      .mockRejectedValueOnce(new FulfillmentDomainError("Only shipments awaiting a label can attach one."))
      .mockResolvedValue({ outcome: "effect-applied" });
    const { runner, warn, info } = pass(reconcile);
    expect(await runner.runOnce()).toMatchObject({ processed: 2 });
    expect(reconcile).toHaveBeenCalledTimes(2);
    const type = "fulfillment.postage-operation-reconciliation";
    expect(warn).toHaveBeenCalledExactlyOnceWith("A stale postage operation was not reconciled.", {
      type,
      operationId: "op_1",
      shipmentId: "shp_1",
      detail: "Only shipments awaiting a label can attach one.",
    });
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      type,
      checked: 2,
      failed: 1,
      quarantined: 0,
      closed: 0,
    });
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

describe("return shipment passes", () => {
  it.each([
    [
      "deadline sweep",
      createFulfillmentReturnShipmentDeadlineSweepRunners,
      "fulfillment.return-shipment-deadline-sweep",
      "A lapsed return shipment was not expired.",
    ],
    [
      "purchase reconciliation",
      createFulfillmentReturnLabelPurchaseReconciliationRunners,
      "fulfillment.return-label-purchase-reconciliation",
      "A return label purchase or refund was not settled.",
    ],
  ])("names each return shipment the %s left behind", async (_name, createRunners, type, message) => {
    const problem = { returnShipmentId: "rsh_1", detail: "Error" };
    const pass = async () => ({ checked: 3, problems: [problem] });
    const warn = vi.fn();
    const info = vi.fn();
    const [runner] = createRunners({
      services: {
        fulfillment: {
          returnShipments: {
            sweepReturnShipmentDeadlines: pass,
            labelPurchase: { reconcileStaleReturnLabelPurchases: pass },
          },
        },
      },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { warn, info },
    } as unknown as Input);
    expect(await runner!.runOnce()).toMatchObject({ processed: 3 });
    expect(warn).toHaveBeenCalledExactlyOnceWith(message, { type, ...problem });
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.any(String), { type, result: { checked: 3 } });
  });
});
