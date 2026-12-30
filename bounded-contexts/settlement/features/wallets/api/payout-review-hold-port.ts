import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { OperatorAccountRefusal } from "./operator-accounts";
import type { PayoutReviewHoldServices } from "./payout-review-hold-runtime";

type PayoutReviewHoldWriter = Pick<PayoutReviewHoldServices, "place">;

export function createMountedSettlementPayoutReviewHoldPort(resolveServices: () => unknown) {
  return createSettlementPayoutReviewHoldPort(() => {
    const services = resolveServices();
    if (!services || typeof services !== "object" || !("payoutReviewHold" in services)) return undefined;
    const holds = services.payoutReviewHold;
    return isPayoutReviewHoldWriter(holds) ? holds : undefined;
  });
}

function isPayoutReviewHoldWriter(value: unknown): value is PayoutReviewHoldWriter {
  return !!value && typeof value === "object" && "place" in value && typeof value.place === "function";
}

/**
 * Settlement's side of Platform Operations' `payoutReviewHoldCrossContext` host port: the risk-alert
 * action places a `risk-alert` hold through this function, and Settlement re-checks the operator's
 * `payout-review-holds.manage` grant itself rather than trusting the calling context. An operator who
 * belongs to the account, or whose accounts cannot be told, is answered as refused with no hold placed.
 */
export function createSettlementPayoutReviewHoldPort(resolveHolds: () => PayoutReviewHoldWriter | undefined) {
  return {
    placeRiskAlertHold: async (
      input: Readonly<{
        accountId: string;
        reason: string;
        sourceReference: string;
        actorPermissions: readonly string[];
      }>,
      context: EventStoreContext,
    ) => {
      const holds = resolveHolds();
      if (!holds) throw new Error("Settlement services are not composed on this host.");
      try {
        return await holds.place(
          {
            accountId: input.accountId as AccountId,
            reason: input.reason,
            source: "risk-alert",
            sourceReference: input.sourceReference,
            actorPermissions: input.actorPermissions,
          },
          context,
        );
      } catch (error) {
        if (error instanceof OperatorAccountRefusal) return { outcome: "refused" as const, reason: error.reason };
        throw error;
      }
    },
  };
}
