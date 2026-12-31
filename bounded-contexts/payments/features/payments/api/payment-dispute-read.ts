import type { PaymentDispute } from "../domain/domain";

/** How the disputes of a payment stand, in the words the order reads use too. */
export type PaymentDisputeAnswer = Readonly<{
  /**
   * Null when the payment was never disputed. A dispute the bank withdraws counts as won. A bank's question before a
   * dispute reads as open here; only the order read tells the two apart.
   */
  dispute_state: "open" | "won" | "lost" | null;
  /** When the last dispute ended. Null while one is open. */
  dispute_ended_at: string | null;
}>;

/** With several disputes, an open one comes first and then a lost one. */
export function paymentDisputeAnswer(disputes: readonly PaymentDispute[]): PaymentDisputeAnswer {
  if (disputes.length === 0) return { dispute_state: null, dispute_ended_at: null };
  const states = disputes.map(({ lifecycleState }) => lifecycleState);
  if (!states.every((state) => state === "won" || state === "lost"))
    return { dispute_state: "open", dispute_ended_at: null };
  const last = disputes.reduce((latest, dispute) =>
    Date.parse(dispute.reportedAt) > Date.parse(latest.reportedAt) ? dispute : latest,
  );
  return { dispute_state: states.includes("lost") ? "lost" : "won", dispute_ended_at: last.reportedAt };
}
