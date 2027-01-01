import { describe, expect, it } from "vitest";
import type { PaymentDispute } from "../domain/domain";
import { paymentDisputeAnswer } from "./payment-dispute-read";

const dispute = (lifecycleState: PaymentDispute["lifecycleState"], day: number): PaymentDispute => ({
  providerDisputeId: `dp_${lifecycleState}_${day}`,
  lifecycleState,
  isInquiry: false,
  beganAsInquiry: false,
  amount: "10.00",
  reportedAt: `2026-12-0${day}T00:00:00.000Z`,
});
const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;

describe("paymentDisputeAnswer", () => {
  it.each([
    { name: "never disputed", disputes: [], state: null, ended: null },
    { name: "opened", disputes: [dispute("created", 1)], state: "open", ended: null },
    { name: "evidence sent", disputes: [dispute("updated", 2)], state: "open", ended: null },
    { name: "won", disputes: [dispute("won", 3)], state: "won", ended: at(3) },
    { name: "lost", disputes: [dispute("lost", 3)], state: "lost", ended: at(3) },
    { name: "one lost, one open", disputes: [dispute("lost", 3), dispute("created", 1)], state: "open", ended: null },
    { name: "one lost, one won later", disputes: [dispute("lost", 3), dispute("won", 4)], state: "lost", ended: at(4) },
  ])("$name", ({ disputes, state, ended }) => {
    expect(paymentDisputeAnswer(disputes)).toEqual({ dispute_state: state, dispute_ended_at: ended });
  });
});
