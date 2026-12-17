import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import type { RepricingPolicyListingTrace } from "../domain/fact";
import type { RepricingActivityRow } from "./activity";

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

/**
 * Names the threshold a snapped price sits one cent under, so the seller can read what happened
 * after it. A kept or floor decision stayed at or above the threshold and names none.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12498
 */
export function withShippingThreshold(
  sales: NonNullable<RepricingActivityRow["shippingThresholdSales"]>,
): NonNullable<RepricingActivityRow["shippingThresholdSales"]> {
  return {
    ...sales,
    thresholdAmount: sales.decision === "snapped" ? centsToMoneyAmount(moneyToCents(sales.priceAmount) + 1n) : null,
  };
}
