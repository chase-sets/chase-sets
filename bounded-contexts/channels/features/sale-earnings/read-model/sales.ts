import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { HistoricalOrder } from "../../tcgplayer-orders/domain/history";
import { ambiguousLineIndexes, tcgplayerOrderLineIdentity } from "../../tcgplayer-orders/domain/contracts";
import type { SoldLine } from "../domain/earnings";

/** The seller's TCGplayer orders sold in the last `days` days and not cancelled, newest first. */
export async function readSoldOrders(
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

/** Every TCGplayer connection the account ever had: an old one still holds the sales it recorded. */
export async function readTcgplayerConnections(db: PgQueryable, accountId: string): Promise<readonly string[]> {
  const { rows } = await db.query<{ connection_id: string }>(
    "SELECT connection_id FROM channel_connections WHERE account_id=$1 AND provider_key='tcgplayer' ORDER BY connection_id",
    [accountId],
  );
  return rows.map((row) => row.connection_id);
}

type LineRow = { identity: string; item_id: string; event_id: string; complete: boolean };

/** The stock each order's lines took, or null for a line whose sale was not recorded here. */
export async function readSoldLines(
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
