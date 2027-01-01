import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { managedSql } from "../../ebay-card-origins/read-model/schema";
import { rememberAddedCards } from "../../ebay-card-origins/read-model/store";
import { addedCardVariation } from "../../ebay-orders/read-model/added-cards";

type Past = Readonly<{ accountId: string; earlierItemIds: readonly string[] }>;

/** Listings these items were added from. A listing that came to be managed stays with its item. */
const addedFromSql = `origin.account_id=$1 AND origin.item_id=ANY($2::text[]) AND origin.status='added' AND NOT ${managedSql}`;

async function readPast(db: PgQueryable, { accountId, earlierItemIds }: Past) {
  const { rows } = await db.query<{ behind: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM channels_ebay_listing_stock origin WHERE ${addedFromSql}) AS behind`,
    [accountId, earlierItemIds],
  );
  return rows[0]!;
}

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
      // only waits is dropped once it is known to be withdrawn. Nothing waits for an eBay listing that is managed: it may
      // only end once its item is empty, and `prepareItem` keeps the new item off sale until then.
      const { rows } = await pool.query<{
        managed: boolean;
        listed: boolean;
        knowsWithdrawn: boolean;
        ownListing: boolean;
      }>(
        `WITH listing AS (
           SELECT listing_id FROM channels_listing_publication_facts WHERE account_id=$1 AND inventory_item_id=$2
           UNION SELECT unnest($3::text[])),
         open_link AS (
           SELECT link.* FROM channels_channel_listing_links link JOIN listing USING(listing_id)
           JOIN channel_connections connection ON connection.connection_id=link.connection_id
             AND connection.status<>'disconnected'
           WHERE NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links sale WHERE sale.connection_id=link.connection_id
             AND sale.listing_id=link.listing_id AND sale.variation<>'${addedCardVariation}'))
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
         EXISTS (SELECT 1 FROM channels_ebay_sale_links sale WHERE sale.account_id=$1 AND sale.inventory_item_id=$2
           AND sale.variation<>'${addedCardVariation}' AND sale.ended_at IS NULL) AS listed,
         NOT EXISTS (SELECT 1 FROM unnest($3::text[]) AS given(listing_id) WHERE NOT EXISTS (
           SELECT 1 FROM channels_listing_publication_facts fact
           WHERE fact.listing_id=given.listing_id AND fact.listing_status='withdrawn')) AS "knowsWithdrawn",
         EXISTS (SELECT 1 FROM channels_ebay_listing_stock origin
           WHERE origin.account_id=$1 AND origin.item_id=$2 AND origin.status='added' AND NOT ${managedSql}) AS "ownListing"`,
        [accountId, itemId, withdrawnListingIds],
      );
      return rows[0]!;
    },

    /**
     * The new item may not go on sale where the old one may not. Without a row nothing stands against it, so it gets its
     * own before it exists. Pauses stay with the old item's listings. An eBay listing that is managed for the old item
     * comes first: it stands against the new one until it is over, whatever the seller said about an earlier listing.
     */
    prepareItem: ({
      accountId,
      fromItemId,
      toItemId,
    }: Readonly<{ accountId: string; fromItemId: string; toItemId: string }>) =>
      withPgTransaction(pool, async (db) => {
        await rememberAddedCards(db, accountId);
        await db.query(
          `INSERT INTO channels_ebay_card_origins (account_id,item_id,binding_id,external_listing_id,added_at)
           SELECT sale.account_id,$3,binding.binding_id,sale.external_listing_id,now() FROM channels_ebay_sale_links sale
           JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=sale.connection_id
             AND binding.account_id=sale.account_id
           WHERE sale.account_id=$1 AND sale.inventory_item_id=$2 AND sale.variation<>'${addedCardVariation}'
             AND (sale.ended_at IS NULL OR EXISTS (SELECT 1 FROM channels_ebay_card_origins origin
               WHERE origin.account_id=$1 AND origin.item_id=$2))
           ORDER BY sale.ended_at DESC NULLS FIRST,sale.external_listing_id LIMIT 1
           ON CONFLICT DO NOTHING`,
          [accountId, fromItemId, toItemId],
        );
        await db.query(
          `INSERT INTO channels_ebay_card_origins (account_id,item_id,binding_id,external_listing_id,added_at,seen_at,
             missing_at,managed_at,sold_at,confirmed_at)
           SELECT account_id,$3,binding_id,external_listing_id,added_at,seen_at,missing_at,managed_at,sold_at,confirmed_at
           FROM channels_ebay_card_origins origin WHERE origin.account_id=$1 AND origin.item_id=$2 AND NOT ${managedSql}
           ON CONFLICT DO NOTHING`,
          [accountId, fromItemId, toItemId],
        );
      }),

    readEarlierItems: (past: Past) => readPast(pool, past),

    /**
     * Safe to repeat. What eBay's photos became for the old draft goes too, so they can be asked for again. A sale that
     * is being recorded keeps its item until it is done, because Inventory knows it by that item.
     */
    moveAddedListing: ({ accountId, itemId, earlierItemIds }: Past & Readonly<{ itemId: string }>) =>
      withPgTransaction(pool, async (db) => {
        const past = [accountId, earlierItemIds];
        // Order reads first, as everywhere: they make the sale links.
        await db.query(
          `SELECT 1 FROM channels_ebay_order_reads WHERE connection_id IN (
             SELECT origin.connection_id FROM channels_ebay_listing_stock origin WHERE ${addedFromSql})
           ORDER BY connection_id FOR UPDATE`,
          past,
        );
        const { rows } = await db.query<{ connection_id: string; listing_id: string }>(
          `UPDATE channels_ebay_listing_stock origin SET item_id=$3 WHERE ${addedFromSql}
             AND NOT EXISTS (SELECT 1 FROM channels_ebay_order_lines line
               WHERE line.connection_id=origin.connection_id AND line.external_listing_id=origin.listing_id
                 AND line.checked_at IS NULL AND line.state IN ('pending','recording','unmapped'))
           RETURNING origin.connection_id,origin.listing_id`,
          [...past, itemId],
        );
        for (const { connection_id, listing_id } of rows) {
          await db.query(
            `UPDATE channels_ebay_sale_links SET inventory_item_id=$5
             WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND inventory_item_id=ANY($4::text[])`,
            [connection_id, listing_id, addedCardVariation, earlierItemIds, itemId],
          );
          await db.query("DELETE FROM channels_ebay_listing_photos WHERE connection_id=$1 AND listing_id=$2", [
            connection_id,
            listing_id,
          ]);
        }
        return readPast(db, { accountId, earlierItemIds });
      }),
  };
}
