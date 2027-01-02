import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { tcgplayerProductKeyPattern } from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { sellerMarketEvidenceRequestRetentionSeconds } from "../domain/seller-market-evidence";
import { marketSkusSql } from "./market-skus";
import { matchedSkuColumns, matchedSkusSql, type MatchedSku } from "./matched-skus";

// A rolling-day activity report, not a pricing or publication eligibility rule.
const windowHours = 24;

// Count every in-stock product. The refresh queue can only check those with
// both a usable product link and a SKU to read; report the difference separately.
export async function readMarketCoverage(
  db: PgQueryable,
  accountId: string,
  connectionId: string,
  now: Date,
  matched: readonly MatchedSku[] = [],
) {
  const { rows } = await db.query<{
    total: number;
    fresh: number;
    unmatched: number;
    five_sales: number;
    latest: Date | null;
  }>(
    `WITH stock AS (
       SELECT DISTINCT catalog_item_id FROM channels_inventory_item_facts
       WHERE account_id=$1 AND total_quantity > 0
     ), sku_matches AS (${matchedSkusSql(5)}
     ), eligible AS (
       -- Keep the product link check in step with readDueProducts in seller-market-evidence.ts.
       SELECT stock.catalog_item_id, split_part(ref.external_key, ':', 2) AS product_id
       FROM stock JOIN channels_external_catalog_item_reference_facts ref USING (catalog_item_id)
       WHERE ref.provider_key='tcgplayer' AND ref.link_state='linked'
         AND stock.catalog_item_id ~ '^[A-Za-z0-9_:-]{1,128}$'
         AND CASE WHEN ref.external_key ~ '${tcgplayerProductKeyPattern}'
                  THEN split_part(ref.external_key, ':', 2)::bigint <= 2147483647 ELSE false END
         AND (stock.catalog_item_id IN (SELECT catalog_item_id FROM sku_matches)
           OR EXISTS (${marketSkusSql({ catalogItemId: "stock.catalog_item_id", connectionId: "$2", accountId: "$1" })}))
     ), observations AS (
       SELECT r.catalog_items->>c.key AS catalog_item_id, c.key AS product_id,
         c.value::timestamptz AS observed_at
       FROM channel_seller_market_evidence_requests r
       CROSS JOIN LATERAL jsonb_each_text(r.product_checks) c
       WHERE r.account_id=$1 AND r.connection_id=$2 AND r.admitted_at IS NOT NULL
         AND r.expires_at >= $3::timestamptz
     ), five_sales AS (
       SELECT DISTINCT r.catalog_items->>p.product_id AS catalog_item_id, p.product_id
       FROM channel_seller_market_evidence_requests r
       CROSS JOIN LATERAL unnest(r.five_sales_products) AS p(product_id)
       WHERE r.account_id=$1 AND r.connection_id=$2 AND r.admitted_at > $4::timestamptz
     ), matched AS (
       SELECT catalog_item_id, max(observed_at) AS checked_at,
         bool_or(five_sales.product_id IS NOT NULL) AS five_sales
       FROM eligible LEFT JOIN observations USING (catalog_item_id, product_id)
       LEFT JOIN five_sales USING (catalog_item_id, product_id)
       GROUP BY 1
     )
     SELECT count(stock.catalog_item_id)::int AS total,
       count(stock.catalog_item_id) FILTER (WHERE matched.catalog_item_id IS NULL)::int AS unmatched,
       count(*) FILTER (WHERE checked_at > $4::timestamptz)::int AS fresh,
       count(*) FILTER (WHERE matched.five_sales AND (checked_at > $4::timestamptz) IS NOT TRUE)::int AS five_sales,
       max(checked_at) AS latest
     FROM channel_connections connection
     LEFT JOIN stock ON true
     LEFT JOIN matched USING (catalog_item_id)
     WHERE connection.account_id=$1 AND connection.connection_id=$2
       AND connection.provider_key='tcgplayer' AND connection.status IN ('active','paused')
     GROUP BY connection.connection_id`,
    [
      accountId,
      connectionId,
      new Date(now.getTime() - sellerMarketEvidenceRequestRetentionSeconds * 1000),
      new Date(now.getTime() - windowHours * 3_600_000),
      ...matchedSkuColumns(matched),
    ],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    windowHours,
    total: row.total,
    fresh: row.fresh,
    notChecked: row.total - row.fresh - row.unmatched,
    unmatched: row.unmatched,
    /** Of those not checked: read, but their sales were left out (`salesMayBeSignedOutView`). */
    fiveSales: row.five_sales,
    latestMinutes: row.latest ? Math.max(0, Math.floor((now.getTime() - row.latest.getTime()) / 60_000)) : null,
  };
}
