import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { addedCardVariation } from "../../ebay-orders/read-model/added-cards";

/**
 * Where else a graded card is for sale, for a seller who corrects its company, grade or certification number.
 *
 * The card becomes another inventory item then, so nothing Chase Sets put up for the old one may still sell it. An eBay
 * listing the card was added from is the seller's own: it stays as it is and names the new item from then on.
 */
export function createSlabCorrectionChannelPort(pool: PgTransactionalPool) {
  return {
    readChannels: async ({
      accountId,
      itemId,
      withdrawnListingIds,
    }: Readonly<{ accountId: string; itemId: string; withdrawnListingIds: readonly string[] }>) => {
      // A listing on its way to eBay counts from the moment a worker has it, because eBay may have it by then. One that
      // only waits is dropped once it is known to be withdrawn.
      const { rows } = await pool.query<{ managed: boolean; knowsWithdrawn: boolean; ownListing: boolean }>(
        `WITH listing AS (
           SELECT listing_id FROM channels_listing_publication_facts WHERE account_id=$1 AND inventory_item_id=$2
           UNION SELECT unnest($3::text[])),
         open_link AS (
           SELECT link.* FROM channels_channel_listing_links link JOIN listing USING(listing_id)
           JOIN channel_connections connection ON connection.connection_id=link.connection_id
             AND connection.status<>'disconnected')
         SELECT EXISTS (SELECT 1 FROM open_link link
             WHERE (link.external_listing_id IS NOT NULL AND link.last_desired_intent IS NOT NULL
                 AND link.publish_state<>'delisted')
               OR EXISTS (SELECT 1 FROM channel_outbound_operations operation
                 WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
                   AND operation.status IN ('pending','in-flight') AND operation.operation_kind<>'delist')
               OR EXISTS (SELECT 1 FROM channel_outbound_lanes lane
                 WHERE lane.connection_id=link.connection_id AND lane.channel_listing_id=link.channel_listing_id
                   AND lane.blocked_reason='outcome-unknown'))
           OR EXISTS (SELECT 1 FROM channels_ebay_new_listings queued JOIN listing USING(listing_id)
             WHERE queued.due_at IS NOT NULL AND (queued.publishing_at IS NOT NULL OR queued.lease_id IS NOT NULL)) AS managed,
         NOT EXISTS (SELECT 1 FROM unnest($3::text[]) AS given(listing_id) WHERE NOT EXISTS (
           SELECT 1 FROM channels_listing_publication_facts fact
           WHERE fact.listing_id=given.listing_id AND fact.listing_status='withdrawn')) AS "knowsWithdrawn",
         EXISTS (SELECT 1 FROM channels_ebay_listing_stock stock
           WHERE stock.account_id=$1 AND stock.item_id=$2 AND stock.status='added') AS "ownListing"`,
        [accountId, itemId, withdrawnListingIds],
      );
      return rows[0]!;
    },

    /** Safe to repeat. What eBay's photos became for the old draft goes too, so they can be asked for again. */
    moveAddedListing: ({
      accountId,
      fromItemId,
      toItemId,
    }: Readonly<{ accountId: string; fromItemId: string; toItemId: string }>) =>
      withPgTransaction(pool, async (db) => {
        const { rows } = await db.query<{ connection_id: string; listing_id: string }>(
          `UPDATE channels_ebay_listing_stock SET item_id=$3
           WHERE account_id=$1 AND item_id=$2 AND status='added' RETURNING connection_id,listing_id`,
          [accountId, fromItemId, toItemId],
        );
        for (const { connection_id, listing_id } of rows) {
          await db.query(
            `UPDATE channels_ebay_sale_links SET inventory_item_id=$5
             WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND inventory_item_id=$4`,
            [connection_id, listing_id, addedCardVariation, fromItemId, toItemId],
          );
          await db.query("DELETE FROM channels_ebay_listing_photos WHERE connection_id=$1 AND listing_id=$2", [
            connection_id,
            listing_id,
          ]);
        }
      }),
  };
}
