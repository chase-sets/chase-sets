import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { managedSql } from "../../ebay-card-origins/read-model/schema";
import { rememberAddedCards } from "../../ebay-card-origins/read-model/store";
import { ebayCertificate, identifyingCertificate } from "../../ebay-connection/domain/condition";
import { addedCardVariation } from "../../ebay-orders/read-model/added-cards";
import { ebayOrderCheckReasonSql } from "../../ebay-orders/read-model/check-reason";
import { stockListSeconds } from "../domain/listing-stock";

type Past = Readonly<{ accountId: string; earlierItemIds: readonly string[] }>;
type Card = Readonly<{
  accountId: string;
  itemId: string;
  /** The number it has now and the one it is about to get: either can be on an eBay listing of it. */
  certificationNumbers: readonly (string | null)[];
}>;

/** Listings these items were added from. A listing that came to be managed stays with its item. */
const addedFromSql = `origin.account_id=$1 AND origin.item_id=ANY($2::text[]) AND origin.status='added' AND NOT ${managedSql}`;

async function readPast(db: PgQueryable, { accountId, earlierItemIds }: Past) {
  const { rows } = await db.query<{ behind: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM channels_ebay_listing_stock origin WHERE ${addedFromSql}) AS behind`,
    [accountId, earlierItemIds],
  );
  return rows[0]!;
}

/** In the order a seller is told of them. */
const refusals = [
  /** A change to one of its listings is on its way, or nobody knows what became of it. */
  "unconfirmed",
  /** An order of it on eBay is not recorded yet, or waits for the seller's answer. */
  "order",
  /** Chase Sets manages its eBay listing, which has not ended. */
  "ebay-managed",
  /** It is for sale on another channel. */
  "channel",
  /** Its eBay listing can't be read, because that account is not connected. */
  "ebay-disconnected",
  /** The eBay listing it was added from ended, and the seller has not said yet whether the card is still there. */
  "ebay-ended",
  /** eBay was not read lately enough to say. */
  "ebay-unread",
  /** It was, but that reading settles nothing: it failed, left something out, or is older than the listing's end. */
  "ebay-unclear",
  /** eBay still has a listing that can be this card. */
  "ebay-live",
] as const;
type ChannelRefusal = (typeof refusals)[number];

/**
 * Why a card can't become another inventory item now: it is for sale on a channel, or that is not known. The one listing
 * that may stay is the seller's own eBay listing it was added from, while the last reading shows it for sale.
 *
 * Any other eBay listing it had counts as live until a whole reading since then rules the card out. It can be up again
 * under another number, and a check matches no card that isn't for sale here. So the listings themselves are asked: none
 * has its certification number, and each without a readable one is known to be something else.
 */
async function readCard(
  db: PgQueryable,
  { accountId, itemId, certificationNumbers }: Card,
  withdrawnListingIds: readonly string[] = [],
) {
  const certificates = certificationNumbers.flatMap((number) => identifyingCertificate(ebayCertificate(number)) ?? []);
  const { rows } = await db.query<
    Record<ChannelRefusal | "ownListing" | "knowsWithdrawn", boolean> & { ebayConnectionId: string | null }
  >(
    `WITH listing AS (
       SELECT listing_id FROM channels_listing_publication_facts WHERE account_id=$1 AND inventory_item_id=$2
       UNION SELECT unnest($3::text[])),
     link AS (
       SELECT link.*,connection.provider_key='ebay' AS ebay,connection.status='disconnected' AS over,
         link.external_listing_id IS NOT NULL AND link.publish_state<>'delisted' AS up
       FROM channels_channel_listing_links link JOIN listing USING(listing_id)
       JOIN channel_connections connection ON connection.connection_id=link.connection_id),
     sale AS (
       SELECT sale.*,sale.variation<>'${addedCardVariation}' AS managed,
         (SELECT link.updated_at FROM channels_channel_listing_links link WHERE link.connection_id=sale.connection_id
           AND link.listing_id=sale.listing_id AND link.publish_state='delisted') AS delisted_at
       FROM channels_ebay_sale_links sale WHERE sale.account_id=$1 AND sale.inventory_item_id=$2),
     stock AS (
       SELECT origin.connection_id,origin.listing_id,origin.listing->>'title' AS title FROM channels_ebay_listing_stock origin
       WHERE origin.account_id=$1 AND origin.item_id=$2 AND origin.status='added' AND NOT ${managedSql}),
     origin AS (
       SELECT origin.*,binding.current_connection_id,EXISTS (SELECT 1 FROM stock
           WHERE stock.connection_id=binding.current_connection_id AND stock.listing_id=origin.external_listing_id)
         AND origin.missing_at IS NULL AND origin.confirmed_at IS NULL AS own
       FROM channels_ebay_card_origins origin
       LEFT JOIN channels_ebay_seller_bindings binding ON binding.binding_id=origin.binding_id
       WHERE origin.account_id=$1 AND origin.item_id=$2),
     /* Listings that are over as far as we know, each with the eBay account to read. */
     past AS (
       SELECT binding.binding_id,coalesce(sale.ended_at,sale.delisted_at) AS since FROM sale
         LEFT JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=sale.connection_id
         WHERE sale.managed
       UNION ALL SELECT record.binding_id,record.disconnected_at FROM link
         LEFT JOIN channels_ebay_disconnect_records record ON record.connection_id=link.connection_id
         WHERE link.ebay AND link.over AND link.up
       UNION ALL SELECT origin.binding_id,origin.missing_at FROM origin WHERE NOT origin.own),
     needed AS (
       SELECT binding_id,since,false AS own,NULL::timestamptz AS seen_at FROM past
       UNION ALL SELECT binding_id,NULL,true,seen_at FROM origin WHERE own),
     reading AS (
       SELECT needed.own,binding.current_connection_id,listing_check.state,
         begun.at>now()-make_interval(secs => $4) AS recent,
         listing_check.state='complete' AND listing_check.result ? 'rows' AND NOT listing_check.result ? 'state'
           AND listing_check.result#>>'{legacy,census}'='complete'
           AND begun.at>coalesce(needed.since,'-infinity') AND begun.at>now()-make_interval(secs => $4)
           /* A reading that was not clear about the seller's own listing leaves it as it was seen before. */
           AND (NOT needed.own OR needed.seen_at>=date_trunc('milliseconds',begun.at)) AS read,
         CASE WHEN needed.own THEN found.same>1 OR (found.same=1 AND found.own_unnumbered) ELSE found.same>0 OR found.unclear>0
           OR coalesce(scan.payload->'heldItems' ? $2,false)
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(scan.payload->'assigned') link
             WHERE link->>'inventoryItemId'=$2 AND NOT EXISTS (SELECT 1 FROM sale
               WHERE sale.managed AND sale.connection_id=link->>'connectionId' AND sale.variation=link->>'variation'
                 AND sale.external_listing_id=link->>'externalListingId' AND sale.ended_at IS NOT NULL)) END AS live
       FROM needed LEFT JOIN channels_ebay_seller_bindings binding ON binding.binding_id=needed.binding_id
       LEFT JOIN channels_ebay_listing_checks listing_check ON listing_check.binding_id=binding.binding_id
         AND listing_check.connection_id=binding.current_connection_id
       CROSS JOIN LATERAL (SELECT listing_check.deadline_at-interval '15 minutes' AS at) begun
       CROSS JOIN LATERAL (
         SELECT count(*) FILTER (WHERE seen->>'certificate'=ANY($5::text[])) AS same,
           /* Then the number is on another listing than the seller's own. */
           coalesce(bool_or(coalesce(seen->>'certificate','') !~ '[1-9]'
             AND EXISTS (SELECT 1 FROM stock WHERE stock.title=seen->>'title')),false) AS own_unnumbered,
           count(*) FILTER (WHERE NOT (
             (cardinality($5::text[])>0 AND coalesce(seen->>'certificate','') ~ '[1-9]')
             OR coalesce(seen->>'status','') IN ('managed','linked')
             OR (seen->>'match'='matched' AND seen->>'blocker' IS NULL) IS TRUE
             /* The seller said that it is none of their stock here. */
             OR (coalesce(seen->>'status',seen->>'match','')='unmatched' AND seen->>'leaveKey' IS NULL))) AS unclear
         FROM jsonb_array_elements(CASE WHEN listing_check.result ? 'rows'
           THEN (listing_check.result->'rows')||coalesce(listing_check.result#>'{legacy,rows}','[]') ELSE '[]' END) seen
         WHERE NOT seen ? 'ended') found
       LEFT JOIN LATERAL (SELECT event.payload FROM event_store_events event
         WHERE event.stream_id='channels.ebay-listing-scan-' || binding.binding_id AND event.for_account_id=$1
           AND event.event_type='channels.ebay-listing-scan.completed'
           AND event.payload->>'connectionId'=binding.current_connection_id
         ORDER BY event.stream_version DESC LIMIT 1) scan ON true)
     SELECT EXISTS (SELECT 1 FROM link WHERE NOT link.over AND (
           EXISTS (SELECT 1 FROM channel_outbound_operations operation
             WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
               AND operation.status IN ('pending','in-flight'))
           OR EXISTS (SELECT 1 FROM channel_outbound_lanes lane
             WHERE lane.connection_id=link.connection_id AND lane.channel_listing_id=link.channel_listing_id
               AND lane.blocked_reason='outcome-unknown')))
         OR EXISTS (SELECT 1 FROM channels_ebay_new_listings queued JOIN listing USING(listing_id)
           WHERE queued.due_at IS NOT NULL AND (queued.publishing_at IS NOT NULL OR queued.lease_id IS NOT NULL))
         OR EXISTS (SELECT 1 FROM reading WHERE reading.state='checking') AS unconfirmed,
       EXISTS (SELECT 1 FROM channels_ebay_order_lines line WHERE line.checked_at IS NULL
         AND (EXISTS (SELECT 1 FROM sale WHERE sale.connection_id=line.connection_id
               AND sale.external_listing_id=line.external_listing_id AND (NOT sale.managed OR sale.variation=line.variation))
           OR EXISTS (SELECT 1 FROM stock WHERE stock.connection_id=line.connection_id AND stock.listing_id=line.external_listing_id))
         AND (line.state IN ('pending','recording') OR ${ebayOrderCheckReasonSql("line")} IS NOT NULL)) AS "order",
       EXISTS (SELECT 1 FROM sale WHERE sale.managed AND sale.ended_at IS NULL AND sale.delisted_at IS NULL)
         OR EXISTS (SELECT 1 FROM link WHERE link.ebay AND link.up AND NOT link.over) AS "ebay-managed",
       EXISTS (SELECT 1 FROM link WHERE NOT link.ebay AND NOT link.over AND link.up AND link.last_desired_intent IS NOT NULL) AS channel,
       EXISTS (SELECT 1 FROM origin WHERE origin.current_connection_id IS NULL)
         OR EXISTS (SELECT 1 FROM reading WHERE reading.current_connection_id IS NULL) AS "ebay-disconnected",
       EXISTS (SELECT 1 FROM origin WHERE origin.missing_at IS NOT NULL AND origin.confirmed_at IS NULL AND NOT ${managedSql}) AS "ebay-ended",
       EXISTS (SELECT 1 FROM reading WHERE reading.recent IS NOT TRUE)
         OR EXISTS (SELECT 1 FROM stock WHERE NOT EXISTS (SELECT 1 FROM origin)) AS "ebay-unread",
       EXISTS (SELECT 1 FROM reading WHERE reading.recent AND reading.read IS NOT TRUE) AS "ebay-unclear",
       EXISTS (SELECT 1 FROM reading WHERE reading.live) AS "ebay-live",
       EXISTS (SELECT 1 FROM stock) AS "ownListing",
       /* Where the seller checks their eBay listings: the account that was not read well enough comes first. */
       coalesce(
         (SELECT current_connection_id FROM reading WHERE current_connection_id IS NOT NULL
           ORDER BY (read AND NOT live) IS TRUE LIMIT 1),
         (SELECT current_connection_id FROM origin WHERE current_connection_id IS NOT NULL LIMIT 1),
         (SELECT connection_id FROM stock LIMIT 1),
         (SELECT connection_id FROM link WHERE ebay AND up AND NOT over LIMIT 1)) AS "ebayConnectionId",
       NOT EXISTS (SELECT 1 FROM unnest($3::text[]) AS given(listing_id) WHERE NOT EXISTS (
         SELECT 1 FROM channels_listing_publication_facts fact
         WHERE fact.listing_id=given.listing_id AND fact.listing_status='withdrawn')) AS "knowsWithdrawn"`,
    [accountId, itemId, withdrawnListingIds, stockListSeconds, certificates],
  );
  const { ownListing, ebayConnectionId, knowsWithdrawn, ...found } = rows[0]!;
  // A publication that starts from older facts could still put the card up, so the withdrawal has to have arrived.
  return {
    refusal: refusals.find((refusal) => found[refusal]) ?? (knowsWithdrawn ? null : "unconfirmed"),
    ownListing,
    ebayConnectionId,
  };
}

/**
 * Where else a graded card is for sale, for a seller who corrects its company, grade or certification number. The card
 * becomes another inventory item then. An eBay listing it was added from is the seller's own: it stays as it is and names
 * the new item from then on.
 */
export function createSlabCorrectionChannelPort(pool: PgTransactionalPool) {
  return {
    readChannels: (card: Card) => readCard(pool, card),

    /**
     * Looks again right before the card moves, after every sale and end that is being recorded. What keeps the card off
     * sale because of its eBay listing then also counts for the new item, from before that exists.
     */
    prepareItem: ({
      accountId,
      fromItemId,
      toItemId,
      certificationNumbers,
      withdrawnListingIds,
    }: Readonly<{
      accountId: string;
      fromItemId: string;
      toItemId: string;
      certificationNumbers: Card["certificationNumbers"];
      withdrawnListingIds: readonly string[];
    }>) =>
      withPgTransaction(pool, async (db) => {
        await rememberAddedCards(db, accountId);
        // Order reads first, as everywhere: they make the sale links.
        await db.query(
          `SELECT 1 FROM channels_ebay_order_reads WHERE connection_id IN (
             SELECT connection_id FROM channels_ebay_listing_stock WHERE account_id=$1 AND item_id=$2
             UNION SELECT connection_id FROM channels_ebay_sale_links WHERE account_id=$1 AND inventory_item_id=$2)
           ORDER BY connection_id FOR UPDATE`,
          [accountId, fromItemId],
        );
        await db.query(
          `SELECT 1 FROM channels_ebay_sale_links WHERE account_id=$1 AND inventory_item_id=$2
           ORDER BY connection_id,external_listing_id,variation FOR UPDATE`,
          [accountId, fromItemId],
        );
        const { refusal } = await readCard(
          db,
          { accountId, itemId: fromItemId, certificationNumbers },
          withdrawnListingIds,
        );
        if (refusal) return refusal;
        // Only the old item is known as managed. Its listing is over by now, so the new item starts as a card that the
        // seller says is here. A reading that finds the listing up again undoes that.
        await db.query(
          `INSERT INTO channels_ebay_card_origins (account_id,item_id,binding_id,external_listing_id,added_at,seen_at,
             missing_at,managed_at,sold_at,confirmed_at)
           SELECT account_id,$3,binding_id,external_listing_id,added_at,seen_at,missing_at,managed_at,sold_at,
             CASE WHEN ${managedSql} THEN coalesce(confirmed_at,greatest(now(),missing_at)) ELSE confirmed_at END
           FROM channels_ebay_card_origins origin WHERE account_id=$1 AND item_id=$2
           ON CONFLICT DO NOTHING`,
          [accountId, fromItemId, toItemId],
        );
        return null;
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
