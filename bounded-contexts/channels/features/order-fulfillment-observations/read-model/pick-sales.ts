import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";
import { openEbayOrderSql } from "./schema";

type PickSale = Pick<ChannelOrderFulfillmentAcceptedPayload, "connectionId" | "externalOrderReference"> &
  Pick<
    ChannelOrderFulfillmentAcceptedPayload["lines"][number],
    "saleKey" | "inventoryItemId" | "storageLocationId" | "quantity"
  >;
export type HeldPickReason = "cancel-requested" | "check-sale" | "on-ebay" | "which-card";

export const acceptedReadyToShipSql = `accepted_at IS NOT NULL
  AND provider_order_status IN ('{"surface":"list","value":"Ready to Ship"}'::jsonb,
    '{"surface":"detail","value":"Ready to Ship"}'::jsonb,'{"surface":"ebay","value":"ready"}'::jsonb)`;

// Start from the seller's current work, not years of historical fulfillment records.
export async function listReadyChannelPickOrders(db: PgQueryable, seller: string) {
  const result = await db.query<{ connectionId: string; externalOrderReference: string; providerKey: string }>(
    `SELECT orders.connection_id AS "connectionId", orders.order_reference AS "externalOrderReference",
       connection.provider_key AS "providerKey"
     FROM channel_fulfillment_orders orders
     JOIN channels_connection_facts connection ON connection.connection_id=orders.connection_id
       AND connection.account_id=orders.account_id
     WHERE orders.account_id=$1 AND orders.status='active' AND ${acceptedReadyToShipSql}
     ORDER BY orders.accepted_at,orders.connection_id,orders.order_reference`,
    [seller],
  );
  return result.rows;
}

/**
 * Orders that wait for the seller to do something on eBay, or about their sale, before they ship. `which-card`: only
 * the seller can say which of several cards a TCGplayer order sold.
 */
export async function listHeldChannelPickOrders(db: PgQueryable, seller: string) {
  const result = await db.query<{ externalOrderReference: string; reason: HeldPickReason }>(
    `SELECT order_reference AS "externalOrderReference",provider_order_status->>'value' AS reason
     FROM channel_fulfillment_orders WHERE account_id=$1 AND ${openEbayOrderSql}
       AND provider_order_status->>'value' IN ('cancel-requested','check-sale','on-ebay')
     UNION ALL SELECT order_reference,'which-card' FROM channel_order_attention
       WHERE account_id=$1 AND reason='tcgplayer-order-card-unclear' AND resolved_at IS NULL
     ORDER BY 1`,
    [seller],
  );
  return result.rows;
}

/**
 * Every order its channel still shows as not shipped: ready TCGplayer orders, and eBay orders that
 * are not finished, whatever they wait for.
 */
export async function listUnshippedChannelOrders(db: PgQueryable, seller: string) {
  const result = await db.query<{ connectionId: string; externalOrderReference: string; providerKey: string }>(
    `SELECT orders.connection_id AS "connectionId", orders.order_reference AS "externalOrderReference",
       connection.provider_key AS "providerKey"
     FROM channel_fulfillment_orders orders
     JOIN channels_connection_facts connection ON connection.connection_id=orders.connection_id
       AND connection.account_id=orders.account_id
     WHERE orders.account_id=$1 AND orders.status='active'
       AND ((${acceptedReadyToShipSql}) OR (${openEbayOrderSql}))
     ORDER BY orders.order_reference,orders.connection_id`,
    [seller],
  );
  return result.rows;
}

// The provider's SKU belongs to the versioned sale key, not the listing's current mapping.
function acceptedSku(seller: string, line: PickSale) {
  // eBay sells the listing's exact Product and has no SKU of its own for it.
  if (line.saleKey.providerKey === "ebay") return "";
  let identity: unknown;
  try {
    identity = JSON.parse(line.saleKey.orderLineIdentity);
  } catch {
    return null;
  }
  if (
    !Array.isArray(identity) ||
    typeof identity[2] !== "string" ||
    typeof identity[3] !== "string" ||
    !/^\d+$/.test(identity[2]) ||
    !/^\d+$/.test(identity[3])
  )
    return null;
  const expected = tcgplayerSaleKey(seller, line.connectionId, line.externalOrderReference, {
    productId: identity[2],
    skuId: identity[3],
    quantity: line.quantity,
    unitPriceAmount: "",
  });
  return line.saleKey.providerKey === expected.providerKey &&
    line.saleKey.version === expected.version &&
    line.saleKey.sellerEnvironmentLineage === expected.sellerEnvironmentLineage &&
    line.saleKey.orderLineIdentity === expected.orderLineIdentity
    ? (identity[3] as string)
    : null;
}

/**
 * The SKU each accepted line sold, whatever became of its order since. Blank when the channel has
 * none, and null when the line does not prove it.
 */
export function acceptedChannelSkus(seller: string, lines: readonly PickSale[]) {
  return lines.map((line) => acceptedSku(seller, line));
}

export async function readReadyChannelPickSales(db: PgQueryable, seller: string, lines: readonly PickSale[]) {
  const sales = lines.map((): { sku: string; refusedQuantity: number } | null => null);
  if (!lines.length) return sales;
  const result = await db.query<{ position: number; refused: number; applied: number }>(
    `SELECT (request.ordinality - 1)::int AS position,
       sale.refused, sale.applied
     FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS request(line, ordinality)
     JOIN channel_fulfillment_orders orders ON orders.connection_id = line->>'connectionId'
       AND orders.order_reference = line->>'externalOrderReference'
     CROSS JOIN LATERAL (
       SELECT committed_sale->'refusedQuantity' AS refused, committed_sale->'appliedQuantity' AS applied
       FROM (
         SELECT recorded.committed_sale FROM channel_order_lines recorded
         WHERE recorded.connection_id = orders.connection_id
           AND recorded.committed_sale->'saleKey'->>'providerKey' = line->'saleKey'->>'providerKey'
           AND recorded.committed_sale->'saleKey'->>'orderLineIdentity' = line->'saleKey'->>'orderLineIdentity'
         UNION ALL
         SELECT recorded.committed_sale FROM channels_ebay_order_lines recorded
         WHERE recorded.connection_id = orders.connection_id AND recorded.committed_sale IS NOT NULL
           AND recorded.committed_sale->'saleKey'->>'orderLineIdentity' = line->'saleKey'->>'orderLineIdentity'
       ) stocked
       WHERE committed_sale->>'accountId' = $1 AND committed_sale->'saleKey' = line->'saleKey'
         AND committed_sale->>'inventoryItemId' = line->>'inventoryItemId'
         AND committed_sale->>'storageLocationId' = line->>'storageLocationId'
         AND committed_sale->'requestedQuantity' = line->'quantity'
       UNION ALL
       -- A line that took no stock here had none refused.
       SELECT '0'::jsonb, line->'quantity' WHERE line->>'inventoryItemId' IS NULL
     ) sale
     WHERE orders.account_id = $1 AND orders.status = 'active' AND ${acceptedReadyToShipSql}`,
    [seller, JSON.stringify(lines)],
  );
  const seen = new Set<number>();
  for (const { position, refused, applied } of result.rows) {
    const line = lines[position]!;
    const sku = acceptedSku(seller, line);
    sales[position] =
      !seen.has(position) &&
      sku !== null &&
      Number.isSafeInteger(refused) &&
      refused >= 0 &&
      Number.isSafeInteger(applied) &&
      applied >= 0 &&
      refused + applied === line.quantity
        ? { sku, refusedQuantity: refused }
        : null;
    seen.add(position);
  }
  return sales;
}
