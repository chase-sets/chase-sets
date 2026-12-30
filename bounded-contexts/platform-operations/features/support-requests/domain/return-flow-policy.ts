import { compareMoneyAmounts } from "@chase-sets/primitives/money";

export const returnFlowPolicy = {
  highValueReviewThresholdAmount: "250.00",
  sellerConditionAttestationHours: 72,
  /**
   * Once a `return-for-refund` resolution's returned item is delivered back,
   * the seller has this long to dispute its condition before the refund
   * auto-releases on silence.
   */
  returnRefundInspectionWindowHours: 120,
  /**
   * The window runs from the carrier's delivery time. A delivery that becomes
   * known later than this after it happened starts the window when it is
   * recorded, because the seller is only told then.
   */
  returnDeliveryLateAfterHours: 24,
} as const;

export function isHighValueReturnAmount(orderTotalAmount: string | null) {
  return (
    orderTotalAmount !== null &&
    compareMoneyAmounts(orderTotalAmount, returnFlowPolicy.highValueReviewThresholdAmount) >= 0
  );
}
