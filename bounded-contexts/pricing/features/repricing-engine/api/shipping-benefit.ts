import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import type { RepricingPolicyListingTrace } from "../domain/fact";

// A winning candidate can still be skipped (for example when the daily
// budget is exhausted). Only describe prices that actually won the round.
export function withShippingBenefit(trace: RepricingPolicyListingTrace) {
  const snap = trace.shippingThresholdSnap;
  if (
    !snap ||
    snap.outcome !== "snapped" ||
    !snap.policy ||
    !snap.candidate ||
    trace.targetPriceAmount !== snap.candidatePriceAmount ||
    !(
      trace.outcome === "changed" ||
      (trace.skipReason === "within-tolerance" && trace.currentPriceAmount === snap.candidatePriceAmount)
    )
  )
    return trace;
  const gain = snap.candidate.discountedNet - snap.policy.discountedNet;
  if (!Number.isFinite(gain) || gain <= 0) return trace;
  const faster = snap.candidate.medianSellDays < snap.policy.medianSellDays;
  const lowerShipping = snap.candidate.expectedCost < snap.policy.expectedCost;
  return {
    ...trace,
    shippingBenefit: {
      reason: faster ? (lowerShipping ? "both" : "faster-sale") : "shipping",
      threshold: centsToMoneyAmount(moneyToCents(snap.candidatePriceAmount) + 1n),
      estimatedGain: gain < 0.01 ? null : centsToMoneyAmount(Math.round(gain * 100)),
    },
  };
}
