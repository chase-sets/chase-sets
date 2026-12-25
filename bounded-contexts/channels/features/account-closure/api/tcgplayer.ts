import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ConnectionEpochs } from "../../connections/api/owner-epochs";
import type { ConnectorFeedServices } from "../../connector-feed/api/runtime";
import { closeTcgplayerSellerAccount } from "../../tcgplayer-orders/read-model/seller-binding";
import type { ConnectionClosure } from "./account-closure";

type Scope = Readonly<{ by: "account" | "connections"; where: (value: string) => string }>;
const account: Scope = { by: "account", where: (value) => `account_id=${value}` };
const connections: Scope = { by: "connections", where: (value) => `connection_id=ANY(${value}::text[])` };

/**
 * What a closed account leaves in Channels that nobody needs again: buyer names and addresses, copies of the
 * seller's TCGplayer inventory, imported order history and the work queue behind them. Children come first.
 * The README lists what stays and why.
 */
const deleted: readonly (readonly [table: string, scope: Scope])[] = [
  [
    "channel_connector_inbound_payloads",
    {
      by: "connections",
      where: (value) =>
        `provider_event_id IN (SELECT provider_event_id FROM channel_connector_inbound_events
          WHERE ${connections.where(value)})`,
    },
  ],
  [
    "channel_inventory_snapshot_rows",
    {
      by: "connections",
      where: (value) =>
        `snapshot_id IN (SELECT snapshot_id FROM channel_inventory_snapshots WHERE ${connections.where(value)})`,
    },
  ],
  ["channel_inventory_snapshots", connections],
  ["channel_export_schema_pins", connections],
  ["channel_order_history_revisions", account],
  ["channel_order_history", account],
  ["channel_order_history_files", account],
  ["channel_order_history_members", connections],
  ["channel_order_history_scans", connections],
  ["channel_connector_sku_read_claims", connections],
  ["channel_connector_dispatch_windows", connections],
  ["channel_order_pull_chunks", connections],
  ["channel_order_pull_operations", connections],
  ["channel_order_pull_schedules", connections],
  ["channel_live_export_operations", connections],
  ["channel_live_export_schedules", connections],
  ["channel_ready_to_ship_canaries", connections],
];

const clearedSql = `SELECT EXISTS (SELECT 1 FROM channel_tcgplayer_seller_binding_accounts
    WHERE account_id=$1 AND closed_at IS NOT NULL)
  ${deleted
    .map(
      ([table, scope]) =>
        `AND NOT EXISTS (SELECT 1 FROM ${table} WHERE ${scope.where(scope.by === "account" ? "$1" : "$2")})`,
    )
    .join("\n  ")} AS cleared`;

/**
 * Ends a closed Chase Sets account's TCGplayer connections. The seller's extension loses its pairing and grant, so
 * it gets no more work and nothing it sends later is accepted. Nothing here contacts TCGplayer.
 */
export function createTcgplayerAccountClosure(deps: {
  db: PgTransactionalPool;
  connectionEpochs: ConnectionEpochs;
  connectorFeed: Pick<ConnectorFeedServices, "disconnectChannelConnectionInTransaction">;
  context: (accountId: string) => EventStoreContext;
  batchRows?: number;
  maxBatches?: number;
}): ConnectionClosure {
  const { batchRows = 5_000, maxBatches = 200 } = deps;
  // Read from the connection's own events: its projected row can lag behind a connection made just before closure.
  async function readConnections(accountId: string) {
    const { rows } = await deps.db.query<{ connection_id: string; ended: boolean }>(
      `SELECT opened.payload->>'connectionId' AS connection_id,
         EXISTS (SELECT 1 FROM event_store_events ended WHERE ended.stream_id=opened.stream_id
           AND ended.event_type='channels.connection.disconnected') AS ended
       FROM event_store_events opened
       WHERE opened.event_type='channels.connection.connected' AND opened.payload->>'accountId'=$1
         AND opened.payload->>'providerKey'='tcgplayer'
       ORDER BY opened.global_position`,
      [accountId],
    );
    return rows;
  }
  async function reportUnreadOrders(connectionIds: readonly string[]) {
    const { rows } = await deps.db.query<{ connection_id: string; orders: number }>(
      `SELECT event.connection_id,count(DISTINCT event.provider_object_reference)::int AS orders
       FROM channel_connector_inbound_events event JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
       WHERE event.connection_id=ANY($1::text[]) AND event.event_kind='order'
         AND payload.payload#>>'{records,0,kind}'='order'
         AND NOT EXISTS (SELECT 1 FROM channel_order_observations read
           WHERE read.provider_event_id=event.provider_event_id)
       GROUP BY event.connection_id ORDER BY event.connection_id`,
      [connectionIds],
    );
    for (const row of rows)
      console.warn("[channels] an account closure forgets unread TCGplayer orders", {
        connectionId: row.connection_id,
        orders: row.orders,
      });
  }
  // Outside the connection's lock and in short steps: a large shop has millions of inventory rows.
  async function deleteData(accountId: string, connectionIds: readonly string[]) {
    let batches = 0;
    for (const [table, scope] of deleted) {
      let rows: number;
      do {
        if (batches++ === maxBatches)
          throw createTransientProjectionError("Account closure has more TCGplayer data to delete.");
        const result = await deps.db.query(
          `DELETE FROM ${table} WHERE ctid=ANY(ARRAY(
             SELECT ctid FROM ${table} WHERE ${scope.where("$1")} LIMIT ${batchRows}))`,
          [scope.by === "account" ? accountId : connectionIds],
        );
        rows = result.rowCount ?? 0;
      } while (rows === batchRows);
    }
  }
  async function clear(accountId: string) {
    const ended: string[] = [];
    const faults: unknown[] = [];
    for (const { connection_id: connectionId, ended: already } of await readConnections(accountId))
      try {
        if (!already)
          await deps.connectionEpochs.transaction([`connection/${connectionId}`], (db) =>
            deps.connectorFeed.disconnectChannelConnectionInTransaction(
              db,
              { accountId, connectionId },
              deps.context(accountId),
              "unconfirmed",
            ),
          );
        ended.push(connectionId);
      } catch (error) {
        faults.push(error);
      }
    await reportUnreadOrders(ended);
    await deleteData(accountId, ended);
    if (faults.length) throw faults[0];
  }
  return {
    refuse: closeTcgplayerSellerAccount,
    clear,
    async cleared(accountId) {
      const known = await readConnections(accountId);
      if (known.some((row) => !row.ended)) return false;
      const { rows } = await deps.db.query<{ cleared: boolean }>(clearedSql, [
        accountId,
        known.map((row) => row.connection_id),
      ]);
      return rows[0]!.cleared;
    },
  };
}
