import type { SupportRequestReturnDecidedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { SupportReturnRefundGateStatus } from "./common";
import type { SupportRequestEvent } from "./domain";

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
   * The most the buyer can receive. Always null for now, which means unknown: what an order can
   * still refund is not read here yet. Fill it in before anything records a decision.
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
 * The seller's objection to a returned item and support's decision on it, from the case's own events. The
 * case page does not keep either text. `party` is the account that reads it, or null for support. Null when
 * the case does not exist or is not the party's.
 */
export function projectReturnDecision(
  events: readonly SupportRequestEvent[],
  party: string | null,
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
    maximumRefundAmount: null,
  };
}
