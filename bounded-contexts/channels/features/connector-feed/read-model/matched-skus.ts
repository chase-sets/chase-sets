import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { isMarketLabel, type MarketListingsOnly } from "../domain/seller-market-evidence-work";
import type { ChannelSkuReadPort } from "../domain/sku-reads";

/** One of the seller's in-stock SKUs, the card Inventory matched it to, and the seller's own price of it. */
export type MatchedSku = Readonly<{
  catalogItemId: string;
  skuId: string;
  priceMinor: string;
  /** What TCGplayer calls them, when Inventory knows. */
  printing?: string | null;
  language?: string | null;
}>;

const skusPerRead = 5_000;

/**
 * What the seller has in stock on TCGplayer, from their newest Live export, as far as Inventory has matched
 * it. A card so has a SKU to read prices for while its listing is still a draft, or before it has one. The
 * highest prices come first. One that sold out, was ignored or is no longer matched is not in it.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12497
 */
export async function readMatchedSkus(
  db: PgQueryable,
  readProducts: ChannelSkuReadPort["products"] | undefined,
  scope: Readonly<{ accountId: string; connectionId: string }>,
): Promise<readonly MatchedSku[]> {
  if (!readProducts) return [];
  const { rows } = await db.query<{ sku_id: string; price_minor: string }>(
    `SELECT sku_id, max(COALESCE(price_amount_minor, 0))::text AS price_minor
     FROM (
       SELECT substring(stored.external_key FROM '^(?:product:)?([1-9][0-9]{0,14})$') AS sku_id,
         stored.price_amount_minor
       FROM channel_inventory_snapshot_rows AS stored
       WHERE stored.total_quantity > 0 AND stored.snapshot_id = (
         SELECT snapshot.snapshot_id FROM channel_inventory_snapshots AS snapshot
         JOIN channel_connections AS connection USING (connection_id)
         WHERE snapshot.connection_id=$1 AND snapshot.surface='live' AND connection.account_id=$2
         ORDER BY snapshot.snapshot_generation DESC LIMIT 1)
     ) AS exported
     WHERE sku_id IS NOT NULL GROUP BY sku_id
     ORDER BY max(COALESCE(price_amount_minor, 0)) DESC, sku_id`,
    [scope.connectionId, scope.accountId],
  );
  const prices = new Map(rows.map((row) => [row.sku_id, row.price_minor]));
  const skuIds = [...prices.keys()];
  const matched: MatchedSku[] = [];
  for (let start = 0; start < skuIds.length; start += skusPerRead)
    for (const { skuId, product, printing, language } of await readProducts({
      accountId: scope.accountId,
      skuIds: skuIds.slice(start, start + skusPerRead),
    }))
      if (product)
        matched.push({
          catalogItemId: product.catalogItemId,
          skuId,
          priceMinor: prices.get(skuId) ?? "0",
          printing,
          language,
        });
  return matched;
}

/**
 * The one printing and the one language a card's asks are needed in, from its in-stock SKUs. A read has room
 * for a card's cheapest asks only, and those are mostly of its cheapest printing. Each is left open when the
 * SKUs differ in it or one has no known name.
 */
export function listingsOnlyFor(catalogItemId: string, matched: readonly MatchedSku[]): MarketListingsOnly | undefined {
  const own = matched.filter((sku) => sku.catalogItemId === catalogItemId);
  const one = (names: readonly (string | null | undefined)[]) => {
    const [name] = names;
    return isMarketLabel(name) && names.every((other) => other === name) ? name : undefined;
  };
  const printing = one(own.map((sku) => sku.printing));
  const language = one(own.map((sku) => sku.language));
  if (!printing && !language) return undefined;
  return { ...(printing && { printing }), ...(language && { language }) };
}

/** The three columns of `matchedSkusSql`, as query arguments. */
export const matchedSkuColumns = (matched: readonly MatchedSku[]) => [
  matched.map((sku) => sku.catalogItemId),
  matched.map((sku) => sku.skuId),
  matched.map((sku) => sku.priceMinor),
];
/** One row per matched card: its SKUs and the highest price among them. `first` is the first of three arguments. */
export const matchedSkusSql = (first: number) => `
  SELECT catalog_item_id, array_agg(sku_id ORDER BY sku_id) AS sku_ids, max(price_minor) AS price_minor
  FROM unnest($${first}::text[],$${first + 1}::bigint[],$${first + 2}::numeric[]) AS sku(catalog_item_id,sku_id,price_minor)
  GROUP BY catalog_item_id`;
