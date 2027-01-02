// Issue: https://github.com/chase-sets/chase-sets/issues/12486
import type { RepricingExportPrices } from "../domain/evaluate";
import type { RepricingProductKey } from "./queries";

/** How long the prices in a Live export are used after it was taken. */
const EXPORT_PRICES_FRESH_FOR_MS = 24 * 60 * 60 * 1_000;

/**
 * TCGplayer's prices as a seller's own Live export gave them. Inventory says which SKUs the seller matched to a
 * product, Channels what that seller's newest export says about those SKUs. They price only that seller's listings and
 * are never written to a curve, an estimate or anything another seller or a buyer sees.
 */
export type SellerExportPriceReaders = Readonly<{
  productSkus: (
    input: Readonly<{ accountId: string; products: readonly RepricingProductKey[] }>,
  ) => Promise<readonly Readonly<RepricingProductKey & { skuId: string }>[]>;
  skuPrices: (input: Readonly<{ accountId: string; skuIds: readonly string[] }>) => Promise<
    readonly Readonly<{
      skuId: string;
      marketAmount: string | null;
      lowAmount: string | null;
      exportedAt: string;
    }>[]
  >;
  /** Which of these listings are on eBay too, whose price may not follow another site's. */
  keptForEbay: (
    input: Readonly<{
      accountId: string;
      listings: readonly Readonly<{ listingId: string; inventoryItemId: string | null }>[];
    }>,
  ) => Promise<ReadonlySet<string>>;
}>;

type Candidate = Readonly<
  RepricingProductKey & {
    listingId: string;
    sellerAccountId: string;
    inventoryItemId: string | null;
    grading: "graded" | "raw" | null;
  }
>;

/** The listings on eBay, whose price stays as it is under rules that use the export. */
export async function readListingsKeptForEbay(
  readers: SellerExportPriceReaders,
  candidates: readonly Candidate[],
): Promise<ReadonlySet<string>> {
  const kept = new Set<string>();
  for (const [accountId, listings] of bySeller(candidates))
    for (const listingId of await readers.keptForEbay({ accountId, listings })) kept.add(listingId);
  return kept;
}

/**
 * The export's prices per listing. A listing is left out, and so keeps its price, when the seller matched no SKU to
 * its product, when two matched SKUs disagree, or when it isn't known to be raw: a SKU prices an ungraded copy.
 */
export async function readSellerExportPrices(
  readers: SellerExportPriceReaders,
  candidates: readonly Candidate[],
): Promise<ReadonlyMap<string, RepricingExportPrices>> {
  const prices = new Map<string, RepricingExportPrices>();
  for (const [accountId, listings] of bySeller(candidates.filter(({ grading }) => grading === "raw"))) {
    const products = [...new Map(listings.map((listing) => [productKey(listing), listing])).values()].map(
      ({ catalogItemId, productId }) => ({ catalogItemId, productId }),
    );
    const skus = await readers.productSkus({ accountId, products });
    if (skus.length === 0) continue;
    const bySku = new Map(
      (await readers.skuPrices({ accountId, skuIds: [...new Set(skus.map(({ skuId }) => skuId))] })).map((row) => [
        row.skuId,
        row,
      ]),
    );
    const byProduct = new Map<string, RepricingExportPrices | null>();
    for (const sku of skus) {
      const row = bySku.get(sku.skuId);
      if (!row) continue;
      const key = productKey(sku);
      const known = byProduct.get(key);
      byProduct.set(
        key,
        known === null ||
          (known !== undefined && (known.marketAmount !== row.marketAmount || known.lowAmount !== row.lowAmount))
          ? null
          : {
              marketAmount: row.marketAmount,
              lowAmount: row.lowAmount,
              exportedAt: row.exportedAt,
              freshUntil: new Date(Date.parse(row.exportedAt) + EXPORT_PRICES_FRESH_FOR_MS).toISOString(),
            },
      );
    }
    for (const listing of listings) {
      const known = byProduct.get(productKey(listing));
      if (known) prices.set(listing.listingId, known);
    }
  }
  return prices;
}

function bySeller(candidates: readonly Candidate[]) {
  const sellers = new Map<string, Candidate[]>();
  for (const listing of candidates) {
    const own = sellers.get(listing.sellerAccountId) ?? [];
    own.push(listing);
    sellers.set(listing.sellerAccountId, own);
  }
  return sellers;
}

const productKey = ({ catalogItemId, productId }: RepricingProductKey) => JSON.stringify([catalogItemId, productId]);
