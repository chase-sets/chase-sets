import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { HistoricalOrder } from "../../tcgplayer-orders/domain/history";
import { ambiguousLineIndexes, tcgplayerOrderLineIdentity } from "../../tcgplayer-orders/domain/contracts";
import type { EbayOrderTotals } from "../../ebay-orders/domain/totals";
import type { ChannelSale, SaleChannel, SoldLine } from "../domain/earnings";

/** A sale, and the stock each of its lines took: null for a line whose sale was not recorded here. */
export type SoldOrder = Readonly<{
  sale: ChannelSale;
  lines: readonly (SoldLine | null)[];
  /** The channel says the seller sent it. */
  shipped: boolean;
  /** What its labels cost, for a sale whose own record says. Null while that is not settled. */
  postage?: number | null;
}>;
type Connections = Readonly<Record<SaleChannel, readonly string[]>>;

const shippedStatuses: ReadonlySet<HistoricalOrder["status"]> = new Set(["shipped", "delivered", "completed"]);

/** Every connection the account ever had: an old one still holds the sales it recorded. */
export async function readSaleConnections(db: PgQueryable, accountId: string): Promise<Connections> {
  const { rows } = await db.query<{ connection_id: string; provider_key: SaleChannel }>(
    `SELECT connection_id,provider_key FROM channel_connections
      WHERE account_id=$1 AND provider_key IN ('tcgplayer','ebay') ORDER BY connection_id`,
    [accountId],
  );
  const of = (channel: SaleChannel) =>
    rows.filter((row) => row.provider_key === channel).map((row) => row.connection_id);
  return { tcgplayer: of("tcgplayer"), ebay: of("ebay"), "chase-sets": [] };
}

/** The newest orders each connected channel sold in the last `days` days and did not cancel, at most `limit` of each. */
export async function readSoldOrders(
  db: PgQueryable,
  accountId: string,
  connections: Connections,
  days: number,
  limit: number,
): Promise<readonly SoldOrder[]> {
  const orders = await readTcgplayerOrders(db, accountId, days, limit);
  const lines = await readSoldLines(db, connections.tcgplayer, orders);
  const tcgplayer = orders.map(
    (order, index): SoldOrder => ({
      sale: {
        channel: "tcgplayer",
        orderNumber: order.orderNumber,
        soldAt: order.soldAt,
        quantity: order.lines.reduce((count, line) => count + line.quantity, 0),
        gross: order.gross,
        fees: order.fees,
        refund: order.refund ?? 0,
      },
      lines: lines[index]!,
      shipped: shippedStatuses.has(order.status),
    }),
  );
  return [...tcgplayer, ...(await readEbayOrders(db, accountId, connections.ebay, days, limit))];
}

type EbayRow = {
  order_id: string;
  sold_at: Date;
  quantity: number;
  totals: EbayOrderTotals | null;
  lines: readonly (SoldLine | null)[];
  left_open_list: boolean;
};

/** eBay orders that sold stock managed here. A line eBay changed since took another count than the order says. */
async function readEbayOrders(
  db: PgQueryable,
  accountId: string,
  connections: readonly string[],
  days: number,
  limit: number,
): Promise<readonly SoldOrder[]> {
  if (!connections.length) return [];
  const { rows } = await db.query<EbayRow>(
    `SELECT order_id,min(sold_at) AS sold_at,coalesce(sum(quantity),0)::int AS quantity,
            (array_agg(order_totals) FILTER (WHERE order_totals IS NOT NULL))[1] AS totals,
            jsonb_agg(CASE WHEN committed_sale->>'inventoryAdjustmentEventId' IS NOT NULL THEN jsonb_build_object(
              'itemId',committed_sale->>'inventoryItemId',
              'eventId',committed_sale->>'inventoryAdjustmentEventId',
              'complete',committed_sale->'appliedQuantity' = committed_sale->'requestedQuantity'
                AND detail IS DISTINCT FROM 'quantity-changed') END ORDER BY line_item_id) AS lines,
            EXISTS (SELECT 1 FROM channel_fulfillment_orders listed
              WHERE listed.connection_id=channels_ebay_order_lines.connection_id AND listed.order_reference=order_id
                AND listed.status='active' AND listed.provider_order_status->>'value'='closed') AS left_open_list
       FROM channels_ebay_order_lines
      WHERE connection_id=ANY($4::text[]) AND account_id=$1 AND sold_at >= now() - make_interval(days => $2)
      GROUP BY connection_id,order_id HAVING NOT bool_or(cancelled)
      ORDER BY min(sold_at) DESC,order_id LIMIT $3`,
    [accountId, days, limit, connections],
  );
  return rows.map(({ order_id, sold_at, quantity, totals, lines, left_open_list }) => ({
    sale: {
      channel: "ebay",
      orderNumber: order_id,
      soldAt: sold_at.toISOString(),
      quantity: totals?.quantity ?? quantity,
      gross: totals?.gross ?? null,
      fees: totals?.fees ?? null,
      refund: totals?.refund ?? null,
    },
    // The order sold units these lines do not hold, from stock kept elsewhere, so its whole cost is not known.
    lines: totals?.quantity === quantity ? lines : [...lines, null],
    // An order also leaves eBay's open list when it is refunded in full before it ships.
    shipped: left_open_list && (totals?.refund ?? 0) < (totals?.gross ?? 0),
  }));
}

async function readTcgplayerOrders(
  db: PgQueryable,
  accountId: string,
  days: number,
  limit: number,
): Promise<readonly HistoricalOrder[]> {
  const { rows } = await db.query<{ facts: HistoricalOrder }>(
    `SELECT facts FROM channel_order_history
      WHERE account_id=$1 AND sold_at >= now() - make_interval(days => $2) AND facts->>'status' <> 'cancelled'
      ORDER BY sold_at DESC, order_number LIMIT $3`,
    [accountId, days, limit],
  );
  return rows.map((row) => row.facts);
}

type LineRow = { identity: string; item_id: string; event_id: string; complete: boolean };

async function readSoldLines(
  db: PgQueryable,
  connections: readonly string[],
  orders: readonly HistoricalOrder[],
): Promise<readonly (readonly (SoldLine | null)[])[]> {
  const identities = orders.map((order) => {
    const ambiguous = ambiguousLineIndexes(order);
    return order.lines.map((line, index) =>
      ambiguous.has(index) ? null : tcgplayerOrderLineIdentity(order.orderNumber, line),
    );
  });
  const asked = identities.flat().filter((identity) => identity !== null);
  const { rows } =
    connections.length && asked.length
      ? await db.query<LineRow>(
          `SELECT committed_sale->'saleKey'->>'orderLineIdentity' AS identity,
                  committed_sale->>'inventoryItemId' AS item_id,
                  committed_sale->>'inventoryAdjustmentEventId' AS event_id,
                  committed_sale->'appliedQuantity' = committed_sale->'requestedQuantity' AS complete
             FROM channel_order_lines
            WHERE connection_id=ANY($1::text[]) AND committed_sale->'saleKey'->>'providerKey'='tcgplayer'
              AND committed_sale->'saleKey'->>'orderLineIdentity'=ANY($2::text[])
              AND committed_sale->>'inventoryAdjustmentEventId' IS NOT NULL`,
          [connections, asked],
        )
      : { rows: [] };
  const taken = new Map<string, SoldLine | null>();
  for (const { identity, item_id, event_id, complete } of rows) {
    const line = { itemId: item_id, eventId: event_id, complete };
    // Two connections can both have recorded the line, against different stock. Neither is known to be the right one.
    taken.set(identity, taken.has(identity) && taken.get(identity)?.eventId !== event_id ? null : line);
  }
  return identities.map((lines) => lines.map((identity) => (identity === null ? null : (taken.get(identity) ?? null))));
}
