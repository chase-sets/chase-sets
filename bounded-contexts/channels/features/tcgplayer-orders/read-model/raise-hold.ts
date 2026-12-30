import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** Why Chase Sets can't vouch for more units on TCGplayer than TCGplayer shows. */
export type RaiseHoldReason = "sales-off" | "orders-unread" | "sale-unrecorded";
export type RaiseHold = Readonly<{
  reason: RaiseHoldReason;
  /** The TCGplayer SKUs whose quantity must not go up, or null for every listing of the connection. */
  skus: readonly string[] | null;
}>;

const overdueMs = 900_000;

/**
 * Whether an automatic upload may offer more units of a listing than TCGplayer shows. An upload adds to what is for
 * sale there, so a sale Chase Sets has not taken out of stock would go back on sale. Quantities therefore only go up
 * while automatic sales are on, the orders waiting to ship were read, and every sale found was recorded. A sale that
 * is not recorded holds the listings of its own SKUs, or every listing when a line names no SKU. Nothing here ends
 * by waiting: a hold ends when what caused it does. Lower quantities and price changes are never held.
 *
 * With `now`, a list of waiting orders that should have been read again long ago no longer counts as read: the browser
 * is closed, or its extension can't list them. A claim and the seller's page pass it. The check before an upload does
 * not, because its run may itself have taken that long; what the claim knew is kept on each change instead.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export async function readRaiseHold(
  db: PgQueryable,
  connectionId: string,
  now: Date | null,
): Promise<RaiseHold | null> {
  const [reading] = (
    await db.query<{ enabled: boolean; orders_read: boolean; detail_unread: boolean }>(
      `SELECT a.absorb_from IS NOT NULL AS enabled, COALESCE(s.new_orders_read AND ($2::timestamptz IS NULL OR s.new_orders_due_at>$2),false) AS orders_read,
         EXISTS (SELECT 1 FROM channel_order_history_members m
           WHERE m.connection_id=s.connection_id AND m.scan_id=s.scan_id AND m.new_order AND NOT m.checked) AS detail_unread
       FROM channel_order_absorption a
       LEFT JOIN channel_order_history_scans s ON s.connection_id=a.connection_id AND s.account_id=a.account_id
       WHERE a.connection_id=$1`,
      [connectionId, now && new Date(now.getTime() - overdueMs)],
    )
  ).rows;
  if (!reading?.enabled) return { reason: "sales-off", skus: null };
  if (!reading.orders_read || reading.detail_unread) return { reason: "orders-unread", skus: null };
  const lines = (
    await db.query<{ sku: string | null }>(
      `SELECT DISTINCT line->>'skuId' AS sku
       FROM channel_order_observations o
       LEFT JOIN LATERAL jsonb_array_elements(o.record->'lines') AS line ON true
       WHERE o.connection_id=$1 AND o.record->>'kind' IS DISTINCT FROM 'summary'
         AND (o.state IN ('pending','processing','gap') OR o.order_reference IN (
           -- Only the seller knows whether their stock already leaves this sale out.
           SELECT order_reference FROM channel_order_attention
           WHERE connection_id=$1 AND reason='tcgplayer-order-in-snapshot-interval' AND resolved_at IS NULL))`,
      [connectionId],
    )
  ).rows;
  if (!lines.length) return null;
  const skus = lines.flatMap((line) => (line.sku === null ? [] : [line.sku]));
  return { reason: "sale-unrecorded", skus: skus.length === lines.length ? skus : null };
}
