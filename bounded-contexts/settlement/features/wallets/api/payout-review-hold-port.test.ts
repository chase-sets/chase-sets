import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createMountedSettlementPayoutReviewHoldPort,
  createSettlementPayoutReviewHoldPort,
} from "./payout-review-hold-port";
import { createPayoutReviewHoldRuntime } from "./payout-review-hold-runtime";

const operatorContext: EventStoreContext = {
  tenantId: "tnt_synthetic" as never,
  audit: { performedByUserId: "usr_synthetic_operator" as never, forAccountId: "acc_synthetic_operator" as never },
};
const input = {
  accountId: "acc_synthetic_seller",
  reason: "Risk alert alert_synthetic",
  sourceReference: "alert_synthetic",
};

describe("Settlement payout review hold port", () => {
  it("re-checks the operator permission before placing a risk-alert hold", async () => {
    const store = createInMemoryEventStore();
    let accounts = ["acc_synthetic_operator"];
    const holds = createPayoutReviewHoldRuntime({
      eventStore: store.eventStore,
      operatorAccounts: { listAccountIdsForUser: async () => accounts },
    });
    const port = createMountedSettlementPayoutReviewHoldPort(() => ({ payoutReviewHold: holds }));

    for (const actorPermissions of [[], ["reported-content.view"], ["payouts.platform.view"]]) {
      await expect(port.placeRiskAlertHold({ ...input, actorPermissions }, operatorContext)).rejects.toThrow(
        "Payout review hold permission is required.",
      );
    }
    const allowed = { ...input, actorPermissions: ["payout-review-holds.manage"] };
    accounts = ["acc_synthetic_operator", "acc_synthetic_seller"];
    await expect(port.placeRiskAlertHold(allowed, operatorContext)).resolves.toEqual({
      outcome: "refused",
      reason: "own-account",
    });
    accounts = [];
    await expect(port.placeRiskAlertHold(allowed, operatorContext)).resolves.toEqual({
      outcome: "refused",
      reason: "accounts-unread",
    });
    expect(store.readAllEvents()).toEqual([]);

    accounts = ["acc_synthetic_operator"];
    await expect(
      port.placeRiskAlertHold(
        { ...input, actorPermissions: ["reported-content.view", "payout-review-holds.manage"] },
        operatorContext,
      ),
    ).resolves.toEqual({ outcome: "placed", version: 1 });
    expect(store.readAllEvents().map((event) => [event.eventType, event.payload, event.performedByUserId])).toEqual([
      [
        "settlement.payout-review-hold.placed",
        {
          factSchemaVersion: 1,
          accountId: "acc_synthetic_seller",
          reason: "Risk alert alert_synthetic",
          source: "risk-alert",
          sourceReference: "alert_synthetic",
        },
        "usr_synthetic_operator",
      ],
    ]);
  });

  it("refuses when Settlement is not composed on the host", async () => {
    const port = createSettlementPayoutReviewHoldPort(() => undefined);
    await expect(
      port.placeRiskAlertHold({ ...input, actorPermissions: ["payout-review-holds.manage"] }, operatorContext),
    ).rejects.toThrow("Settlement services are not composed on this host.");
  });

  it("resolves the mounted capability at each use and preserves its method receiver", async () => {
    let services: unknown;
    let reads = 0;
    const writes: string[] = [];
    const port = createMountedSettlementPayoutReviewHoldPort(() => {
      reads += 1;
      return services;
    });
    const request = { ...input, actorPermissions: ["payout-review-holds.manage"] };
    expect(reads).toBe(0);

    await expect(port.placeRiskAlertHold(request, operatorContext)).rejects.toThrow(
      "Settlement services are not composed on this host.",
    );
    services = {
      payoutReviewHold: {
        label: "mounted",
        async place() {
          writes.push(this.label);
          return { outcome: "placed", version: 1 };
        },
      },
    };
    await expect(port.placeRiskAlertHold(request, operatorContext)).resolves.toEqual({ outcome: "placed", version: 1 });
    services = { payoutReviewHold: { place: false } };
    await expect(port.placeRiskAlertHold(request, operatorContext)).rejects.toThrow(
      "Settlement services are not composed on this host.",
    );
    expect(reads).toBe(3);
    expect(writes).toEqual(["mounted"]);
  });
});
