import type { PgQueryable, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type {
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentStatus,
  CommittedExternalChannelSalePayload,
} from "@chase-sets/event-core/public-event-payloads";
import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import { publishOrderFulfillment } from "../../order-fulfillment-observations/api/publish";
import { openEbayOrderSql } from "../../order-fulfillment-observations/read-model/schema";
import { ebayOrderReadiness, type EbayLineSale, type EbayOpenOrder, type EbayOrderReadiness } from "../domain/shipping";
import { holdEbayOrderRead, type EbayOrderReadJob } from "./store";

type KnownOrder = Readonly<{
  order_reference: string;
  status: ChannelOrderFulfillmentStatus;
  accepted: boolean;
  readiness: EbayOrderReadiness | null;
}>;
type SoldLine = Omit<EbayLineSale, "committed"> &
  Readonly<{
    orderId: string;
    sale: CommittedExternalChannelSalePayload | null;
    productId: string | null;
    catalogItemId: string | null;
    title: string | null;
  }>;

/**
 * Applies the list of orders eBay still waits for. Orders that can be prepared here are handed to
 * Fulfillment once, and an order that left the list is shipped, cancelled or refunded.
 */
export async function saveEbayOpenOrders(
  db: PgQueryable,
  store: Pick<PostgresEventStore, "appendToStreamInTransaction">,
  job: EbayOrderReadJob,
  orders: readonly EbayOpenOrder[],
) {
  await holdEbayOrderRead(db, job);
  const open = new Map(orders.map((order) => [order.orderId, order]));
  const known = new Map(
    (
      await db.query<KnownOrder>(
        `SELECT order_reference,status,accepted_at IS NOT NULL AS accepted,provider_order_status->>'value' AS readiness
         FROM channel_fulfillment_orders WHERE connection_id=$1 AND order_reference=ANY($2::text[])
         UNION SELECT order_reference,status,accepted_at IS NOT NULL,provider_order_status->>'value'
         FROM channel_fulfillment_orders WHERE connection_id=$1 AND ${openEbayOrderSql}`,
        [job.connectionId, [...open.keys()]],
      )
    ).rows.map((row) => [row.order_reference, row]),
  );
  const orderIds = [...new Set([...open.keys(), ...known.keys()])].sort();
  if (!orderIds.length) return;
  const sales = await db.query<SoldLine>(
    `SELECT line.order_id AS "orderId",line.line_item_id AS "lineItemId",line.state,line.detail,line.quantity,
       line.cancelled,line.checked_at IS NOT NULL AS checked,line.committed_sale AS sale,item.product_id AS "productId",
       listing.catalog_item_id AS "catalogItemId",listing.item_title AS title
     FROM channels_ebay_order_lines line
     LEFT JOIN channel_fulfillment_item_facts item ON item.item_id=line.committed_sale->>'inventoryItemId'
       AND item.account_id=line.account_id
     LEFT JOIN LATERAL (SELECT catalog_item_id,item_title FROM channels_listing_publication_facts facts
       WHERE facts.inventory_item_id=line.committed_sale->>'inventoryItemId' AND facts.account_id=line.account_id
         AND facts.item_title IS NOT NULL ORDER BY facts.listing_id LIMIT 1) listing ON true
     WHERE line.connection_id=$1 AND line.order_id=ANY($2::text[])`,
    [job.connectionId, orderIds],
  );
  const sold = new Map<string, SoldLine[]>();
  for (const line of sales.rows) sold.set(line.orderId, [...(sold.get(line.orderId) ?? []), line]);
  for (const orderId of orderIds) {
    const order = open.get(orderId);
    const prior = known.get(orderId);
    const lines = sold.get(orderId) ?? [];
    // Nothing in it was sold from stock managed here.
    if (!lines.length && !prior) continue;
    const status = prior && prior.status !== "active" ? prior.status : (order?.status ?? endedAs(lines));
    let readiness: EbayOrderReadiness =
      order && status === "active"
        ? ebayOrderReadiness(
            order,
            lines.map((line) => ({ ...line, committed: line.sale !== null })),
          )
        : "closed";
    const accept = order && readiness === "ready" && !prior?.accepted ? acceptance(job, order, lines) : null;
    // The item's name or product has not arrived from Marketplace or Inventory yet.
    if (readiness === "ready" && !prior?.accepted && !accept) readiness = "waiting";
    if (prior?.readiness === readiness && prior.status === status && !accept) continue;
    await db.query(
      `INSERT INTO channel_fulfillment_orders
       (connection_id,order_reference,account_id,status,last_sequence,accepted_at,provider_order_status)
       VALUES($1,$2,$3,$4,0,$5,$6::jsonb) ON CONFLICT(connection_id,order_reference) DO UPDATE
       SET status=$4,accepted_at=coalesce(channel_fulfillment_orders.accepted_at,$5),provider_order_status=$6::jsonb,
         revision=channel_fulfillment_orders.revision+1`,
      [
        job.connectionId,
        orderId,
        job.accountId,
        status,
        accept?.acceptedAt ?? null,
        JSON.stringify({ surface: "ebay", value: readiness }),
      ],
    );
    if (accept)
      await publishOrderFulfillment(db, store, {
        eventType: "channels.order-fulfillment-observation.accepted",
        payload: accept,
      });
    else if (prior?.accepted && prior.status !== status)
      await publishOrderFulfillment(db, store, {
        eventType: "channels.order-fulfillment-observation.status-changed",
        payload: { ...identity(job, orderId), status },
      });
  }
}

/** How an order that left eBay's list ended, by its sales. It shipped unless they say otherwise. */
function endedAs(lines: readonly SoldLine[]): ChannelOrderFulfillmentStatus {
  if (lines.some((line) => line.cancelled)) return "cancelled";
  return lines.length && lines.every((line) => line.detail === "refunded") ? "refunded" : "active";
}

const identity = (job: EbayOrderReadJob, orderId: string) => ({
  accountId: job.accountId,
  connectionId: job.connectionId,
  providerKey: "ebay",
  externalOrderReference: orderId,
});

function acceptance(
  job: EbayOrderReadJob,
  order: EbayOpenOrder,
  sold: readonly SoldLine[],
): ChannelOrderFulfillmentAcceptedPayload | null {
  const lines: ChannelOrderFulfillmentAcceptedPayload["lines"][number][] = [];
  let product = 0n;
  for (const { lineItemId, quantity, unitPriceAmount } of order.lines) {
    const line = sold.find((candidate) => candidate.lineItemId === lineItemId);
    if (!line?.sale || !line.productId || !line.catalogItemId || !line.title || !quantity || !unitPriceAmount)
      return null;
    product += moneyToCents(unitPriceAmount) * BigInt(quantity);
    lines.push({
      saleKey: line.sale.saleKey,
      inventoryItemId: line.sale.inventoryItemId,
      storageLocationId: line.sale.storageLocationId,
      catalogItemId: line.catalogItemId,
      productId: line.productId,
      itemTitle: line.title,
      quantity,
      unitPriceAmount,
    });
  }
  return {
    ...identity(job, order.orderId),
    status: "active",
    orderedAt: order.orderedAt,
    acceptedAt: job.now.toISOString(),
    shippingOption: order.shippingOption,
    // eBay keeps the buyer's address. It is read there each time a label or slip is made.
    shipTo: null,
    label: order.label,
    lines,
    productAmount: centsToMoneyAmount(product),
    shippingAmount: order.shippingAmount,
    currencyCode: "USD",
  };
}
