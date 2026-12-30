import { describe, expect, it } from "vitest";
import {
  decideSupportHoldOperatorRelease,
  evolveSupportHoldOperatorRelease,
  initialSupportHoldOperatorReleaseState,
  operatorReleaseRefusal,
  type ReleaseSupportHoldCommand,
} from "./support-hold-operator-release";

const command: ReleaseSupportHoldCommand = {
  type: "ReleaseSupportHold",
  supportRequestId: "fraud_issfr_1_ord_1_acc_seller",
  holdVersion: 3,
  orderId: "ord_1",
  sellerAccountId: "acc_seller",
  flowType: "stripe-early-fraud-warning",
  holdStatus: "opened",
  reason: "  The buyer confirmed the purchase.  ",
  releasedAt: "2026-12-01T00:00:00.000Z",
};
const { type: _type, ...release } = command;
const recorded = {
  type: "settlement.support-hold-operator-release.recorded" as const,
  data: { ...release, reason: "The buyer confirmed the purchase." },
};

describe("operator release of a hold", () => {
  it.each([
    ["stripe-early-fraud-warning", "opened", null],
    ["stripe-chargeback", "lost", null],
    ["stripe-chargeback", "created", "in-progress"],
    ["stripe-chargeback", "updated", "in-progress"],
    ["stripe-radar-review", "opened", "in-progress"],
    ["item-not-received", "closed", null],
    ["item-not-received", "open", "in-progress"],
    ["item-not-received", "ready-for-support", "in-progress"],
    ["item-not-received", "resolved", "in-progress"],
  ])("judges an active %s hold that is %s", (flowType, status, refusal) => {
    expect(operatorReleaseRefusal({ flowType, status, active: true })).toBe(refusal);
    expect(operatorReleaseRefusal({ flowType, status, active: false })).toBe("not-held");
  });

  it("records what the operator saw and why, once for each version of the hold", () => {
    expect(decideSupportHoldOperatorRelease(initialSupportHoldOperatorReleaseState, command)).toEqual([recorded]);
    const released = evolveSupportHoldOperatorRelease(initialSupportHoldOperatorReleaseState, recorded);
    expect(decideSupportHoldOperatorRelease(released, command)).toEqual([]);
    expect(decideSupportHoldOperatorRelease(released, { ...command, holdVersion: 2 })).toEqual([]);
    expect(decideSupportHoldOperatorRelease(released, { ...command, holdVersion: 4 })).toHaveLength(1);
  });

  it.each(["", "   ", "x".repeat(501), undefined, 7])("refuses the reason %j, also for a repeat", (reason) => {
    for (const state of [initialSupportHoldOperatorReleaseState, { releasedHoldVersion: 3 }])
      expect(() => decideSupportHoldOperatorRelease(state, { ...command, reason: reason as string })).toThrow(/reason/);
  });
});
