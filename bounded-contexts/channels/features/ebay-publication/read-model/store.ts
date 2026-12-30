import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import { ebayStockChecks, weighEbaySales } from "../domain/stock";

export type ManagedEbayListing = Readonly<{
  connectionId: string;
  accountId: string;
  listingId: string;
  externalListingId: string;
  externalOfferId: string;
  variation: string;
}>;

export async function readManagedEbayListing(
  db: PgQueryable,
  target: Readonly<{ connectionId: string; channelListingId: string }>,
): Promise<ManagedEbayListing | null> {
  const { rows } = await db.query<ManagedEbayListing>(
    `SELECT sale.connection_id AS "connectionId",sale.account_id AS "accountId",sale.listing_id AS "listingId",
       sale.external_listing_id AS "externalListingId",link.external_offer_id AS "externalOfferId",sale.variation
     FROM channels_channel_listing_links link JOIN channels_ebay_sale_links sale ON sale.connection_id=link.connection_id
       AND sale.external_listing_id=link.external_listing_id AND sale.listing_id=link.listing_id AND sale.ended_at IS NULL
     WHERE link.connection_id=$1 AND link.channel_listing_id=$2 AND link.external_offer_id IS NOT NULL`,
    [target.connectionId, target.channelListingId],
  );
  return rows.length === 1 ? rows[0]! : null;
}

/**
 * Whether anything of the item behind a listing is left to sell anywhere, also what the seller keeps off this channel.
 * Unknown while its facts are missing, for example during a rebuild.
 */
export async function readEbayListingStock(
  db: PgQueryable,
  listing: Pick<ManagedEbayListing, "accountId" | "listingId">,
): Promise<"gone" | "in-stock" | "unknown"> {
  const { rows } = await db.query<{ gone: boolean }>(
    `SELECT item.total_quantity<=(SELECT coalesce(sum(hold.quantity),0) FROM channels_inventory_hold_facts hold
         WHERE hold.item_id=item.item_id AND hold.status='active') AS gone
     FROM channels_listing_publication_facts listing
     JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id
       AND item.account_id=listing.account_id
     WHERE listing.listing_id=$1 AND listing.account_id=$2`,
    [listing.listingId, listing.accountId],
  );
  if (!rows[0]) return "unknown";
  return rows[0].gone ? "gone" : "in-stock";
}

/** Compares eBay's sold count with the orders read so far and keeps what is still open. */
export function recordEbaySoldCount(pool: PgTransactionalPool, listing: ManagedEbayListing, sold: number | null) {
  const identity = [listing.connectionId, listing.externalListingId, listing.variation];
  return withPgTransaction(pool, async (db) => {
    const { rows } = await db.query<{
      sold_base: number;
      unexplained: number | null;
      unexplained_since: Date | null;
      sold_from: Date;
      now: Date;
    }>(
      `SELECT sold_base,unexplained,unexplained_since,coalesce(sold_from,sales_from) AS sold_from,now() AS now
       FROM channels_ebay_sale_links
       WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND ended_at IS NULL FOR UPDATE`,
      identity,
    );
    const row = rows[0];
    if (!row) return null;
    // A line whose variation is unknown might be this one, so it is held back but never counted.
    const lines = await db.query<{ counted: number; open: number; earlier: number }>(
      `SELECT coalesce(sum(quantity) FILTER (WHERE later AND dealt_with AND variation IS NOT NULL),0)::int AS counted,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE later AND NOT dealt_with),0)::int AS open,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE NOT later AND NOT dealt_with),0)::int AS earlier
       FROM (SELECT quantity,variation,sold_at>=$4 AS later,checked_at IS NOT NULL OR state='recorded' AS dealt_with
         FROM channels_ebay_order_lines WHERE connection_id=$1 AND external_listing_id=$2
           AND (variation=$3 OR variation IS NULL) AND NOT cancelled) line`,
      [...identity, row.sold_from],
    );
    const { counted, open, earlier } = lines.rows[0]!;
    const {
      ledger,
      unread: later,
      known,
    } = weighEbaySales(
      {
        base: row.sold_base,
        counted,
        open,
        unexplained:
          row.unexplained && row.unexplained_since ? { quantity: row.unexplained, since: row.unexplained_since } : null,
      },
      sold,
      row.now,
    );
    // An earlier sale the seller still has to answer is in the base already, and is held back as well.
    const unread = later + earlier;
    await db.query(
      `UPDATE channels_ebay_sale_links SET sold_base=$4,unexplained=$5,unexplained_since=$6,
         check_due_at=CASE WHEN $7 THEN now()+make_interval(secs=>$8) END
       WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3`,
      [
        ...identity,
        ledger.base,
        ledger.unexplained?.quantity ?? null,
        ledger.unexplained?.since ?? null,
        unread > 0 || !known,
        ebayStockChecks.recheckMs / 1000,
      ],
    );
    return { unread, known };
  });
}

/**
 * Order lines do not stay forever. Well before they go, what they explain of eBay's sold count moves
 * into the part that needs no order, and the comparison starts after them.
 */
export async function carryEbaySoldCounts(db: PgQueryable) {
  await db.query(
    `UPDATE channels_ebay_sale_links link SET sold_from=now()-make_interval(days=>$2),
       sold_base=link.sold_base+coalesce((SELECT sum(line.quantity) FROM channels_ebay_order_lines line
         WHERE line.connection_id=link.connection_id AND line.external_listing_id=link.external_listing_id
           AND line.variation=link.variation AND NOT line.cancelled
           AND line.sold_at>=coalesce(link.sold_from,link.sales_from) AND line.sold_at<now()-make_interval(days=>$2)),0)::int
     WHERE link.ended_at IS NULL AND coalesce(link.sold_from,link.sales_from)<now()-make_interval(days=>$1)`,
    [ebayStockChecks.carryAfterDays, ebayStockChecks.carryUpToDays],
  );
}

type Waiting = Readonly<{ connectionId: string; channelListingId: string }>;
const activeConnection = `JOIN channel_connections connection ON connection.connection_id=link.connection_id
       AND connection.provider_key='ebay' AND connection.environment=$1 AND connection.status='active'`;
const pendingOperation = (listing: string) =>
  `EXISTS (SELECT 1 FROM channel_outbound_operations operation WHERE operation.connection_id=${listing}.connection_id
       AND operation.channel_listing_id=${listing}.channel_listing_id AND operation.status='pending')`;

/**
 * Listings whose last change failed and that may go again: at once when something newer is waiting,
 * otherwise after a while. One eBay no longer has waits for the next listing check instead.
 *
 * What the channel should show can be nothing while other copies are in stock, and then the last copy selling asks for
 * nothing newer. A listing eBay kept up goes again at once when its stock runs out, because it can be ended now. The
 * margin covers a stock change that was recorded before the refusal and read after it, and ends the repeats when eBay
 * refuses to end the listing too.
 */
export async function readStoppedEbayListings(db: PgQueryable, environment: ChannelEnvironment) {
  const { rows } = await db.query<Waiting & { revision: string; pending: boolean }>(
    `SELECT stopped.connection_id AS "connectionId",stopped.channel_listing_id AS "channelListingId",stopped.revision,
       stopped.pending
     FROM (SELECT lane.*,link.publish_state,link.listing_id,connection.account_id,${pendingOperation("lane")} AS pending
       FROM channel_outbound_lanes lane
       JOIN channels_channel_listing_links link ON link.connection_id=lane.connection_id
         AND link.channel_listing_id=lane.channel_listing_id ${activeConnection}
       WHERE lane.blocked_operation_id IS NOT NULL) stopped
     WHERE stopped.pending OR (stopped.publish_state<>'blocked' AND stopped.blocked_reason<>'not-found'
       AND (stopped.blocked_at<now()-CASE WHEN stopped.blocked_reason='outcome-unknown' THEN interval '5 minutes'
           ELSE make_interval(secs=>$2) END
         OR (stopped.blocked_reason='validation' AND EXISTS (SELECT 1 FROM channels_listing_publication_facts listing
           JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id
             AND item.account_id=listing.account_id
           CROSS JOIN LATERAL (SELECT coalesce(sum(hold.quantity),0) AS quantity,max(hold.updated_at) AS changed_at
             FROM channels_inventory_hold_facts hold WHERE hold.item_id=item.item_id AND hold.status='active') held
           WHERE listing.listing_id=stopped.listing_id AND listing.account_id=stopped.account_id
             AND item.total_quantity<=held.quantity
             AND greatest(item.updated_at,held.changed_at)>stopped.blocked_at-make_interval(secs=>$3)))))
     ORDER BY stopped.blocked_at,stopped.connection_id,stopped.channel_listing_id LIMIT 200`,
    [environment, ebayStockChecks.retryRefusedMs / 1000, ebayStockChecks.stockGoneMarginMs / 1000],
  );
  return rows.map((row) => ({ ...row, revision: Number(row.revision) }));
}

/** Listings to compare with eBay again because a sale had not been read yet. */
export async function readDueEbayStockChecks(db: PgQueryable, environment: ChannelEnvironment) {
  const { rows } = await db.query<
    Waiting & { externalListingId: string; variation: string; dueAt: string; send: boolean }
  >(
    `SELECT sale.connection_id AS "connectionId",link.channel_listing_id AS "channelListingId",
       sale.external_listing_id AS "externalListingId",sale.variation,sale.check_due_at::text AS "dueAt",
       link.publish_state='published' AND NOT ${pendingOperation("link")} AS send
     FROM channels_ebay_sale_links sale
     JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id AND link.listing_id=sale.listing_id
     ${activeConnection}
     WHERE sale.check_due_at<=now() AND sale.ended_at IS NULL
     ORDER BY sale.check_due_at,sale.connection_id,sale.external_listing_id,sale.variation LIMIT 200`,
    [environment],
  );
  return rows;
}

export async function clearEbayStockCheck(
  db: PgQueryable,
  check: Awaited<ReturnType<typeof readDueEbayStockChecks>>[number],
) {
  await db.query(
    `UPDATE channels_ebay_sale_links SET check_due_at=NULL
     WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND check_due_at=$4::timestamptz`,
    [check.connectionId, check.externalListingId, check.variation, check.dueAt],
  );
}
