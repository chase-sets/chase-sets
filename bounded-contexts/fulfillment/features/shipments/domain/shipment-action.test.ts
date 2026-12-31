import { describe, expect, it } from "vitest";
import { FulfillmentDomainError, PaymentDisputedError, type ShipmentStatus } from "./common";
import {
  assertShipmentActionAllowed,
  executeShipmentAction,
  isShipmentActionAllowed,
  isTerminalShipmentStatus,
  resolveShipmentActionPlan,
  SHIPMENT_ACTION_NAMES,
  SHIPMENT_ACTION_RULES,
  type ShipmentActionName,
  type ShipmentLifecycleDispatcher,
} from "./shipment-action";

const ALL_STATUSES: readonly ShipmentStatus[] = [
  "awaiting-package",
  "packing",
  "awaiting-label",
  "label-attached",
  "cancelled",
  "dispatched",
  "delivered",
  "returned",
  "exception",
];

describe("shipment action legality", () => {
  it("permits an action exactly from the statuses named in its rule", () => {
    for (const action of SHIPMENT_ACTION_NAMES) {
      const rule = SHIPMENT_ACTION_RULES[action];
      for (const status of ALL_STATUSES) {
        const expected = rule.allowedFrom.includes(status);
        const labelStatus = rule.requiresLabelStatus ?? null;
        const conflicts =
          action === "cancel-shipment" ? [{ conflict_kind: "cancellation", origin: "order-cancelled" }] : [];
        expect(isShipmentActionAllowed(action, { status, labelStatus, conflicts })).toBe(expected);
      }
    }
  });

  it("rejects buying a label unless the shipment is awaiting one", () => {
    expect(isShipmentActionAllowed("buy-label", { status: "awaiting-label" })).toBe(true);
    expect(isShipmentActionAllowed("buy-label", { status: "packing" })).toBe(false);
    expect(isShipmentActionAllowed("buy-label", { status: "label-attached" })).toBe(false);
  });

  it("only voids a purchased label on a labeled shipment", () => {
    expect(isShipmentActionAllowed("void-label", { status: "label-attached", labelStatus: "purchased" })).toBe(true);
    expect(isShipmentActionAllowed("void-label", { status: "label-attached", labelStatus: "voided" })).toBe(false);
    expect(isShipmentActionAllowed("void-label", { status: "dispatched", labelStatus: "purchased" })).toBe(false);
  });

  it("allows cancellation only for a matching order-cancelled conflict", () => {
    const matching = [{ conflict_kind: "cancellation", origin: "order-cancelled" }];
    expect(isShipmentActionAllowed("cancel-shipment", { status: "packing", conflicts: matching })).toBe(true);
    expect(isShipmentActionAllowed("cancel-shipment", { status: "awaiting-label", conflicts: matching })).toBe(true);
    expect(
      isShipmentActionAllowed("cancel-shipment", {
        status: "packing",
        conflicts: [{ conflict_kind: "cancellation", origin: "payment-fraud-warning" }],
      }),
    ).toBe(false);
    expect(
      isShipmentActionAllowed("cancel-shipment", {
        status: "packing",
        conflicts: [{ conflict_kind: "destination-correction", origin: "order-cancelled" }],
      }),
    ).toBe(false);
    expect(isShipmentActionAllowed("cancel-shipment", { status: "packing", conflicts: [] })).toBe(false);
  });

  it("never allows a lifecycle action from a terminal status", () => {
    for (const status of ["delivered", "returned", "cancelled"] as const) {
      expect(isTerminalShipmentStatus(status)).toBe(true);
      for (const action of SHIPMENT_ACTION_NAMES) {
        expect(isShipmentActionAllowed(action, { status, labelStatus: "purchased" })).toBe(false);
      }
    }
  });

  it("asserts with a status-specific message on an illegal transition", () => {
    expect(() => assertShipmentActionAllowed("dispatch", { status: "awaiting-package" })).toThrow(
      FulfillmentDomainError,
    );
  });

  const refusal = (action: ShipmentActionName, input: Parameters<typeof assertShipmentActionAllowed>[1]) => {
    try {
      assertShipmentActionAllowed(action, input);
    } catch (error) {
      return (error as Error).message;
    }
    return null;
  };

  it("says in a plain sentence why an action is refused", () => {
    expect(refusal("cancel-shipment", { status: "cancelled" })).toBe(
      "This shipment can't be cancelled because it's already cancelled.",
    );
    expect(refusal("cancel-shipment", { status: "packing" })).toBe(
      "This shipment can't be cancelled because its order hasn't been cancelled.",
    );
    expect(refusal("cancel-shipment", { status: "awaiting-package" })).toBe(
      "This shipment can't be cancelled because its order hasn't been cancelled.",
    );
    expect(refusal("cancel-shipment", { status: "label-attached" })).toBe(
      "This shipment can't be cancelled because it already has a label.",
    );
    expect(refusal("dispatch", { status: "awaiting-package" })).toBe(
      "This shipment can't be marked shipped because packing hasn't started.",
    );
    expect(refusal("dispatch", { status: "dispatched" })).toBe(
      "This shipment can't be marked shipped because it already shipped.",
    );
    expect(refusal("record-delivery", { status: "label-attached" })).toBe(
      "This shipment can't be marked delivered because it hasn't shipped yet.",
    );
    expect(refusal("return", { status: "delivered" })).toBe(
      "This shipment can't be marked returned because it was already delivered.",
    );
    expect(refusal("buy-label", { status: "packing" })).toBe(
      "You can't buy a label for this shipment because it isn't packed yet.",
    );
    expect(refusal("void-label", { status: "awaiting-label" })).toBe(
      "You can't void this shipment's label because it has no label.",
    );
    expect(refusal("void-label", { status: "label-attached", labelStatus: "void-requested" })).toBe(
      "You can't void this shipment's label because its refund was already requested.",
    );
    expect(refusal("raise-exception", { status: "returned" })).toBe(
      "You can't report a problem with this shipment because it was already returned.",
    );
  });

  it("has a sentence without internal words for every refusal", () => {
    const labelStatuses = [
      null,
      "not-purchased",
      "purchased",
      "void-requested",
      "voided",
      "void-rejected",
      "purchase-error",
    ] as const;
    for (const action of SHIPMENT_ACTION_NAMES) {
      for (const status of ALL_STATUSES) {
        for (const labelStatus of labelStatuses) {
          const input = { status, labelStatus };
          const message = refusal(action, input);
          if (isShipmentActionAllowed(action, input)) {
            expect(message).toBeNull();
            continue;
          }
          expect(message).toMatch(/^(This shipment can't be|You can't) [^{}]+ because [^{}]+\.$/);
          expect(message).not.toMatch(/undefined|null|awaiting|-|conflict|exception/);
        }
      }
    }
  });
});

describe("context-aware action plan", () => {
  const cases: ReadonlyArray<Readonly<{ status: ShipmentStatus; primary: ShipmentActionName | null }>> = [
    { status: "awaiting-package", primary: "start-packing" },
    { status: "packing", primary: "complete-packing" },
    { status: "awaiting-label", primary: "buy-label" },
    { status: "label-attached", primary: "dispatch" },
    { status: "dispatched", primary: null },
    { status: "exception", primary: null },
    { status: "delivered", primary: null },
    { status: "returned", primary: null },
    { status: "cancelled", primary: null },
  ];

  it("surfaces the one next action for each live status", () => {
    for (const { status, primary } of cases) {
      expect(resolveShipmentActionPlan({ status }).primary).toBe(primary);
    }
  });

  it("discloses void and exception on a labeled shipment but keeps dispatch primary", () => {
    const plan = resolveShipmentActionPlan({ status: "label-attached", labelStatus: "purchased" });
    expect(plan.primary).toBe("dispatch");
    expect(plan.disclosed).toContain("void-label");
    expect(plan.disclosed).toContain("raise-exception");
    expect(plan.disclosed).not.toContain("dispatch");
  });

  it("plans the cancellation exit without skipping label voiding", () => {
    const conflicts = [{ conflict_kind: "cancellation", origin: "order-cancelled" }];
    expect(resolveShipmentActionPlan({ status: "packing", conflicts }).primary).toBe("cancel-shipment");
    expect(resolveShipmentActionPlan({ status: "awaiting-label", conflicts }).primary).toBe("cancel-shipment");
    const labeled = resolveShipmentActionPlan({ status: "label-attached", labelStatus: "purchased", conflicts });
    expect(labeled.primary).toBe("void-label");
    expect(labeled.disclosed).not.toContain("cancel-shipment");
  });

  it("offers deliver, return, and exception on a dispatched shipment", () => {
    const plan = resolveShipmentActionPlan({ status: "dispatched" });
    expect(plan.primary).toBeNull();
    expect(plan.disclosed).toEqual(["record-delivery", "return", "raise-exception"]);
  });

  it("keeps a disputed order here, with only the steps back left", () => {
    for (const paymentHold of ["open", "lost"] as const) {
      const steps = (status: ShipmentStatus) => {
        const { primary, disclosed } = resolveShipmentActionPlan({ status, labelStatus: "purchased", paymentHold });
        return [primary, ...disclosed];
      };
      expect(steps("awaiting-package")).toEqual([null, "raise-exception"]);
      expect(steps("packing")).toEqual([null, "raise-exception"]);
      expect(steps("awaiting-label")).toEqual([null, "raise-exception"]);
      expect(steps("label-attached")).toEqual([null, "void-label", "raise-exception"]);
      expect(steps("exception")).not.toContain("record-delivery");

      expect(() => assertShipmentActionAllowed("dispatch", { status: "label-attached", paymentHold })).toThrow(
        PaymentDisputedError,
      );
      // A step that is refused anyway keeps its own reason.
      expect(() => assertShipmentActionAllowed("dispatch", { status: "packing", paymentHold })).toThrow(
        "This shipment can't be marked shipped",
      );
    }
    const conflicts = [{ conflict_kind: "cancellation", origin: "order-cancelled" }];
    expect(resolveShipmentActionPlan({ status: "packing", conflicts, paymentHold: "open" }).primary).toBe(
      "cancel-shipment",
    );
  });

  it("marks terminal shipments with no actions", () => {
    const plan = resolveShipmentActionPlan({ status: "delivered" });
    expect(plan.terminal).toBe(true);
    expect(plan.primary).toBeNull();
    expect(plan.disclosed).toEqual([]);
  });
});

describe("transport-agnostic executor", () => {
  function fakeDispatcher(): { dispatcher: ShipmentLifecycleDispatcher; calls: Record<string, number> } {
    const calls: Record<string, number> = {};
    const result = { shipmentId: "shp_1", version: 3 };
    const track = (key: string) => async () => {
      calls[key] = (calls[key] ?? 0) + 1;
      return result;
    };
    return {
      calls,
      dispatcher: {
        startPacking: track("startPacking"),
        completePacking: track("completePacking"),
        cancelShipment: track("cancelShipment"),
        dispatch: track("dispatch"),
        recordDelivery: track("recordDelivery"),
        returnShipment: track("returnShipment"),
        raiseException: track("raiseException"),
      },
    };
  }

  it("dispatches the matching lifecycle command when the action is legal", async () => {
    const { dispatcher, calls } = fakeDispatcher();
    const result = await executeShipmentAction(dispatcher, {
      action: "dispatch",
      current: { status: "label-attached" },
    });
    expect(result).toEqual({ shipmentId: "shp_1", version: 3 });
    expect(calls.dispatch).toBe(1);
  });

  it("dispatches conflict-gated cancellation", async () => {
    const { dispatcher, calls } = fakeDispatcher();
    await executeShipmentAction(dispatcher, {
      action: "cancel-shipment",
      current: {
        status: "packing",
        conflicts: [{ conflict_kind: "cancellation", origin: "order-cancelled" }],
      },
    });
    expect(calls.cancelShipment).toBe(1);
  });

  it("rejects an illegal transition before touching the dispatcher", async () => {
    const { dispatcher, calls } = fakeDispatcher();
    await expect(
      executeShipmentAction(dispatcher, { action: "dispatch", current: { status: "awaiting-package" } }),
    ).rejects.toBeInstanceOf(FulfillmentDomainError);
    expect(calls.dispatch).toBeUndefined();
  });

  it("routes label actions to the dedicated postage path instead of the lifecycle executor", async () => {
    const { dispatcher } = fakeDispatcher();
    await expect(
      executeShipmentAction(dispatcher, { action: "buy-label", current: { status: "awaiting-label" } }),
    ).rejects.toThrow(/postage-label path/);
  });

  it("invokes the raise-exception command from a live in-transit shipment", async () => {
    const { dispatcher, calls } = fakeDispatcher();
    await executeShipmentAction(dispatcher, { action: "raise-exception", current: { status: "dispatched" } });
    expect(calls.raiseException).toBe(1);
  });
});
