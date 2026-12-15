import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { netShipping, type ShippingOrder } from "../domain/net-shipping";

// Only complete, delivered native baskets qualify. Limit orders, not joined
// lines: neither the denominator nor a shared label may be split by the limit.
export async function readShippingEvidence(db: PgQueryable, seller: string, currency: string) {
  const orders = await db.query<ShippingOrder>(
    `WITH recent AS MATERIALIZED (
       SELECT order_id, max(sold_at) AS sold
         FROM pricing_market_trades
        WHERE seller_account_id=$1 AND currency_code=$2
          AND sold_at BETWEEN now() - interval '90 days' AND now()
        GROUP BY order_id ORDER BY sold DESC, order_id LIMIT 500
     ), baskets AS (
       SELECT trade.order_id,
         jsonb_agg(jsonb_build_object('lineId', line_id, 'sku', inventory_item_id,
           'unitCents', unit_price_amount * 100, 'quantity', quantity, 'shipmentId', shipment_id)) AS lines,
         array_agg(DISTINCT shipment_id) AS shipments
       FROM recent JOIN pricing_market_trades trade USING (order_id)
       GROUP BY trade.order_id
       HAVING bool_and(seller_account_id=$1 AND currency_code IS NOT NULL AND currency_code=$2
         AND NOT excluded AND settled_at IS NOT NULL AND shipment_id IS NOT NULL
         AND sold_at IS NOT NULL AND sold_at BETWEEN now() - interval '90 days' AND now())
     )
     SELECT lines,
       COALESCE((SELECT jsonb_agg(fact) FROM pricing_shipping_evidence WHERE subject_id=baskets.order_id), '[]') AS facts,
       COALESCE((SELECT jsonb_agg(fact) FROM pricing_shipping_evidence WHERE subject_id=ANY(baskets.shipments)), '[]') AS postage
     FROM baskets`,
    [seller, currency],
  );
  return {
    eligibleOrders: orders.rows.length,
    observations: orders.rows.map((row) => netShipping(row, seller, currency)).filter((value) => value !== null),
  };
}
