import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { sellerMarketEvidenceRequestRetentionSeconds } from "../domain/seller-market-evidence";

// A rolling-day activity report, not a pricing or publication eligibility rule.
const windowHours = 24;

// Count every in-stock product. The refresh queue can only check those with
// both a usable product link and a linked SKU; report the difference separately.
export async function readMarketCoverage(db: PgQueryable, accountId: string, connectionId: string, now: Date) {
  const { rows } = await db.query<{ total: number; fresh: number; unmatched: number; latest: Date | null }>(
    `WITH stock AS (
       SELECT DISTINCT catalog_item_id FROM channels_inventory_item_facts
       WHERE account_id=$1 AND total_quantity > 0
     ), eligible AS (
       -- Keep these link checks in step with readDueProducts in seller-market-evidence.ts.
       SELECT stock.catalog_item_id, ref.external_key
       FROM stock JOIN channels_external_catalog_item_reference_facts ref USING (catalog_item_id)
       WHERE ref.provider_key='tcgplayer' AND ref.link_state='linked'
         AND stock.catalog_item_id ~ '^[A-Za-z0-9_:-]{1,128}$'
         AND CASE WHEN ref.external_key ~ '^product:[1-9][0-9]{0,9}$'
                  THEN substring(ref.external_key FROM 9)::bigint <= 2147483647 ELSE false END
         AND EXISTS (
           SELECT 1 FROM channels_external_product_reference_facts sku
           WHERE sku.provider_key='tcgplayer' AND sku.catalog_item_id=stock.catalog_item_id
             AND sku.link_state='linked' AND sku.external_key ~ '^sku:[1-9][0-9]{0,14}$'
         )
     ), observations AS (
       SELECT r.catalog_items->>c.key AS catalog_item_id, 'product:' || c.key AS external_key,
         c.value::timestamptz AS observed_at
       FROM channel_seller_market_evidence_requests r
       CROSS JOIN LATERAL jsonb_each_text(r.product_checks) c
       WHERE r.account_id=$1 AND r.connection_id=$2 AND r.admitted_at IS NOT NULL
         AND r.expires_at >= $3::timestamptz
     ), matched AS (
       SELECT catalog_item_id, max(observed_at) AS checked_at
       FROM eligible LEFT JOIN observations USING (catalog_item_id, external_key)
       GROUP BY 1
     )
     SELECT count(stock.catalog_item_id)::int AS total,
       count(stock.catalog_item_id) FILTER (WHERE matched.catalog_item_id IS NULL)::int AS unmatched,
       count(*) FILTER (WHERE checked_at > $4::timestamptz)::int AS fresh,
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
    latestMinutes: row.latest ? Math.max(0, Math.floor((now.getTime() - row.latest.getTime()) / 60_000)) : null,
  };
}
