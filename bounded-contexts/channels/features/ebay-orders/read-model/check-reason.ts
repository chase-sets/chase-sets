/** Why a seller should look at an eBay order line. */
export type EbayOrderCheckReason = "unmapped" | "refused" | "in-check" | "cancelled" | "refunded" | "quantity-changed";

// A refunded order that is cancelled later keeps its first question.
// NULL when Chase Sets still handles the line, or the seller already answered it.
export const ebayOrderCheckReasonSql = (line: string) => `CASE
  WHEN ${line}.checked_at IS NOT NULL THEN NULL
  WHEN ${line}.state IN ('unmapped','refused','in-check') THEN ${line}.state
  WHEN ${line}.state='recorded' AND ${line}.detail='refunded' THEN 'refunded'
  WHEN ${line}.state='recorded' AND ${line}.cancelled THEN 'cancelled'
  WHEN ${line}.state='recorded' AND ${line}.detail='quantity-changed' THEN 'quantity-changed' END`;
