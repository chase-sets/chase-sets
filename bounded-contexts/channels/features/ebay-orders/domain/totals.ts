import type { EbayOrderLine } from "./orders";
import { cents, fields, optional, refundsIn, sameRefund, sum, type Refund } from "./refunds";

/** What eBay says a whole order came to, in US cents, without anything about the buyer. */
export type EbayOrderTotals = Readonly<{
  /** What the buyer paid without tax. Null until eBay reports a payment and amounts that add up. */
  gross: number | null;
  /** The fees eBay reports on the order. Null until it does. */
  fees: number | null;
  /** Null when eBay's refunds cannot be read, or cannot be told apart. */
  refund: number | null;
  /** Units on every line, also those that sold stock kept elsewhere. Null when a line's count cannot be read. */
  quantity: number | null;
}>;

export type EbayReadOrder = Readonly<{ orderId: string; totals: EbayOrderTotals; lines: readonly EbayOrderLine[] }>;

const items = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/**
 * Items and delivery after discounts. eBay's total can hold tax or leave it out, so it is only used to
 * check that the parts were read right.
 */
function grossOf(order: Record<string, unknown>): number | null {
  const price = fields(order.pricingSummary);
  const less = (value: unknown) => {
    const amount = optional(value);
    return amount === null ? null : -Math.abs(amount);
  };
  const gross = sum([
    cents(price.priceSubtotal),
    less(price.priceDiscount),
    optional(price.deliveryCost),
    less(price.deliveryDiscount),
    optional(price.adjustment),
  ]);
  const total = cents(price.total);
  const tax = optional(price.tax);
  return gross !== null && tax !== null && (total === gross || total === gross + tax) ? gross : null;
}

/**
 * eBay lists a refund on the order, on the lines it was for, or on both, and only the order says that
 * one failed. Null when the two lists cannot be matched, so a refund is never left out or counted twice.
 */
function refundOf(order: Record<string, unknown>): number | null {
  const whole = refundsIn(fields(order.paymentSummary).refunds);
  if (!whole) return null;
  const parts: Refund[] = [];
  for (const line of items(order.lineItems)) {
    const found = refundsIn(fields(line).refunds);
    if (!found) return null;
    parts.push(...found);
  }
  const repeated = new Set<Refund>();
  for (const refund of whole) {
    if (parts.some((part) => sameRefund(refund, part) === null)) return null;
    const same = parts.filter((part) => sameRefund(refund, part));
    for (const part of same) repeated.add(part);
    // One refund can be split over lines, and can also return delivery, which no line names.
    const split = sum(same.map((part) => part.amount));
    if (!refund.failed && (refund.amount === null || split === null || split > refund.amount)) return null;
  }
  const refund = sum(
    [...whole, ...parts.filter((part) => !repeated.has(part))]
      .filter((counted) => !counted.failed)
      .map((counted) => counted.amount),
  );
  const expected = order.orderPaymentStatus === "FULLY_REFUNDED" || order.orderPaymentStatus === "PARTIALLY_REFUNDED";
  return expected && refund === 0 ? null : refund;
}

/** Never fails the read: an amount that cannot be read is only unknown. */
export function readEbayOrderTotals(
  order: Record<string, unknown>,
  lines: readonly Readonly<{ quantity: number | null }>[],
): EbayOrderTotals {
  const paid = order.orderPaymentStatus !== "PENDING" && order.orderPaymentStatus !== "FAILED";
  return {
    gross: paid ? grossOf(order) : null,
    fees: cents(order.totalMarketplaceFee),
    refund: refundOf(order),
    quantity: sum(lines.map((line) => line.quantity)),
  };
}
