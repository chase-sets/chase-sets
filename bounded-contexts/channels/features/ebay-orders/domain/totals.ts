import { trySignedMoneyToCents } from "@chase-sets/primitives/money";

/** What eBay says a whole order came to, in US cents, without anything about the buyer. */
export type EbayOrderTotals = Readonly<{
  /** What the buyer paid without tax. Null until eBay reports a payment and amounts that add up. */
  gross: number | null;
  /** What eBay takes for the order. Null until eBay says. */
  fees: number | null;
  refund: number;
  quantity: number;
  /** Every line of the order, also those that sold stock kept elsewhere. */
  lineCount: number;
}>;

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const items = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function cents(value: unknown): number | null {
  const { currency, value: amount } = fields(value);
  const read = currency === "USD" && typeof amount === "string" ? trySignedMoneyToCents(amount) : null;
  return read === null ? null : Number(read);
}
/** An amount eBay leaves out when there is none. */
const optional = (value: unknown) => (value === undefined || value === null ? 0 : cents(value));

function sum(amounts: readonly (number | null)[]): number | null {
  return amounts.reduce<number | null>(
    (total, amount) => (total === null || amount === null ? null : total + amount),
    0,
  );
}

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

/** Refunds are listed on the order, on its lines, or on both. */
function refundOf(order: Record<string, unknown>): number | null {
  const given = (refunds: unknown) =>
    sum(
      items(refunds)
        .map(fields)
        .filter((refund) => refund.refundStatus !== "FAILED")
        .map((refund) => cents(refund.amount)),
    );
  const whole = given(fields(order.paymentSummary).refunds);
  const lines = sum(items(order.lineItems).map((line) => given(fields(line).refunds)));
  if (whole === null || lines === null) return null;
  const refund = Math.max(Math.abs(whole), Math.abs(lines));
  const expected = order.orderPaymentStatus === "FULLY_REFUNDED" || order.orderPaymentStatus === "PARTIALLY_REFUNDED";
  return expected && refund === 0 ? null : refund;
}

/** Never fails the read: an amount that cannot be read is only unknown. */
export function readEbayOrderTotals(
  order: Record<string, unknown>,
  lines: readonly Readonly<{ quantity: number | null }>[],
): EbayOrderTotals {
  const paid = order.orderPaymentStatus !== "PENDING" && order.orderPaymentStatus !== "FAILED";
  const refund = refundOf(order);
  return {
    gross: paid && refund !== null ? grossOf(order) : null,
    fees: cents(order.totalMarketplaceFee),
    refund: refund ?? 0,
    quantity: lines.reduce((count, line) => count + (line.quantity ?? 0), 0),
    lineCount: lines.length,
  };
}
