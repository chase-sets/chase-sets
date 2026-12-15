import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";

type PickSale = Pick<ChannelOrderFulfillmentAcceptedPayload, "connectionId" | "externalOrderReference"> &
  Pick<
    ChannelOrderFulfillmentAcceptedPayload["lines"][number],
    "saleKey" | "inventoryItemId" | "storageLocationId" | "quantity"
  >;

export const acceptedReadyToShipSql = `accepted_at IS NOT NULL
  AND provider_order_status IN ('{"surface":"list","value":"Ready to Ship"}'::jsonb,
    '{"surface":"detail","value":"Ready to Ship"}'::jsonb)`;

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

// The provider's SKU belongs to the versioned sale key, not the listing's current mapping.
function acceptedSku(seller: string, line: PickSale) {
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

export async function readReadyChannelPickSales(db: PgQueryable, seller: string, lines: readonly PickSale[]) {
  const sales = lines.map((): { sku: string; refusedQuantity: number } | null => null);
  if (!lines.length) return sales;
  const result = await db.query<{ position: number; refused: number; applied: number }>(
    `SELECT (request.ordinality - 1)::int AS position,
       sale.committed_sale->'refusedQuantity' AS refused, sale.committed_sale->'appliedQuantity' AS applied
     FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS request(line, ordinality)
     JOIN channel_fulfillment_orders orders ON orders.connection_id = line->>'connectionId'
       AND orders.order_reference = line->>'externalOrderReference'
     JOIN channel_order_lines sale ON sale.connection_id = orders.connection_id
       AND sale.committed_sale->'saleKey'->>'providerKey' = line->'saleKey'->>'providerKey'
       AND sale.committed_sale->'saleKey'->>'orderLineIdentity' = line->'saleKey'->>'orderLineIdentity'
     WHERE orders.account_id = $1 AND orders.status = 'active' AND ${acceptedReadyToShipSql}
       AND sale.committed_sale->>'accountId' = $1 AND sale.committed_sale->'saleKey' = line->'saleKey'
       AND sale.committed_sale->>'inventoryItemId' = line->>'inventoryItemId'
       AND sale.committed_sale->>'storageLocationId' = line->>'storageLocationId'
       AND sale.committed_sale->'requestedQuantity' = line->'quantity'`,
    [seller, JSON.stringify(lines)],
  );
  const seen = new Set<number>();
  for (const { position, refused, applied } of result.rows) {
    const line = lines[position]!;
    const sku = acceptedSku(seller, line);
    sales[position] =
      !seen.has(position) &&
      sku &&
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
