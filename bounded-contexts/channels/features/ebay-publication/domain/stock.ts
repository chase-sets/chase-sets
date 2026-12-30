const day = 86_400_000;
export const ebayStockChecks = {
  /** Sales eBay counts but no order explains are accepted as settled after this long. */
  unexplainedForMs: 7 * day,
  /** While a sale is still unread, the listing is compared again this often. */
  recheckMs: day / 4,
  /** A change eBay refused is tried again after this long, unless something newer is waiting. */
  retryRefusedMs: day / 4,
  /** How long after its stock ran out a listing eBay keeps up is still tried again in every pass. */
  stockGoneMarginMs: 10 * 60_000,
  /** Sales older than `carryUpToDays`, which no order read looks at again, are carried forward about once a month. */
  carryAfterDays: 150,
  carryUpToDays: 120,
} as const;

export type EbaySalesLedger = Readonly<{
  /** The part of eBay's sold count that needs no order, such as sales before Chase Sets managed the listing. */
  base: number;
  /** Units of read orders Inventory or the seller already took out of stock. */
  counted: number;
  /** Units of read orders that are still in Chase Sets' stock count. */
  open: number;
  unexplained: Readonly<{ quantity: number; since: Date }> | null;
}>;

/**
 * eBay lowers its own quantity the moment something sells, before Chase Sets has read the order.
 * `unread` is how many of those units Chase Sets' own count still includes, so they are never
 * offered a second time.
 */
export function weighEbaySales(ledger: EbaySalesLedger, sold: number | null, now: Date) {
  const { counted, open } = ledger;
  let { base } = ledger;
  // eBay stopped reporting a count it had before, so nothing says whether something just sold.
  if (sold === null && base + counted > 0) return { ledger, unread: open, known: false };
  let quantity = Math.max(0, (sold ?? 0) - base - counted - open);
  let unexplained: EbaySalesLedger["unexplained"] = quantity
    ? {
        quantity: Math.min(quantity, ledger.unexplained?.quantity ?? quantity),
        since: ledger.unexplained?.since ?? now,
      }
    : null;
  if (unexplained && now.getTime() - unexplained.since.getTime() >= ebayStockChecks.unexplainedForMs) {
    base += unexplained.quantity;
    quantity -= unexplained.quantity;
    unexplained = quantity ? { quantity, since: now } : null;
  }
  return { ledger: { ...ledger, base, unexplained }, unread: open + quantity, known: true };
}

/**
 * The quantity eBay should show. Taking a listing off sale is left to the delist that follows. When eBay does not say
 * what it shows now, `available` is null and the listing gets what Chase Sets can sell, which may be none.
 */
export function ebayQuantityToShow(
  input: Readonly<{ wanted: number; available: number | null; unread: number; known: boolean }>,
): number {
  const quantity = Math.max(0, input.wanted - input.unread);
  if (input.available === null) return quantity;
  if (!input.known && quantity > input.available) return input.available;
  return quantity || Math.min(input.available, 1);
}
