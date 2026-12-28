import { trySignedMoneyToCents } from "@chase-sets/primitives/money";

export const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function cents(value: unknown): number | null {
  const { currency, value: amount } = fields(value);
  const read = currency === "USD" && typeof amount === "string" ? trySignedMoneyToCents(amount) : null;
  return read === null ? null : Number(read);
}
/** An amount eBay leaves out when there is none. */
export const optional = (value: unknown) => (value === undefined || value === null ? 0 : cents(value));

export function sum(amounts: readonly (number | null)[]): number | null {
  return amounts.reduce<number | null>(
    (total, amount) => (total === null || amount === null ? null : total + amount),
    0,
  );
}

export type Refund = Readonly<{
  id: unknown;
  reference: unknown;
  amount: number | null;
  failed: boolean;
  /** Whether the buyer has it, or null when this entry does not say. */
  issued: boolean | null;
}>;

/** eBay gives a refund on an order a status. On a line it only adds a date, once the refund is issued. */
function issuedOf({ refundStatus, refundDate }: Record<string, unknown>): boolean | null {
  if (refundStatus !== undefined && refundStatus !== null) return refundStatus === "REFUNDED";
  return typeof refundDate === "string" && Number.isFinite(Date.parse(refundDate)) ? true : null;
}

/** The refunds in one of eBay's lists, or null when it is not a list. */
export function refundsIn(list: unknown): readonly Refund[] | null {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) return null;
  return list.map(fields).map((refund) => {
    const amount = cents(refund.amount);
    return {
      id: refund.refundId,
      reference: refund.refundReferenceId,
      amount: amount === null ? null : Math.abs(amount),
      failed: refund.refundStatus === "FAILED",
      issued: issuedOf(refund),
    };
  });
}

/** Whether two entries are one refund, or null when eBay gives them no names that can be compared. */
export function sameRefund(one: Refund, other: Refund): boolean | null {
  if (one.id && other.id) return one.id === other.id;
  return one.reference && other.reference ? one.reference === other.reference : null;
}

/**
 * Whether the buyer got back all this line cost. eBay says so only of a whole order. Of a line it
 * gives amounts, never whether anything came back, so a refund in part does not count, and neither
 * does one that names no line. Delivery may stay paid, as it often does for a return. A refund no
 * larger than the delivery may be for the delivery alone, so it does not count either. A refund counts
 * only once eBay says it was issued: until then it may still fail, and the card is still to be sent.
 */
export function ebayLineRefunded(order: Record<string, unknown>, line: Record<string, unknown>): boolean {
  if (order.orderPaymentStatus === "FULLY_REFUNDED") return true;
  const whole = refundsIn(fields(order.paymentSummary).refunds);
  const parts = refundsIn(line.refunds);
  if (!whole || !parts?.length) return false;
  const issued = parts.filter((part) => {
    // The order's own list may name the same refund, and can then say more of it.
    if (whole.some((refund) => !refund.issued && sameRefund(refund, part) !== false)) return false;
    return part.issued ?? whole.some((refund) => sameRefund(refund, part));
  });
  const refund = sum(issued.map((part) => part.amount));
  const price = cents(line.discountedLineItemCost ?? line.lineItemCost);
  const { deliveryCost, deliveryDiscount } = fields(order.pricingSummary);
  const discount = optional(deliveryDiscount);
  const delivery = sum([optional(deliveryCost), discount === null ? null : -Math.abs(discount)]);
  return refund !== null && price !== null && delivery !== null && refund >= price && refund > delivery;
}
