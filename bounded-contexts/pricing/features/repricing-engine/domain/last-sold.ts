import { moneyToCents } from "@chase-sets/primitives/money";

/** A sale of the round's product inside the engine's last-sold window, with both of its accounts. */
export type RepricingRecentSale = Readonly<{
  amount: string;
  currencyCode: string | null;
  soldAt: string;
  sellerAccountId: string;
  buyerAccountId: string;
}>;

/**
 * The last-sold anchor is the middle price of this many sales, each to a different buyer, so one unusual sale cannot
 * set it. The seller-facing words name the number too.
 */
export const lastSoldSaleCount = 3;

export type RepricingLastSold =
  | Readonly<{ state: "present"; amount: string; sales: readonly Readonly<{ amount: string; soldAt: string }>[] }>
  | Readonly<{ state: "absent"; reason?: "too-few-sales" }>
  | Readonly<{ state: "currency-incomplete" | "currency-mismatch" }>;

/**
 * The last-sold anchor for one seller's listing, from sales ordered newest first. A sale the seller was part of never
 * counts. When too few sales are in the listing's currency and another one has no currency, or a different one, the
 * currency is what is missing, as for the other anchors.
 */
export function resolveLastSold(
  recentSales: readonly RepricingRecentSale[],
  listing: Readonly<{ sellerAccountId: string; currencyCode: string }>,
): RepricingLastSold {
  const others = recentSales.filter(
    (sale) => sale.sellerAccountId !== listing.sellerAccountId && sale.buyerAccountId !== listing.sellerAccountId,
  );
  const byBuyer = new Map<string, RepricingRecentSale>();
  for (const sale of others) {
    if (sale.currencyCode === listing.currencyCode && !byBuyer.has(sale.buyerAccountId)) {
      byBuyer.set(sale.buyerAccountId, sale);
    }
  }
  const counted = [...byBuyer.values()].slice(0, lastSoldSaleCount);
  if (counted.length === lastSoldSaleCount) {
    const ordered = counted.map((sale) => sale.amount).sort((left, right) => compareCents(left, right));
    return {
      state: "present",
      amount: ordered[Math.floor(lastSoldSaleCount / 2)]!,
      sales: counted.map(({ amount, soldAt }) => ({ amount, soldAt })),
    };
  }
  if (others.length === 0) return { state: "absent" };
  if (others.some((sale) => !sale.currencyCode)) return { state: "currency-incomplete" };
  return others.some((sale) => sale.currencyCode !== listing.currencyCode)
    ? { state: "currency-mismatch" }
    : { state: "absent", reason: "too-few-sales" };
}

function compareCents(left: string, right: string): number {
  const difference = moneyToCents(left) - moneyToCents(right);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}
