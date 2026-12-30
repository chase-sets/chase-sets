import type { SupportRequestReturnDecidedPayload } from "@chase-sets/event-core/public-event-payloads";
import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import type { SupportReturnRefundGateStatus } from "./common";
import type { SupportRequestEvent } from "./domain";
import type { SupportOrderRefundBasis } from "./order-refund";

/** What the seller said about the item that came back. */
export type SupportReturnObjection = Readonly<{ reason: string; disputedAt: string }>;

/** What support decided about it, as the buyer and the seller read it. */
export type SupportReturnDecision = Readonly<
  Pick<SupportRequestReturnDecidedPayload, "outcome" | "refundAmount" | "reason" | "decidedAt">
>;

export type SupportPartyReturnDecisionView = Readonly<{
  objection: SupportReturnObjection | null;
  decision: SupportReturnDecision | null;
}>;

export type SupportOperationsReturnDecisionView = Readonly<{
  objection: SupportReturnObjection | null;
  decision: (SupportReturnDecision & Pick<SupportRequestReturnDecidedPayload, "decidedByAccountId">) | null;
  /**
   * The most the buyer can receive, which is what a full refund would pay now. Null when it is not known yet
   * and when no refund waits for the return.
   */
  maximumRefundAmount: string | null;
}>;

/** Where the refund stands once support has decided: on its way, or not coming. */
export function gateAfterReturnDecision(
  outcome: SupportRequestReturnDecidedPayload["outcome"],
): SupportReturnRefundGateStatus {
  return outcome === "none" ? "return-refund-declined" : "return-refund-released";
}

/**
 * What a full refund of the return would pay the buyer now: the amount the case was resolved with, or what is left
 * to refund on the order if that is less, without the return label the buyer pays for. The label is already off this
 * amount and is not taken off again. An order whose own events are too old to say what was paid has only the
 * resolution's amount. Payments checks both limits once more when it refunds.
 */
export function maximumReturnRefundAmount(
  resolvedAmount: string | null,
  basis: SupportOrderRefundBasis | null,
  buyerLabelCents: number,
): string | null {
  if (resolvedAmount === null && basis === null) return null;
  const limits: bigint[] = [];
  if (resolvedAmount !== null) limits.push(moneyToCents(resolvedAmount));
  if (basis !== null) limits.push(moneyToCents(basis.paidAmount) - moneyToCents(basis.refundedAmount));
  const cents = limits.reduce((least, limit) => (limit < least ? limit : least)) - BigInt(buyerLabelCents);
  return centsToMoneyAmount(cents > 0n ? cents : 0n);
}

/**
 * The seller's objection to a returned item and support's decision on it, from the case's own events. The
 * case page does not keep either text. `party` is the account that reads it, or null for support. Null when
 * the case does not exist or is not the party's. Only support reads the amount.
 */
export function projectReturnDecision(
  events: readonly SupportRequestEvent[],
  party: string | null,
  maximumRefundAmount: string | null = null,
): SupportPartyReturnDecisionView | SupportOperationsReturnDecisionView | null {
  let parties: readonly string[] | null = null;
  let objection: SupportReturnObjection | null = null;
  let decided: SupportRequestReturnDecidedPayload | null = null;
  for (const event of events) {
    if (event.type === "support.support-request.opened") {
      parties = [event.data.buyerAccountId, event.data.sellerAccountId];
    } else if (event.type === "support.support-request.return-condition-disputed") {
      objection = { reason: event.data.reason, disputedAt: event.data.disputedAt };
    } else if (event.type === "support.support-request.return-decided") {
      decided = event.data;
    }
  }
  if (!parties || (party !== null && !parties.includes(party))) return null;
  const decision: SupportReturnDecision | null = decided && {
    outcome: decided.outcome,
    refundAmount: decided.refundAmount,
    reason: decided.reason,
    decidedAt: decided.decidedAt,
  };
  if (party !== null) return { objection, decision };
  return {
    objection,
    decision: decided && decision && { ...decision, decidedByAccountId: decided.decidedByAccountId },
    maximumRefundAmount,
  };
}
