import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { sellerMarketEvidenceRequestRetentionSeconds } from "../domain/seller-market-evidence";

// A rolling-day activity report, not a pricing or publication eligibility rule.
const windowHours = 24;

// The same account-wide inventory as the connector's refresh queue, including
// products still missing a provider link. Only count checks for the current link.
export async function readMarketCoverage(db: PgQueryable, accountId: string, connectionId: string, now: Date) {
  const { rows } = await db.query<{ total: number; fresh: number; latest: Date | null }>(
    `WITH stock AS (
       SELECT DISTINCT catalog_item_id FROM channels_inventory_item_facts
       WHERE account_id=$1 AND total_quantity > 0
     ), checked AS (
       SELECT r.catalog_items->>c.key AS catalog_item_id, max(c.value::timestamptz) AS checked_at
       FROM channel_seller_market_evidence_requests r
       CROSS JOIN LATERAL jsonb_each_text(r.product_checks) c
       JOIN channels_external_catalog_item_reference_facts ref
         ON ref.provider_key='tcgplayer' AND ref.link_state='linked'
        AND ref.external_key='product:' || c.key AND ref.catalog_item_id=r.catalog_items->>c.key
       WHERE r.account_id=$1 AND r.connection_id=$2 AND r.admitted_at IS NOT NULL
         AND r.expires_at >= $3::timestamptz
       GROUP BY 1
     )
     SELECT count(stock.catalog_item_id)::int AS total,
       count(*) FILTER (WHERE checked_at > $4::timestamptz)::int AS fresh,
       max(checked_at) AS latest
     FROM channel_connections connection
     LEFT JOIN stock ON true
     LEFT JOIN checked USING (catalog_item_id)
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
    latestMinutes: row.latest ? Math.max(0, Math.floor((now.getTime() - row.latest.getTime()) / 60_000)) : null,
  };
}
