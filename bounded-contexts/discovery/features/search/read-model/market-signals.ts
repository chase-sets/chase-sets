import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  buyerVisibleListingPredicateSql,
  buyerVisibleListingQuantitySql,
} from "../../../support/market-support/listing-visibility";

export type SearchIndexMarketSignalTable = "discovery_search_items" | "discovery_search_items_rebuild";

// Writes only when a signal changed, so a live upsert's refresh adds no row version for an item whose
// price and stock are already current.
const refreshOneMarketSignalSql: Readonly<Record<SearchIndexMarketSignalTable, string>> = {
  discovery_search_items: `UPDATE discovery_search_items AS item
     SET lowest_price_amount = market.lowest_price_amount,
         lowest_price_currency_code = market.lowest_price_currency_code,
         visible_quantity = market.visible_quantity
     FROM (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(${buyerVisibleListingQuantitySql("listing")})::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = $1
         AND ${buyerVisibleListingPredicateSql("listing", "account")}
     ) AS market
     WHERE item.catalog_item_id = $1
       AND (item.lowest_price_amount, item.lowest_price_currency_code, item.visible_quantity)
         IS DISTINCT FROM (market.lowest_price_amount, market.lowest_price_currency_code, market.visible_quantity)`,
  discovery_search_items_rebuild: `UPDATE discovery_search_items_rebuild AS item
     SET lowest_price_amount = market.lowest_price_amount,
         lowest_price_currency_code = market.lowest_price_currency_code,
         visible_quantity = market.visible_quantity
     FROM (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(${buyerVisibleListingQuantitySql("listing")})::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = $1
         AND ${buyerVisibleListingPredicateSql("listing", "account")}
     ) AS market
     WHERE item.catalog_item_id = $1
       AND (item.lowest_price_amount, item.lowest_price_currency_code, item.visible_quantity)
         IS DISTINCT FROM (market.lowest_price_amount, market.lowest_price_currency_code, market.visible_quantity)`,
};

const refreshAllMarketSignalsSql: Readonly<Record<SearchIndexMarketSignalTable, string>> = {
  discovery_search_items: `UPDATE discovery_search_items AS item
     SET (lowest_price_amount, lowest_price_currency_code, visible_quantity) = (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(${buyerVisibleListingQuantitySql("listing")})::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = item.catalog_item_id
         AND ${buyerVisibleListingPredicateSql("listing", "account")}
     )`,
  discovery_search_items_rebuild: `UPDATE discovery_search_items_rebuild AS item
     SET (lowest_price_amount, lowest_price_currency_code, visible_quantity) = (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(${buyerVisibleListingQuantitySql("listing")})::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = item.catalog_item_id
         AND ${buyerVisibleListingPredicateSql("listing", "account")}
     )`,
};

export async function refreshSearchIndexMarketSignals(
  db: PgQueryable,
  catalogItemId: string,
  targetTable: SearchIndexMarketSignalTable = "discovery_search_items",
): Promise<void> {
  if (targetTable === "discovery_search_items") await lockSearchIndexMarketSignals(db, catalogItemId);
  // A separate statement after the lock, so it reads every listing committed by the writer it waited for.
  await db.query(refreshOneMarketSignalSql[targetTable], [catalogItemId]);
}

// The market projection and the search projection both write a live item's market signals. Each takes
// this transaction lock first, the search projection before it writes the row, so neither can refresh
// from a snapshot that misses the other's uncommitted listing or row.
const lockMarketSignalsSql =
  "SELECT pg_advisory_xact_lock(hashtextextended('discovery-search-market-signals:' || $1::text, 0))";

/** The live statements the native search runner repeats verbatim (`search-projection-backend/src/apply/sql.rs`). */
export const liveMarketSignalSql = {
  lock: lockMarketSignalsSql,
  refresh: refreshOneMarketSignalSql.discovery_search_items,
} as const;

export async function lockSearchIndexMarketSignals(db: PgQueryable, catalogItemId: string): Promise<void> {
  await db.query(lockMarketSignalsSql, [catalogItemId]);
}

export async function refreshAllSearchIndexMarketSignals(
  db: PgQueryable,
  targetTable: SearchIndexMarketSignalTable = "discovery_search_items",
): Promise<void> {
  await db.query(refreshAllMarketSignalsSql[targetTable]);
}
