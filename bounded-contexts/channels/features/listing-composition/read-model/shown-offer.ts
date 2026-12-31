import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { parseTcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import type { ShownChannelOffer } from "../domain/awaiting-creation";

/**
 * What the newest export of a seller's TCGplayer inventory says of a listing. Null where that names no such listing,
 * and for eBay, where the seller confirms the price and quantity before Chase Sets manages a listing.
 */
export async function readShownTcgplayerOffer(
  db: PgQueryable,
  connectionId: string,
  externalListingId: string,
): Promise<ShownChannelOffer | null> {
  const listed = parseTcgplayerExternalListingId(externalListingId);
  if (!listed) return null;
  const result = await db.query<{
    total_quantity: number;
    price_amount_minor: string | number | null;
    currency: string;
  }>(
    `SELECT total_quantity,price_amount_minor,currency FROM channel_inventory_snapshot_rows
     WHERE external_key=$2 AND condition_identity=$3 AND snapshot_id=(
       SELECT snapshot_id FROM channel_inventory_snapshots WHERE connection_id=$1 AND surface='live'
       ORDER BY snapshot_generation DESC LIMIT 1)`,
    [connectionId, listed.externalKey, listed.conditionText ?? ""],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    quantity: Number(row.total_quantity),
    price:
      row.price_amount_minor === null ? null : { amountMinor: Number(row.price_amount_minor), currency: row.currency },
  };
}
