import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelOrderAttentionReason } from "../../connection-attention/domain/order-contribution";
import {
  historyAbsorptionPullId,
  type TcgplayerOrderObservation,
  type TcgplayerOrderToCheck,
  type TcgplayerSaleLine,
} from "../domain/contracts";
import { choosableCardSql, chooseLineCard } from "./line-cards";
import { orderCheckReason, sellerOrderAnswer, type SellerOrderAnswer } from "../domain/order-check";

// Issue: https://github.com/chase-sets/chase-sets/issues/12486
// The orders whose stock Chase Sets could not settle by itself, as the seller sees and answers them.

type Scope = Readonly<{ accountId: string; connectionId: string }>;
type Issue = Readonly<{
  reason: ChannelOrderAttentionReason;
  lines: readonly Readonly<{ identity: string; detail: string | null }>[];
}>;
const shownOrders = 20;
const shownItems = 5;
// A sold-out SKU leaves the newest export, so its name is looked for in the few before it as well.
const namedSnapshots = 20;

const lineIdentity = (line: TcgplayerSaleLine) => JSON.stringify([line.productId, line.skuId]);

/** The latest orders the seller should check, newest first, with the number of all of them. */
export async function readOrdersToCheck(
  db: PgQueryable,
  scope: Scope,
): Promise<Readonly<{ count: number; orders: readonly TcgplayerOrderToCheck[] }>> {
  const { rows } = await db.query<{
    order_reference: string;
    issues: readonly Issue[];
    record: TcgplayerOrderObservation | null;
    to_check: number;
  }>(
    `WITH open AS (
       SELECT order_reference,jsonb_agg(jsonb_build_object('reason',reason,'lines',affected_lines) ORDER BY reason) AS issues
       FROM channel_order_attention
       WHERE account_id=$1 AND connection_id=$2 AND resolved_at IS NULL GROUP BY order_reference
     )
     SELECT open.order_reference,open.issues,latest.record,(count(*) OVER ())::integer AS to_check
     FROM open LEFT JOIN LATERAL (
       SELECT o.record FROM channel_order_observations o
       WHERE o.account_id=$1 AND o.connection_id=$2 AND o.order_reference=open.order_reference
         AND o.record->>'kind'='order'
       ORDER BY (o.pull_id=$3) DESC NULLS LAST,o.sequence DESC LIMIT 1
     ) latest ON true
     ORDER BY (latest.record->>'soldAt')::timestamptz DESC NULLS LAST,open.order_reference LIMIT $4`,
    [scope.accountId, scope.connectionId, historyAbsorptionPullId, shownOrders],
  );
  const orders = rows.map((row) => {
    const lines = row.record?.lines ?? [];
    // An issue names the lines it is about; one that names anything else is about the whole order.
    const identities = new Set(lines.map(lineIdentity));
    const named = new Set(row.issues.flatMap((issue) => issue.lines.map((line) => line.identity)));
    const whole = named.size === 0 || [...named].some((identity) => !identities.has(identity));
    return { row, lines: whole ? lines : lines.filter((line) => named.has(lineIdentity(line))) };
  });
  const names = await readSkuNames(
    db,
    scope.connectionId,
    orders.flatMap(({ lines }) => lines.slice(0, shownItems).flatMap((line) => line.skuId ?? [])),
  );
  const cards = await readCardsToChoose(
    db,
    scope.connectionId,
    rows.flatMap((row) =>
      row.issues.some((issue) => issue.reason === "tcgplayer-order-card-unclear") ? [row.order_reference] : [],
    ),
  );
  return {
    count: rows[0]?.to_check ?? 0,
    orders: orders.map(({ row, lines }) => ({
      orderNumber: row.order_reference,
      soldAt: row.record ? new Date(row.record.soldAt).toISOString() : null,
      reasons: [...new Set(row.issues.map((issue) => orderCheckReason(issue.reason, issue.lines)))],
      items: lines.slice(0, shownItems).map((line) => {
        const name = names.get(line.skuId ?? "");
        const words = [name?.setName, name?.number, name?.condition].filter((word) => word);
        return {
          title: name?.title ?? null,
          description: words.length ? words.join(" · ") : null,
          inventoryItemId: name?.inventoryItemId ?? null,
          productId: line.productId,
          quantity: line.quantity,
        };
      }),
      moreItems: Math.max(0, lines.length - shownItems),
      ...(cards.has(row.order_reference) ? { cards: cards.get(row.order_reference)! } : {}),
    })),
  };
}

type CardsToChoose = NonNullable<TcgplayerOrderToCheck["cards"]>;
/** The cards each undecided line of these orders could be, the ones listed with photos first. */
async function readCardsToChoose(
  db: PgQueryable,
  connectionId: string,
  orderNumbers: readonly string[],
): Promise<ReadonlyMap<string, CardsToChoose>> {
  if (!orderNumbers.length) return new Map();
  const { rows } = await db.query<{ order_reference: string; cards: CardsToChoose }>(
    `SELECT order_reference,jsonb_agg(jsonb_build_object('productId',line_identity::jsonb->>0,
         'skuId',line_identity::jsonb->>1,'choices',choices) ORDER BY line_identity) AS cards
     FROM (
       SELECT card.order_reference,card.line_identity,jsonb_agg(jsonb_build_object(
           'inventoryItemId',card.inventory_item_id,'title',listing.item_title,
           'grade',NULLIF(concat_ws(' ',listing.graded_card->>'gradingCompany',listing.graded_card->>'grade'),''),
           'photo',card.photo,'canChoose',${choosableCardSql}) ORDER BY card.photo DESC,card.inventory_item_id) AS choices
       FROM channel_order_line_cards card
       LEFT JOIN channels_listing_publication_facts listing ON listing.listing_id=card.listing_id
       WHERE card.connection_id=$1 AND card.order_reference=ANY($2::text[])
       GROUP BY card.order_reference,card.line_identity HAVING NOT bool_or(card.state='chosen')
     ) asked GROUP BY order_reference`,
    [connectionId, orderNumbers],
  );
  return new Map(rows.map((row) => [row.order_reference, row.cards]));
}

export type SkuName = Readonly<{
  title: string | null;
  setName: string | null;
  number: string | null;
  condition: string | null;
  /** The seller's own words for one particular item, such as a card listed with its photo. */
  ownTitle: string | null;
  inventoryItemId: string | null;
}>;
/** What each SKU is: the stock it is linked to, or what the seller's own TCGplayer exports call it. */
export async function readSkuNames(
  db: PgQueryable,
  connectionId: string,
  skuIds: readonly string[],
): Promise<ReadonlyMap<string, SkuName>> {
  if (!skuIds.length) return new Map();
  const { rows } = await db.query<{
    sku_id: string;
    reference_columns: Readonly<Record<string, unknown>> | null;
    item_title: string | null;
    inventory_item_id: string | null;
  }>(
    `SELECT sku.id AS sku_id,exported.reference_columns,linked.item_title,linked.inventory_item_id
     FROM unnest($2::text[]) AS sku(id)
     LEFT JOIN LATERAL (
       SELECT entry.reference_columns FROM (
         SELECT snapshot_id,snapshot_generation FROM channel_inventory_snapshots
         WHERE connection_id=$1 AND surface='live' ORDER BY snapshot_generation DESC LIMIT $3
       ) recent JOIN channel_inventory_snapshot_rows entry
         ON entry.snapshot_id=recent.snapshot_id AND entry.external_key='product:'||sku.id
       ORDER BY recent.snapshot_generation DESC LIMIT 1
     ) exported ON true
     LEFT JOIN LATERAL (
       SELECT listing.item_title,listing.inventory_item_id FROM channels_channel_listing_links link
       JOIN channels_listing_publication_facts listing ON listing.listing_id=link.listing_id
       WHERE link.connection_id=$1 AND channel_tcgplayer_listing_sku(link.external_listing_id)=sku.id
         AND NOT (link.last_desired_intent='delist' AND link.publish_state='delisted')
       ORDER BY link.channel_listing_id LIMIT 1
     ) linked ON true`,
    [connectionId, [...new Set(skuIds)], namedSnapshots],
  );
  return new Map(
    rows.map((row) => {
      const column = (name: string) => {
        const value = row.reference_columns?.[name];
        return typeof value === "string" && value.trim() ? value.trim() : null;
      };
      return [
        row.sku_id,
        {
          title: column("Product Name") ?? row.item_title,
          setName: column("Set Name"),
          number: column("Number"),
          condition: column("Condition"),
          ownTitle: column("Title"),
          inventoryItemId: row.inventory_item_id,
        },
      ];
    }),
  );
}

/** What the seller already answered for an order; the interpretation follows it from then on. */
export async function readSellerOrderAnswer(
  db: PgQueryable,
  connectionId: string,
  orderNumber: string,
): Promise<SellerOrderAnswer> {
  const { rows } = await db.query<{ reason: ChannelOrderAttentionReason; answer: "handled" | "record" }>(
    `SELECT reason,answer FROM channel_order_attention
     WHERE connection_id=$1 AND order_reference=$2 AND answer IS NOT NULL`,
    [connectionId, orderNumber],
  );
  return sellerOrderAnswer(rows);
}

export type OrderCheckAnswer =
  | Readonly<{ orderNumber: string; outcome: "handled" | "record" }>
  | Readonly<{ orderNumber: string; outcome: "card"; productId: string; skuId: string; inventoryItemId: string }>;
/**
 * The seller's answer for one order, inside the caller's transaction. `handled` closes every open
 * issue of the order and leaves the stock it did not count to the seller. `record` says a sale made
 * while stock was being read is not in the count, so it is recorded like any other. `card` says which card one line
 * was, and its sale is then recorded on that one.
 *
 * An order being interpreted right now may already be asking Inventory for its sale, so its answer
 * is refused as busy. The consumer row serializes the two: interpretation marks an order under the
 * same lock, and reads the answer only after its mark.
 */
export async function answerOrderToCheck(
  db: PgQueryable,
  scope: Scope,
  answer: OrderCheckAnswer,
  now: Date,
): Promise<"answered" | "busy" | "connection-not-found"> {
  const owned = await db.query(
    "SELECT 1 FROM channel_connections WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer'",
    [scope.connectionId, scope.accountId],
  );
  if (!owned.rows.length) return "connection-not-found";
  await db.query("SELECT 1 FROM channel_order_consumer WHERE connection_id=$1 FOR UPDATE", [scope.connectionId]);
  const order = [scope.accountId, scope.connectionId, answer.orderNumber];
  const busy = await db.query(
    `SELECT 1 FROM channel_order_observations
     WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND state='processing' LIMIT 1`,
    order,
  );
  if (busy.rows.length) return "busy";
  if (answer.outcome === "card") {
    await chooseLineCard(db, { ...scope, orderNumber: answer.orderNumber }, answer, now);
    return "answered";
  }
  const answered = await db.query(
    `UPDATE channel_order_attention SET answer=$4,resolved_at=$5
     WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND resolved_at IS NULL
       AND ($4='handled' OR reason='tcgplayer-order-in-snapshot-interval') RETURNING reason`,
    [...order, answer.outcome, now],
  );
  if (answer.outcome === "record" && answered.rows.length)
    await db.query(
      `UPDATE channel_order_observations SET state='pending'
       WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND state='completed'
         AND line_outcomes @> '[{"reason":"tcgplayer-order-in-snapshot-interval"}]'`,
      order,
    );
  return "answered";
}
