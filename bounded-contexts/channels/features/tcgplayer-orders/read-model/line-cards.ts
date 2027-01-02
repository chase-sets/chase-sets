import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  resolveInventoryItemSaleTarget,
  resolveTcgplayerOrderSaleTarget,
  type ChannelExternalSaleUnmappableReason,
} from "../../reconciliation/read-model/sale-target";

// Issue: https://github.com/chase-sets/chase-sets/issues/7763
// A listing with photos sells one particular card under the SKU its ordinary copies use, and an order names only the
// SKU. These tables say which cards an order line could be, and which one it was.

/**
 * A listing with photos is written here before the connector is asked to create it, so no order for it can arrive
 * unknown. `photo_listing_id` is TCGplayer's own id, once it was read back. `ended_at` is when it was seen gone.
 */
export const photoListingsTable = `CREATE TABLE IF NOT EXISTS channel_tcgplayer_photo_listings (
    connection_id text NOT NULL, listing_id text NOT NULL, offered_from timestamptz NOT NULL,
    account_id text NOT NULL, inventory_item_id text NOT NULL, sku_id text NOT NULL,
    photo_listing_id text, ended_at timestamptz, PRIMARY KEY (connection_id,listing_id,offered_from)
  )`;
/**
 * The cards one order line could be. `waiting`: its stock still has to be held. `held`: it is. `chosen`: the line is
 * this card, said by the seller or the only one possible. `released`: it was another card, or none of them.
 */
export const orderLineCardsTable = `CREATE TABLE IF NOT EXISTS channel_order_line_cards (
    connection_id text NOT NULL, order_reference text NOT NULL, line_identity text NOT NULL,
    inventory_item_id text NOT NULL, listing_id text NOT NULL, storage_location_id text NOT NULL,
    photo boolean NOT NULL, state text NOT NULL CHECK (state IN ('waiting','held','chosen','released')),
    PRIMARY KEY (connection_id,order_reference,line_identity,inventory_item_id)
  )`;
export const photoListingSkuIndex =
  "CREATE INDEX IF NOT EXISTS channel_tcgplayer_photo_listings_sku_idx ON channel_tcgplayer_photo_listings (connection_id,sku_id)";

export type LineCard = Readonly<{
  lineIdentity: string;
  inventoryItemId: string;
  listingId: string;
  storageLocationId: string;
  photo: boolean;
  state: "waiting" | "held" | "chosen" | "released";
}>;
type Order = Readonly<{ connectionId: string; orderNumber: string }>;

// TCGplayer stamps the sale and we stamp the listing, each by its own clock.
const clockSkew = "interval '5 minutes'";
// A sold-out SKU leaves the newest export, so the few before it count as well.
const exportsAsked = 20;

export async function readLineCards(db: PgQueryable, order: Order): Promise<readonly LineCard[]> {
  const { rows } = await db.query<LineCard>(
    `SELECT line_identity AS "lineIdentity",inventory_item_id AS "inventoryItemId",listing_id AS "listingId",
       storage_location_id AS "storageLocationId",photo,state
     FROM channel_order_line_cards WHERE connection_id=$1 AND order_reference=$2
     ORDER BY line_identity,photo DESC,inventory_item_id`,
    [order.connectionId, order.orderNumber],
  );
  return rows;
}

export type PossibleCards =
  /** No listing with photos was for sale under the SKU, so the line is the ordinary stock. */
  | Readonly<{ kind: "ordinary" }>
  | Readonly<{ kind: "unmappable"; reason: ChannelExternalSaleUnmappableReason }>
  /** `certain`: nothing else of the seller's was for sale under the SKU. */
  | Readonly<{ kind: "cards"; certain: boolean; cards: readonly Omit<LineCard, "lineIdentity" | "state">[] }>;

/** The cards a sale of this SKU at this moment could be. */
export async function findPossibleCards(
  db: PgQueryable,
  sale: Readonly<{ accountId: string; connectionId: string; skuId: string; soldAt: string }>,
): Promise<PossibleCards> {
  const { rows: photos } = await db.query<{ listing_id: string; inventory_item_id: string }>(
    `SELECT DISTINCT ON (inventory_item_id) inventory_item_id,listing_id FROM channel_tcgplayer_photo_listings
     WHERE connection_id=$1 AND account_id=$2 AND sku_id=$3 AND offered_from<=$4::timestamptz+${clockSkew}
       AND (ended_at IS NULL OR ended_at>=$4::timestamptz-${clockSkew})
     ORDER BY inventory_item_id,offered_from DESC`,
    [sale.connectionId, sale.accountId, sale.skuId, sale.soldAt],
  );
  if (!photos.length) return { kind: "ordinary" };
  const cards: Omit<LineCard, "lineIdentity" | "state">[] = [];
  let reason: ChannelExternalSaleUnmappableReason | null = null;
  for (const { listing_id: listingId, inventory_item_id: inventoryItemId } of photos) {
    const target = await resolveInventoryItemSaleTarget(db, { ...sale, inventoryItemId });
    if (target.kind === "unmappable") reason ??= target.reason;
    else cards.push({ inventoryItemId, listingId, storageLocationId: target.storageLocationId, photo: true });
  }
  const ordinary = await resolveTcgplayerOrderSaleTarget(db, sale);
  if (ordinary.kind === "mapped") {
    if (!cards.some((card) => card.inventoryItemId === ordinary.inventoryItemId)) {
      const { inventoryItemId, listingId, storageLocationId } = ordinary;
      cards.push({ inventoryItemId, listingId, storageLocationId, photo: false });
    }
  }
  if (!cards.length) return { kind: "unmappable", reason: reason ?? "item-not-found" };
  return {
    kind: "cards",
    cards,
    certain:
      cards.length === 1 &&
      reason === null &&
      ordinary.kind === "unmappable" &&
      ordinary.reason === "link-not-found" &&
      !(await ordinaryCopiesExported(db, sale)),
  };
}

/** Whether the seller's own exports show ordinary copies of the SKU for sale that Chase Sets has no stock for. */
async function ordinaryCopiesExported(db: PgQueryable, sale: Readonly<{ connectionId: string; skuId: string }>) {
  const { rows } = await db.query(
    `SELECT 1 FROM (
       SELECT snapshot_id FROM channel_inventory_snapshots
       WHERE connection_id=$1 AND surface='live' ORDER BY snapshot_generation DESC LIMIT $3
     ) recent JOIN channel_inventory_snapshot_rows entry USING (snapshot_id)
     WHERE entry.external_key='product:'||$2 AND entry.total_quantity>0 LIMIT 1`,
    [sale.connectionId, sale.skuId, exportsAsked],
  );
  return rows.length > 0;
}

/** Keeps the question as it was first asked: a listing that ends later is still one of the answers. */
export async function keepLineCards(
  db: PgQueryable,
  order: Order,
  lineIdentity: string,
  possible: Extract<PossibleCards, { kind: "cards" }>,
): Promise<void> {
  for (const card of possible.cards)
    await db.query(
      `INSERT INTO channel_order_line_cards
         (connection_id,order_reference,line_identity,inventory_item_id,listing_id,storage_location_id,photo,state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [
        order.connectionId,
        order.orderNumber,
        lineIdentity,
        card.inventoryItemId,
        card.listingId,
        card.storageLocationId,
        card.photo,
        possible.certain ? "chosen" : "waiting",
      ],
    );
}

/** A chosen card stays chosen: its hold ended, not the answer. */
export async function markLineCards(
  db: PgQueryable,
  order: Order,
  lineIdentity: string,
  inventoryItemIds: readonly string[],
  state: "held" | "released",
): Promise<void> {
  await db.query(
    `UPDATE channel_order_line_cards SET state=$5 WHERE connection_id=$1 AND order_reference=$2
       AND line_identity=$3 AND inventory_item_id=ANY($4::text[]) AND state<>'chosen'`,
    [order.connectionId, order.orderNumber, lineIdentity, inventoryItemIds, state],
  );
}

/**
 * The seller's answer to which card a line was, inside the caller's transaction and under the lock an interpretation
 * marks its order with. A second answer changes nothing. The question closes once no other line of the order asks.
 */
export async function chooseLineCard(
  db: PgQueryable,
  order: Order & Readonly<{ accountId: string }>,
  choice: Readonly<{ productId: string; skuId: string; inventoryItemId: string }>,
  now: Date,
): Promise<void> {
  const open = [order.accountId, order.connectionId, order.orderNumber];
  const chosen = await db.query(
    `UPDATE channel_order_line_cards card SET state='chosen'
     WHERE connection_id=$2 AND order_reference=$3 AND line_identity=$4 AND inventory_item_id=$5
       AND NOT EXISTS (SELECT 1 FROM channel_order_line_cards other WHERE other.connection_id=$2
         AND other.order_reference=$3 AND other.line_identity=$4 AND other.state='chosen')
       AND EXISTS (SELECT 1 FROM channel_order_attention WHERE account_id=$1 AND connection_id=$2
         AND order_reference=$3 AND reason='tcgplayer-order-card-unclear' AND resolved_at IS NULL)
     RETURNING 1`,
    [...open, JSON.stringify([choice.productId, choice.skuId]), choice.inventoryItemId],
  );
  if (!chosen.rows.length) return;
  await db.query(
    `UPDATE channel_order_attention SET resolved_at=$4
     WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND reason='tcgplayer-order-card-unclear'
       AND resolved_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM channel_order_line_cards WHERE connection_id=$2 AND order_reference=$3
         GROUP BY line_identity HAVING NOT bool_or(state='chosen'))`,
    [...open, now],
  );
}

/**
 * What a line of an order sold, as far as it is known. `unclear`: it could be one of several cards and nobody said
 * which, so nothing may be read from the SKU.
 */
export async function resolveOrderLineTarget(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    connectionId: string;
    orderNumber: string;
    line: Readonly<{ productId: string; skuId: string }>;
    soldAt: string;
  }>,
) {
  const identity = JSON.stringify([input.line.productId, input.line.skuId]);
  const cards = (await readLineCards(db, input)).filter((card) => card.lineIdentity === identity);
  const chosen = cards.find((card) => card.state === "chosen");
  if (chosen)
    return {
      kind: "mapped" as const,
      listingId: chosen.listingId,
      inventoryItemId: chosen.inventoryItemId,
      storageLocationId: chosen.storageLocationId,
    };
  if (cards.length) return { kind: "unclear" as const };
  return resolveTcgplayerOrderSaleTarget(db, { ...input, skuId: input.line.skuId });
}

/** The lines of these orders that sold a card listed with photos, which took nothing off the SKU's ordinary row. */
export async function readPhotoCardLines(
  db: PgQueryable,
  connectionId: string,
  orderNumbers: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!orderNumbers.length) return new Set();
  const { rows } = await db.query<{ order_reference: string; line_identity: string }>(
    `SELECT order_reference,line_identity FROM channel_order_line_cards
     WHERE connection_id=$1 AND order_reference=ANY($2::text[]) AND state='chosen' AND photo`,
    [connectionId, [...new Set(orderNumbers)]],
  );
  return new Set(rows.map((row) => photoCardLineKey(row.order_reference, row.line_identity)));
}
export function photoCardLineKey(orderNumber: string, lineIdentity: string) {
  return JSON.stringify([orderNumber, lineIdentity]);
}
