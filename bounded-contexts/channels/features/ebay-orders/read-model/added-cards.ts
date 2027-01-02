import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { stockDraftSql } from "../../ebay-listing-stock/read-model/store";
import { ebayOrderReading, type EbayOrderLine } from "../domain/orders";
import type { EbayOrderReadJob } from "./store";

/**
 * Stands for the SKU on the sale link of a card that was added from its eBay listing. Chase Sets does not manage that
 * listing, but it knows which item it sells, with or without a SKU. No real SKU has this value, because those are hashes.
 */
export const addedCardVariation = "added";

const askBackSql = `interval '${ebayOrderReading.addedAskBackMs / 1000} seconds'`;

/** From when orders may hold a card that was added from an eBay listing, for one `connection` in SQL. */
export const addedCardsCountFromSql = (connection: string) => `(SELECT min(stock.updated_at)-${askBackSql}
  FROM channels_ebay_listing_stock stock WHERE stock.connection_id=${connection} AND stock.status='added')`;

/**
 * Has orders read for sellers with a card that was added from an eBay listing, also when Chase Sets never managed a
 * listing of theirs. The first read goes back to before the card was added, so nothing is lost by coming to this later.
 */
export async function startAddedCardSales(db: PgQueryable) {
  // A disconnect locks the binding first too, so no row is left behind for a connection that just ended.
  await db.query(
    `INSERT INTO channels_ebay_order_reads(connection_id,account_id)
     SELECT binding.current_connection_id,binding.account_id FROM channels_ebay_seller_bindings binding
     WHERE binding.capabilities ? 'orders'
       AND EXISTS (SELECT 1 FROM channels_ebay_listing_stock stock WHERE stock.connection_id=binding.current_connection_id
         AND stock.account_id=binding.account_id AND stock.status='added')
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_order_reads reads WHERE reads.connection_id=binding.current_connection_id)
     FOR SHARE OF binding SKIP LOCKED ON CONFLICT DO NOTHING`,
  );
}

/**
 * Links a listing that a card was added from to that card once it sold, so its orders are recorded and shipped like any
 * other. Nothing is managed on eBay through the link. It has always been over, so nobody is told that the listing just
 * ended. By itself it asks the seller about each sale; see `findCountedCards`. A card whose stock is not known here yet
 * waits for the next read.
 */
async function linkSoldCards(db: PgQueryable, job: EbayOrderReadJob, lines: readonly EbayOrderLine[]) {
  const sold = lines.filter((line) => !line.cancelled);
  if (!sold.length) return;
  await db.query(
    `INSERT INTO channels_ebay_sale_links
     (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from,ended_at)
     SELECT stock.connection_id,stock.listing_id,$3,stock.account_id,${stockDraftSql},stock.item_id,
       stock.updated_at-${askBackSql},timestamptz '9999-12-31',timestamptz 'epoch'
     FROM channels_ebay_listing_stock stock
     JOIN channels_inventory_item_facts item ON item.item_id=stock.item_id AND item.account_id=stock.account_id
     WHERE stock.connection_id=$1 AND stock.account_id=$2 AND stock.status='added'
       AND EXISTS (SELECT 1 FROM unnest($4::text[],$5::timestamptz[]) line(listing_id,sold_at)
         WHERE line.listing_id=stock.listing_id AND line.sold_at>=stock.updated_at-${askBackSql})
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links known
         WHERE known.connection_id=$1 AND known.external_listing_id=stock.listing_id)
     ON CONFLICT DO NOTHING`,
    [
      job.connectionId,
      job.accountId,
      addedCardVariation,
      sold.map((line) => line.listingId),
      sold.map((line) => line.soldAt),
    ],
  );
}

/**
 * The added cards whose open sales account for all the stock there is now, with when each card was added. A sale since
 * then is recorded without asking. With any other stock someone may have counted the sale already, so the seller is
 * asked, and also while an earlier question about the card is open. This is settled for each new sale, because a listing
 * can sell again later.
 */
export async function findCountedCards(
  db: PgQueryable,
  job: EbayOrderReadJob,
  lines: readonly EbayOrderLine[],
): Promise<ReadonlyMap<string, Date>> {
  const cards = lines.filter((line) => line.variation === addedCardVariation);
  if (!cards.length) return new Map();
  const { rows } = await db.query<{ id: string; added_at: Date }>(
    `WITH read AS (
       SELECT * FROM unnest($3::text[],$4::text[],$5::text[],$6::integer[],$7::timestamptz[])
         line(listing_id,order_id,line_item_id,quantity,sold_at)
     ), open AS (
       SELECT read.listing_id,read.quantity,read.sold_at FROM read WHERE NOT EXISTS (
         SELECT 1 FROM channels_ebay_order_lines done WHERE done.connection_id=$1 AND done.order_id=read.order_id
           AND done.line_item_id=read.line_item_id AND (done.state='recorded' OR done.checked_at IS NOT NULL))
       UNION ALL SELECT line.external_listing_id,line.quantity,line.sold_at FROM channels_ebay_order_lines line
         WHERE line.connection_id=$1 AND line.external_listing_id=ANY($3::text[]) AND line.state<>'recorded'
           AND line.checked_at IS NULL AND NOT line.cancelled
           AND NOT EXISTS (SELECT 1 FROM read WHERE read.order_id=line.order_id AND read.line_item_id=line.line_item_id)
     )
     SELECT link.external_listing_id AS id,link.counted_from+${askBackSql} AS added_at FROM channels_ebay_sale_links link
     JOIN channels_inventory_item_facts item ON item.item_id=link.inventory_item_id AND item.account_id=link.account_id
     WHERE link.connection_id=$1 AND link.variation=$2 AND link.external_listing_id=ANY($3::text[])
       AND item.total_quantity=(SELECT CASE WHEN count(*)=count(open.quantity) THEN sum(open.quantity) END FROM open
         WHERE open.listing_id=link.external_listing_id AND open.sold_at>=link.counted_from+${askBackSql})
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_order_lines asked WHERE asked.connection_id=$1
         AND asked.external_listing_id=link.external_listing_id AND asked.state='in-check' AND asked.checked_at IS NULL)`,
    [
      job.connectionId,
      addedCardVariation,
      cards.map((line) => line.listingId),
      cards.map((line) => line.orderId),
      cards.map((line) => line.lineItemId),
      cards.map((line) => (line.cancelled ? 0 : line.quantity)),
      cards.map((line) => line.soldAt),
    ],
  );
  return new Map(rows.map((row) => [row.id, row.added_at]));
}

/** The same lines, where one that sold an added card names it instead of a SKU. A managed listing goes by its SKU. */
export async function nameSoldCards(db: PgQueryable, job: EbayOrderReadJob, lines: readonly EbayOrderLine[]) {
  await linkSoldCards(db, job, lines);
  const { rows } = await db.query<{ id: string }>(
    `SELECT external_listing_id AS id FROM channels_ebay_sale_links
     WHERE connection_id=$1 AND external_listing_id=ANY($2::text[])
     GROUP BY external_listing_id HAVING bool_and(variation=$3)`,
    [job.connectionId, [...new Set(lines.map((line) => line.listingId))], addedCardVariation],
  );
  const added = new Set(rows.map((row) => row.id));
  return lines.map((line) => (added.has(line.listingId) ? { ...line, variation: addedCardVariation } : line));
}
