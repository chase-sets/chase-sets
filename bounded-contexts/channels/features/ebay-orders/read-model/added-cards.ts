import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { stockDraftSql } from "../../ebay-listing-stock/read-model/store";
import type { EbayOrderLine } from "../domain/orders";
import type { EbayOrderReadJob } from "./store";

/**
 * Stands for the SKU on the sale link of a card that was added from its eBay listing. Chase Sets does not manage that
 * listing, but it knows which item it sells, with or without a SKU. No real SKU has this value, because those are hashes.
 */
export const addedCardVariation = "added";

// A card that sold this shortly before it was added may be in the stock that was added for it.
const askBackSql = "interval '1 day'";

/** From when orders may hold a card that was added from an eBay listing, for one `connection` in SQL. */
export const addedCardsCountFromSql = (connection: string) => `(SELECT min(stock.updated_at)-${askBackSql}
  FROM channels_ebay_listing_stock stock WHERE stock.connection_id=${connection} AND stock.status='added')`;

/**
 * Links a listing that a card was added from to that card once it sold, so its order is recorded and shipped like any
 * other. The link starts as ended: nothing is managed on eBay through it. The sale is recorded when it accounts for
 * all the stock there is. Otherwise someone may have counted it already, and the seller is asked. A card whose stock is
 * not known here yet waits for the next read.
 */
async function linkSoldCards(db: PgQueryable, job: EbayOrderReadJob, lines: readonly EbayOrderLine[]) {
  const sold = lines.filter((line) => !line.cancelled);
  if (!sold.length) return;
  await db.query(
    `INSERT INTO channels_ebay_sale_links
     (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from,ended_at)
     SELECT stock.connection_id,stock.listing_id,$3,stock.account_id,${stockDraftSql},stock.item_id,
       stock.updated_at-${askBackSql},
       CASE WHEN item.total_quantity=sale.quantity THEN stock.updated_at ELSE timestamptz '9999-12-31' END,now()
     FROM (SELECT listing_id,sum(quantity) AS quantity,max(sold_at) AS sold_at
       FROM unnest($4::text[],$5::integer[],$6::timestamptz[]) line(listing_id,quantity,sold_at) GROUP BY listing_id) sale
     JOIN channels_ebay_listing_stock stock ON stock.connection_id=$1 AND stock.account_id=$2
       AND stock.listing_id=sale.listing_id AND stock.status='added' AND sale.sold_at>=stock.updated_at-${askBackSql}
     JOIN channels_inventory_item_facts item ON item.item_id=stock.item_id AND item.account_id=stock.account_id
     WHERE NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links known
       WHERE known.connection_id=$1 AND known.external_listing_id=sale.listing_id)
     ON CONFLICT DO NOTHING`,
    [
      job.connectionId,
      job.accountId,
      addedCardVariation,
      sold.map((line) => line.listingId),
      sold.map((line) => line.quantity),
      sold.map((line) => line.soldAt),
    ],
  );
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
