import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { netShipping, type ShippingOrder, type ShippingObservation } from "../domain/net-shipping";

export type ShippingCoverage = {
  eligibleOrders: number;
  observations: Array<ShippingObservation & { orderId: string }>;
  samples: Array<{ unitCents: number; remainingCents: number; units: number }>;
};
type Scope = { seller: string; currency: string };
const key = (seller: string, currency: string) => JSON.stringify([seller, currency]);

// Bound each seller independently, never cutting a shared package at a page
// boundary. Source cursors may lag the tape; incomplete orders count
// toward coverage, but never toward either cost estimate.
export async function readShippingEvidencePage(
  db: PgQueryable,
  scopes: Scope[],
  historyDays: number,
  capturedAt = new Date().toISOString(),
) {
  const byScope = new Map<string, ShippingCoverage>();
  const coverage = (seller: string, currency: string): ShippingCoverage =>
    byScope.get(key(seller, currency)) ?? { eligibleOrders: 0, observations: [], samples: [] };
  if (!scopes.length) return coverage;
  const orders = await db.query<ShippingOrder & Scope & { orderId: string }>(
    `WITH scopes AS (SELECT DISTINCT * FROM unnest($1::text[], $2::text[]) AS s(seller, currency)),
      recent AS MATERIALIZED (
        SELECT seller,currency,candidate.order_id FROM scopes CROSS JOIN LATERAL (
          SELECT order_id, max(sold_at) AS sold
          FROM pricing_market_trades
          WHERE seller_account_id=seller AND currency_code=currency
            AND sold_at BETWEEN $4::timestamptz AND $3::timestamptz
          GROUP BY order_id ORDER BY sold DESC, order_id LIMIT 500
        ) candidate
      ), baskets AS (
        SELECT seller, currency, trade.order_id,
          jsonb_agg(jsonb_build_object('lineId', line_id, 'sku', inventory_item_id,
            'unitCents', unit_price_amount * 100, 'quantity', quantity, 'shipmentId', shipment_id) ORDER BY line_id) AS lines,
          array_agg(DISTINCT shipment_id) AS shipments
        FROM recent JOIN pricing_market_trades trade USING (order_id)
        GROUP BY seller, currency, trade.order_id
        HAVING bool_and(seller_account_id=seller AND currency_code IS NOT NULL AND currency_code=currency
          AND NOT excluded AND settled_at IS NOT NULL AND settled_at <= $3 AND updated_at <= $3 AND shipment_id IS NOT NULL
          AND sold_at IS NOT NULL AND sold_at BETWEEN $4::timestamptz AND $3::timestamptz)
      )
      SELECT seller,currency,baskets.order_id AS "orderId",lines,
        COALESCE((SELECT jsonb_agg(fact) FROM pricing_shipping_evidence WHERE subject_id=baskets.order_id AND recorded_at <= $3), '[]') AS facts,
        COALESCE((SELECT jsonb_agg(fact) FROM pricing_shipping_evidence WHERE subject_id=ANY(baskets.shipments) AND recorded_at <= $3), '[]') AS postage
      FROM baskets ORDER BY seller,currency,order_id`,
    [
      scopes.map((s) => s.seller),
      scopes.map((s) => s.currency),
      capturedAt,
      new Date(Date.parse(capturedAt) - historyDays * 86_400_000).toISOString(),
    ],
  );
  for (const row of orders.rows) {
    const result = coverage(row.seller, row.currency);
    result.eligibleOrders++;
    const observed = netShipping(row, row.seller, row.currency);
    if (observed) {
      result.observations.push({ ...observed, orderId: row.orderId });
      for (const line of row.lines)
        result.samples.push({
          unitCents: line.unitCents,
          remainingCents: observed.subtotal - line.unitCents,
          units: line.quantity,
        });
    }
    byScope.set(key(row.seller, row.currency), result);
  }
  return coverage;
}
