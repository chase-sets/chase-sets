import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  resolveInventoryItemSaleTarget,
  resolveTcgplayerOrderSaleTarget,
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
 * this card, said by the seller (`by_seller`) or the only one possible. `released`: it was another card, or none of them.
 * `releasing`: the same, but Inventory may still hold it; the order's next read, whichever it is, finishes that first.
 * `quantity` is what the line asked for when the card was written down, `held_quantity` how much of that Inventory holds,
 * and `line_quantity` what the line asks for now.
 */
export const orderLineCardsTable = `CREATE TABLE IF NOT EXISTS channel_order_line_cards (
    connection_id text NOT NULL, order_reference text NOT NULL, line_identity text NOT NULL,
    inventory_item_id text NOT NULL, listing_id text NOT NULL,
    photo boolean NOT NULL, state text NOT NULL CHECK (state IN ('waiting','held','chosen','releasing','released')),
    quantity integer NOT NULL, line_quantity integer NOT NULL, held_quantity integer NOT NULL DEFAULT 0,
    by_seller boolean NOT NULL DEFAULT false,
    PRIMARY KEY (connection_id,order_reference,line_identity,inventory_item_id)
  )`;
export const photoListingSkuIndex =
  "CREATE INDEX IF NOT EXISTS channel_tcgplayer_photo_listings_sku_idx ON channel_tcgplayer_photo_listings (connection_id,sku_id)";

export type LineCard = Readonly<{
  lineIdentity: string;
  inventoryItemId: string;
  listingId: string;
  photo: boolean;
  state: "waiting" | "held" | "chosen" | "releasing" | "released";
  quantity: number;
  heldQuantity: number;
  bySeller: boolean;
}>;
type PossibleCard = Pick<LineCard, "inventoryItemId" | "listingId" | "photo">;
type Order = Readonly<{ connectionId: string; orderNumber: string }>;

// TCGplayer stamps the sale and we stamp the listing, each by its own clock.
const clockSkew = "interval '5 minutes'";
// A sold-out SKU leaves the newest export, so the few before it count as well.
const exportsAsked = 20;

export async function readLineCards(db: PgQueryable, order: Order): Promise<readonly LineCard[]> {
  const { rows } = await db.query<LineCard>(
    `SELECT line_identity AS "lineIdentity",inventory_item_id AS "inventoryItemId",listing_id AS "listingId",
       photo,state,quantity,held_quantity AS "heldQuantity",by_seller AS "bySeller"
     FROM channel_order_line_cards WHERE connection_id=$1 AND order_reference=$2
     ORDER BY line_identity,photo DESC,inventory_item_id`,
    [order.connectionId, order.orderNumber],
  );
  return rows;
}

export type PossibleCards =
  /** No listing with photos was for sale under the SKU, so the line is the ordinary stock. */
  | Readonly<{ kind: "ordinary" }>
  /** `certain`: nothing else of the seller's was for sale under the SKU. */
  | Readonly<{ kind: "cards"; certain: boolean; cards: readonly PossibleCard[] }>;

/**
 * Whether a whole line can be recorded on this card. A line of one always can, as any other sale, also when nothing was
 * free to hold. Several copies can be different cards, so they need one that is not a listing with photos and is held
 * for all of them. What can't be is left to the seller to settle by hand.
 */
function coversLine(card: Pick<LineCard, "photo" | "quantity" | "heldQuantity">, lineQuantity: number) {
  return lineQuantity <= card.quantity && (lineQuantity === 1 || (!card.photo && lineQuantity <= card.heldQuantity));
}
export const choosableCardSql =
  "(card.state IN ('waiting','held') AND card.line_quantity<=card.quantity AND (card.line_quantity=1 OR (NOT card.photo AND card.line_quantity<=card.held_quantity)))";
/** The card a line is, unless the line has become more than that card. */
export function chosenCard(cards: readonly LineCard[], lineQuantity: number) {
  return cards.find((card) => card.state === "chosen" && coversLine(card, lineQuantity));
}

/**
 * The cards a sale of this SKU at this moment could be, as far as Channels knows now: facts about the ordinary stock
 * can still be on their way, so only the absence of any link to the SKU says there is none.
 */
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
  const cards = photos.map((row) => ({
    inventoryItemId: row.inventory_item_id,
    listingId: row.listing_id,
    photo: true,
  }));
  const ordinary = await resolveTcgplayerOrderSaleTarget(db, sale);
  if (ordinary.kind === "mapped" && !cards.some((card) => card.inventoryItemId === ordinary.inventoryItemId))
    cards.push({ inventoryItemId: ordinary.inventoryItemId, listingId: ordinary.listingId, photo: false });
  return {
    kind: "cards",
    cards,
    certain:
      cards.length === 1 && !(await ordinaryListingLinked(db, sale)) && !(await ordinaryCopiesExported(db, sale)),
  };
}

/** Whether any ordinary listing held the SKU's row at the sale or holds it now, whatever else is known about it. */
async function ordinaryListingLinked(
  db: PgQueryable,
  sale: Readonly<{ connectionId: string; skuId: string; soldAt: string }>,
) {
  const { rows } = await db.query<{ linked: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM channels_channel_listing_links
         WHERE connection_id=$1 AND channel_tcgplayer_listing_sku(external_listing_id)=$2
           AND NOT (last_desired_intent='delist' AND publish_state='delisted'))
       OR EXISTS (SELECT 1 FROM channel_tcgplayer_row_handovers
         WHERE connection_id=$1 AND sku_id=$2 AND handed_over_at>$3::timestamptz) AS linked`,
    [sale.connectionId, sale.skuId, sale.soldAt],
  );
  return rows[0]!.linked;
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

/**
 * Writes down the cards a line could be. One that turns up while the question is open is added, and none is taken
 * away: a listing that ends later is still one of the answers.
 */
export async function keepLineCards(
  db: PgQueryable,
  order: Order,
  lineIdentity: string,
  lineQuantity: number,
  possible: Extract<PossibleCards, { kind: "cards" }>,
  first: boolean,
): Promise<void> {
  const only = first && possible.certain && lineQuantity === 1;
  await db.query(
    `UPDATE channel_order_line_cards SET line_quantity=$4
     WHERE connection_id=$1 AND order_reference=$2 AND line_identity=$3 AND line_quantity<>$4`,
    [order.connectionId, order.orderNumber, lineIdentity, lineQuantity],
  );
  for (const card of possible.cards)
    await db.query(
      `INSERT INTO channel_order_line_cards
         (connection_id,order_reference,line_identity,inventory_item_id,listing_id,photo,state,quantity,
          line_quantity)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT DO NOTHING`,
      [
        order.connectionId,
        order.orderNumber,
        lineIdentity,
        card.inventoryItemId,
        card.listingId,
        card.photo,
        only ? "chosen" : "waiting",
        lineQuantity,
      ],
    );
}

/** What Inventory answered: `held` with how much, or `released` when that hold had ended before. */
export async function markCardHeld(
  db: PgQueryable,
  order: Order,
  lineIdentity: string,
  inventoryItemId: string,
  hold: Readonly<{ state: "held" | "released"; quantity: number }>,
): Promise<void> {
  await db.query(
    `UPDATE channel_order_line_cards SET state=$5,held_quantity=$6 WHERE connection_id=$1 AND order_reference=$2
       AND line_identity=$3 AND inventory_item_id=$4 AND state='waiting'`,
    [order.connectionId, order.orderNumber, lineIdentity, inventoryItemId, hold.state, hold.quantity],
  );
}

/**
 * The cards' holds are to end, which is written down before Inventory is asked. The card the line is stays chosen, unless the line itself went away: what the seller chose
 * then is not held any more, so a line that comes back is a new question.
 */
export async function markCardsReleasing(
  db: PgQueryable,
  order: Order,
  lineIdentity: string,
  inventoryItemIds: readonly string[],
  lineGone: boolean,
): Promise<void> {
  await db.query(
    `UPDATE channel_order_line_cards SET state='releasing' WHERE connection_id=$1 AND order_reference=$2
       AND line_identity=$3 AND inventory_item_id=ANY($4::text[]) AND (state<>'chosen' OR (by_seller AND $5))`,
    [order.connectionId, order.orderNumber, lineIdentity, inventoryItemIds, lineGone],
  );
}
export async function markCardsReleased(db: PgQueryable, order: Order, lineIdentity: string): Promise<void> {
  await db.query(
    `UPDATE channel_order_line_cards SET state='released' WHERE connection_id=$1 AND order_reference=$2
       AND line_identity=$3 AND state='releasing'`,
    [order.connectionId, order.orderNumber, lineIdentity],
  );
}

/**
 * The seller's answer to which card a line was, inside the caller's transaction and under the lock an interpretation
 * marks its order with. A second answer changes nothing, nor does a card that can't be the whole line. The question closes once no other line of the order asks.
 */
export async function chooseLineCard(
  db: PgQueryable,
  order: Order & Readonly<{ accountId: string }>,
  choice: Readonly<{ productId: string; skuId: string; inventoryItemId: string }>,
  now: Date,
): Promise<void> {
  const open = [order.accountId, order.connectionId, order.orderNumber];
  const chosen = await db.query(
    `UPDATE channel_order_line_cards card SET state='chosen',by_seller=true
     WHERE connection_id=$2 AND order_reference=$3 AND line_identity=$4 AND inventory_item_id=$5
       AND ${choosableCardSql}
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

/** Where a card's sale is taken from. */
export async function resolveCardTarget(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId: string }>,
  card: Readonly<{ inventoryItemId: string; listingId: string }>,
) {
  const target = await resolveInventoryItemSaleTarget(db, { ...scope, inventoryItemId: card.inventoryItemId });
  return target.kind === "mapped" ? { ...target, listingId: card.listingId } : target;
}

/**
 * What a line of an order sold, as far as it is known. `unclear`: it could be one of several cards and nobody said
 * which, or its sale was not looked at yet, so nothing may be read from the SKU.
 */
export async function resolveOrderLineTarget(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    connectionId: string;
    orderNumber: string;
    line: Readonly<{ productId: string; skuId: string; quantity: number }>;
    soldAt: string;
  }>,
) {
  const identity = JSON.stringify([input.line.productId, input.line.skuId]);
  const cards = (await readLineCards(db, input)).filter((card) => card.lineIdentity === identity);
  const chosen = chosenCard(cards, input.line.quantity);
  if (chosen) return resolveCardTarget(db, input, chosen);
  const sale = { ...input, skuId: input.line.skuId };
  if (cards.length || (await findPossibleCards(db, sale)).kind === "cards") return { kind: "unclear" as const };
  return resolveTcgplayerOrderSaleTarget(db, sale);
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
