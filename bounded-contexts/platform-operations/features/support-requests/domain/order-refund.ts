import { applyMoneyRatio, centsToMoneyAmount, moneyToCents, sumMoneyAmounts } from "@chase-sets/primitives/money";
import type { SupportFlowType } from "./common";

/** What the buyer paid for one order and what of it was refunded before, as Ordering and Payments recorded it. */
export type SupportOrderRefundBasis = Readonly<{
  lineIds: readonly string[];
  itemSubtotalAmount: string;
  salesTaxAmount: string;
  /** What the sales tax was worked out on. It includes shipping where shipping is taxed. */
  taxableAmount: string;
  /** Items, shipping, sales tax and the order's share of the checkout fee. */
  paidAmount: string;
  refundedAmount: string;
}>;

/**
 * What a full refund gives back. A problem with the whole order gives back everything paid for it, as a
 * cancellation does. A problem with some of its items, and a return because the buyer changed their mind, give
 * back those items and their sales tax. It is never more than what is left to refund on the order.
 */
export function fullSupportRefundAmount(
  basis: SupportOrderRefundBasis,
  flowType: SupportFlowType,
  lineItems: readonly Readonly<{ lineId: string; amount: string }>[],
): string {
  const leftCents = moneyToCents(basis.paidAmount) - moneyToCents(basis.refundedAmount);
  const left = leftCents > 0n ? leftCents : 0n;
  const chosen = new Set(lineItems.map((line) => line.lineId));
  const wholeOrder = lineItems.length === 0 || basis.lineIds.every((lineId) => chosen.has(lineId));
  if (wholeOrder && flowType !== "return-request") return centsToMoneyAmount(left);

  const items = moneyToCents(
    lineItems.length === 0 ? basis.itemSubtotalAmount : sumMoneyAmounts(lineItems.map((line) => line.amount)),
  );
  // Orders priced without a recorded taxable amount were taxed on their items.
  const taxed = [moneyToCents(basis.taxableAmount), moneyToCents(basis.itemSubtotalAmount), items].reduce(
    (most, amount) => (amount > most ? amount : most),
  );
  const tax = taxed === 0n ? 0n : moneyToCents(applyMoneyRatio(basis.salesTaxAmount, items, taxed, "nearest"));
  return centsToMoneyAmount(items + tax < left ? items + tax : left);
}
