/** A line a checkout asked for, with the key Checkout knows it by. */
export type AskedCheckoutLine = Readonly<{
  lineKey: string;
  productId: string;
  /** The listing the buyer chose; null when any listing of the product will do. */
  listingId: string | null;
  quantity: number;
}>;

type OrderedLine = Readonly<{ listingId: string; productId: string; quantity: number }>;

/**
 * The keys of the asked lines that the orders hold in full, in the order they were asked for. A line of which only some
 * copies were ordered is not among them: it stays with the buyer, who can see that not all of it was bought.
 */
export function orderedLineKeys(asked: readonly AskedCheckoutLine[], ordered: readonly OrderedLine[]): string[] {
  const byListing = new Map<string, OrderedLine>();
  for (const line of ordered) {
    const quantity = (byListing.get(line.listingId)?.quantity ?? 0) + line.quantity;
    byListing.set(line.listingId, { ...line, quantity });
  }
  const held = new Set<AskedCheckoutLine>();
  // Lines that name a listing take their copies first; what is left covers the lines that take any listing.
  for (const line of asked) {
    const from = line.listingId === null ? undefined : byListing.get(line.listingId);
    if (!from || from.quantity < line.quantity) continue;
    byListing.set(from.listingId, { ...from, quantity: from.quantity - line.quantity });
    held.add(line);
  }
  const byProduct = new Map<string, number>();
  for (const { productId, quantity } of byListing.values()) {
    byProduct.set(productId, (byProduct.get(productId) ?? 0) + quantity);
  }
  for (const line of asked) {
    const left = byProduct.get(line.productId) ?? 0;
    if (line.listingId !== null || left < line.quantity) continue;
    byProduct.set(line.productId, left - line.quantity);
    held.add(line);
  }
  return asked.filter((line) => held.has(line)).map((line) => line.lineKey);
}
