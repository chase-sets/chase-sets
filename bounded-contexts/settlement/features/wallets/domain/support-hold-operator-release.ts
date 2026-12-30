import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import { assert } from "../../../support/runtime-support/common";

export const SUPPORT_HOLD_RELEASE_REASON_MAX_LENGTH = 500;

/** A hold on one sale's funds, as `settlement_support_holds` states it. */
export type SupportHoldStanding = Readonly<{ flowType: string; status: string; active: boolean }>;

/**
 * Why an operator may not end this hold, or null when they may.
 *
 * An operator ends only what nothing else will end: a fraud warning, a lost dispute and a support
 * request that closed with a refund still outstanding. A dispute or a request that is still running
 * decides its own hold. A processor review is refused too: its row reads `opened` both while the
 * review runs and after it closed without an approval, so it cannot show which of the two it is.
 */
export function operatorReleaseRefusal(hold: SupportHoldStanding): "not-held" | "in-progress" | null {
  if (!hold.active) return "not-held";
  switch (hold.flowType) {
    case "stripe-early-fraud-warning":
      return null;
    case "stripe-chargeback":
      return hold.status === "lost" ? null : "in-progress";
    case "stripe-radar-review":
      return "in-progress";
    default:
      return hold.status === "closed" ? null : "in-progress";
  }
}

export type SupportHoldOperatorReleaseState = Readonly<{
  /** The furthest version of the hold an operator has ended. */
  releasedHoldVersion: number | null;
}>;

export const initialSupportHoldOperatorReleaseState: SupportHoldOperatorReleaseState = { releasedHoldVersion: null };

export type ReleaseSupportHoldCommand = Readonly<{
  type: "ReleaseSupportHold";
  supportRequestId: string;
  /** The version of the hold the operator saw. The release ends that version and no later one. */
  holdVersion: number;
  orderId: string;
  sellerAccountId: string;
  flowType: string;
  holdStatus: string;
  reason: string;
  releasedAt: string;
}>;

export type SupportHoldOperatorReleaseRecordedPayload = Omit<ReleaseSupportHoldCommand, "type">;

export type SupportHoldOperatorReleaseEvent = DomainEvent<
  "settlement.support-hold-operator-release.recorded",
  SupportHoldOperatorReleaseRecordedPayload
>;

/** The stated reason, trimmed. An operator's release is refused without one that can be kept. */
export function normalizeSupportHoldReleaseReason(reason: unknown): string {
  const stated = typeof reason === "string" ? reason.trim() : "";
  assert(stated.length > 0, "A reason is required to release a hold.");
  assert(
    stated.length <= SUPPORT_HOLD_RELEASE_REASON_MAX_LENGTH,
    `A release reason must be at most ${SUPPORT_HOLD_RELEASE_REASON_MAX_LENGTH} characters.`,
  );
  return stated;
}

export const decideSupportHoldOperatorRelease: AggregateDecider<
  SupportHoldOperatorReleaseState,
  ReleaseSupportHoldCommand,
  SupportHoldOperatorReleaseEvent
> = (state, { type: _type, ...release }) => {
  const reason = normalizeSupportHoldReleaseReason(release.reason);
  if (state.releasedHoldVersion !== null && release.holdVersion <= state.releasedHoldVersion) return [];
  return [{ type: "settlement.support-hold-operator-release.recorded", data: { ...release, reason } }];
};

export const evolveSupportHoldOperatorRelease: AggregateEvolver<
  SupportHoldOperatorReleaseState,
  SupportHoldOperatorReleaseEvent
> = (_state, event) => ({ releasedHoldVersion: event.data.holdVersion });

export function supportHoldOperatorReleaseStreamId(supportRequestId: string): string {
  return `settlement.support-hold-operator-release-${supportRequestId}`;
}
