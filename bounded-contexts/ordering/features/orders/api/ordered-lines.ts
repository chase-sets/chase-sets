/** A line a checkout asked for, with the key Checkout knows it by. */
export type AskedCheckoutLine = Readonly<{
  lineKey: string;
  productId: string;
  /** The listing the buyer chose; null when any listing of the product will do. */
  listingId: string | null;
  quantity: number;
}>;

/** How many copies of an asked line the orders hold. */
export type OrderedCheckoutLine = Readonly<{ lineKey: string; quantity: number }>;

type OrderedLine = Readonly<{ listingId: string; productId: string; quantity: number }>;

/**
 * The asked lines the orders hold, with their copies, in the order they were asked for. It can be fewer copies than were
 * asked: a line that takes any listing can be split over sellers, and one of them can have no room for another order.
 */
export function orderedCheckoutLines(
  asked: readonly AskedCheckoutLine[],
  ordered: readonly OrderedLine[],
): OrderedCheckoutLine[] {
  const byListing = new Map<string, number>();
  for (const { listingId, quantity } of ordered) byListing.set(listingId, (byListing.get(listingId) ?? 0) + quantity);
  const held = new Map<AskedCheckoutLine, number>();
  const give = <Key>(line: AskedCheckoutLine, copies: Map<Key, number>, key: Key) => {
    const left = copies.get(key) ?? 0;
    const quantity = Math.min(left, line.quantity);
    copies.set(key, left - quantity);
    if (quantity > 0) held.set(line, quantity);
  };
  // Lines that name a listing take their copies first; what is left covers the lines that take any listing.
  for (const line of asked) if (line.listingId !== null) give(line, byListing, line.listingId);
  const byProduct = new Map<string, number>();
  const productOf = new Map(ordered.map(({ listingId, productId }) => [listingId, productId]));
  for (const [listingId, quantity] of byListing) {
    const productId = productOf.get(listingId);
    if (productId !== undefined) byProduct.set(productId, (byProduct.get(productId) ?? 0) + quantity);
  }
  for (const line of asked) if (line.listingId === null) give(line, byProduct, line.productId);
  return asked.flatMap((line) => {
    const quantity = held.get(line);
    return quantity === undefined ? [] : [{ lineKey: line.lineKey, quantity }];
  });
}
