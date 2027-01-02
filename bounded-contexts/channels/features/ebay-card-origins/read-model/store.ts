import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { addedCardVariation } from "../../ebay-orders/read-model/added-cards";
import { ebayOrderCheckReasonSql } from "../../ebay-orders/read-model/check-reason";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import type { OriginReading } from "../domain/card-origin";
import { addedSql, managedSql, watchedSql } from "./schema";

/** An order of the card is still being recorded or asked about, which comes first: it may change the card's stock. */
const orderAskedSql = `EXISTS (SELECT 1 FROM channels_ebay_sale_links link
  JOIN channels_ebay_order_lines line ON line.connection_id=link.connection_id
    AND line.external_listing_id=link.external_listing_id AND line.variation=link.variation
  WHERE link.account_id=origin.account_id AND link.inventory_item_id=origin.item_id
    AND link.variation='${addedCardVariation}' AND line.checked_at IS NULL
    AND (line.state IN ('pending','recording') OR ${ebayOrderCheckReasonSql("line")} IS NOT NULL))`;

/** Whether nothing stands against selling the card here: it is managed, or the seller said that it is still there. */
const settledSql = `(origin.confirmed_at IS NOT NULL OR ${managedSql})`;

/** Whether a listing check can still say what became of the eBay listing. */
const reachableSql = `(origin.external_listing_id IS NOT NULL AND EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
  WHERE binding.binding_id=origin.binding_id AND binding.current_connection_id IS NOT NULL))`;

/**
 * The card may have sold on eBay without a sale being counted here, so it may not stay on sale. Sales of a managed one
 * were counted until eBay was disconnected, so it stays on sale while the seller is asked.
 */
const goneSql = `(origin.missing_at IS NOT NULL OR (origin.managed_at IS NULL AND NOT ${reachableSql}))`;

/**
 * Notes where a card comes from before it is added, so it is never in stock without this. False when the connection has
 * ended.
 */
export async function rememberCardToAdd(
  db: PgQueryable,
  target: Readonly<{ accountId: string; connectionId: string }>,
  card: Readonly<{ listingId: string; itemId: string }>,
) {
  const { rows } = await db.query(
    `INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at)
     SELECT $1,$3,binding_id,$4,now() FROM channels_ebay_seller_bindings
     WHERE current_connection_id=$2 AND account_id=$1 AND subject_fingerprint IS NOT NULL
     ON CONFLICT (account_id,item_id) DO UPDATE SET item_id=EXCLUDED.item_id RETURNING item_id`,
    [target.accountId, target.connectionId, card.itemId, card.listingId],
  );
  return rows.length === 1;
}

export async function rememberAddedCards(db: PgQueryable, accountId?: string) {
  await db.query(`${addedSql} AND ($1::text IS NULL OR stock.account_id=$1) ON CONFLICT DO NOTHING`, [
    accountId ?? null,
  ]);
}

/** Keeps what a disconnect is about to forget: which cards came from that account, and which were managed. */
export async function rememberCardsOfConnection(db: PgQueryable, connectionId: string) {
  await db.query(`${addedSql} AND stock.connection_id=$1 ON CONFLICT DO NOTHING`, [connectionId]);
  await db.query(
    `UPDATE channels_ebay_card_origins origin SET managed_at=now() FROM channels_ebay_seller_bindings binding
     WHERE origin.managed_at IS NULL AND binding.binding_id=origin.binding_id AND binding.current_connection_id=$1
       AND ${managedSql}`,
    [connectionId],
  );
}

/** False for a card whose eBay listing may still sell it, or may have sold it. */
export async function cardMayGoOnSale(db: PgQueryable, accountId: string, itemId: string) {
  const { rows } = await db.query(
    `SELECT 1 FROM channels_ebay_card_origins origin
     WHERE origin.account_id=$1 AND origin.item_id=$2 AND NOT ${settledSql}`,
    [accountId, itemId],
  );
  return rows.length === 0;
}

/** How long a daily look that did not finish waits for the next try. */
const lookAgainSeconds = 3 * 60 * 60;
const daySeconds = 24 * 60 * 60;

export type DailyLook = Readonly<{ accountId: string; connectionId: string; startedAt: Date }>;

/**
 * Takes the connected seller who waits longest for the daily look: one with a card in stock whose eBay listing is not
 * managed and of which nothing is known to have changed. A card added today was just read from eBay.
 */
export async function claimDailyLook(db: PgQueryable, environment: ChannelEnvironment): Promise<DailyLook | null> {
  const { rows } = await db.query<DailyLook>(
    `UPDATE channels_ebay_seller_bindings SET cards_check_due_at=now()+make_interval(secs => $2)
     WHERE binding_id=(SELECT binding.binding_id FROM channels_ebay_seller_bindings binding
       WHERE binding.environment=$1 AND binding.current_connection_id IS NOT NULL
         AND binding.capabilities ? 'listingCensus'
         AND (binding.cards_check_due_at IS NULL OR binding.cards_check_due_at<=now())
         AND EXISTS (SELECT 1 FROM channels_ebay_card_origins origin
           JOIN channels_inventory_item_facts item ON item.item_id=origin.item_id AND item.account_id=origin.account_id
             AND item.total_quantity>0
           WHERE origin.binding_id=binding.binding_id AND origin.external_listing_id IS NOT NULL
             AND origin.missing_at IS NULL AND origin.confirmed_at IS NULL
             AND origin.added_at<now()-make_interval(secs => $3) AND NOT ${managedSql})
       ORDER BY binding.cards_check_due_at NULLS FIRST,binding.binding_id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING account_id AS "accountId",current_connection_id AS "connectionId",now() AS "startedAt"`,
    [environment, lookAgainSeconds, daySeconds],
  );
  return rows[0] ?? null;
}

/** Whether the scan that names the listings eBay was asked to move is from the last day. After that they are found again. */
export async function scannedToday(db: PgQueryable, streamId: string, version: string) {
  const { rows } = await db.query(
    "SELECT 1 FROM event_store_events WHERE stream_id=$1 AND stream_version=$2 AND recorded_at>now()-make_interval(secs => $3)",
    [streamId, version, daySeconds],
  );
  return rows.length > 0;
}

/** How long eBay's listing search may still show a listing that sold. */
const searchLagSeconds = 60 * 60;

/**
 * Records what a finished listing check or daily look read, in the transaction that finishes it. `startedAt` is before
 * its first read, so it says nothing about a card added since, or one that the seller looked at since, and nothing at all
 * once a reading that began later is recorded. A check that moves listings reads twice under one `startedAt`, in order.
 * A managed listing is never missing: its sales were counted here until it ended. The next daily look is a day away.
 *
 * eBay's search can still show a listing for a while after it sold, so one found soon after a sale is not taken for live.
 *
 * It comes after every change to order reads and sale links, which is the order in which eBay's orders are saved.
 */
export async function recordOriginReading(
  db: PgQueryable,
  bindingId: string,
  reading: OriginReading | null,
  startedAt: Date,
) {
  if (!reading) return;
  const latest = await db.query(
    `UPDATE channels_ebay_seller_bindings SET cards_read_at=$2,cards_check_due_at=now()+make_interval(secs => $3)
     WHERE binding_id=$1 AND (cards_read_at IS NULL OR cards_read_at<=$2) RETURNING binding_id`,
    [bindingId, startedAt, daySeconds],
  );
  if (!latest.rows.length) return;
  await db.query(
    `UPDATE channels_ebay_card_origins origin SET
       seen_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN $4 ELSE seen_at END,
       missing_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN CASE WHEN missing_at>$4 THEN missing_at END
         WHEN ${managedSql} THEN missing_at ELSE coalesce(missing_at,$4) END,
       managed_at=CASE WHEN ${managedSql} THEN coalesce(managed_at,$4) END,
       confirmed_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN NULL ELSE confirmed_at END,
       retry_at=now(),attempts=0
     WHERE binding_id=$1 AND external_listing_id<>ALL($3::text[]) AND added_at<$4
       AND (confirmed_at IS NULL OR confirmed_at<$4)
       AND (external_listing_id<>ALL($2::text[]) OR sold_at IS NULL OR sold_at<$4-make_interval(secs => $5) OR ${managedSql})`,
    [bindingId, reading.live, reading.unclear, startedAt, searchLagSeconds],
  );
}

/**
 * Orders eBay reports for these listings. They say at once that an unmanaged card sold, unless the seller answered or a
 * check saw the listing for sale since. Only a later sale than the last one counts, so the same order changes nothing when
 * it is read again. `missing_at` moves with it, so an answer about an earlier sale is refused.
 */
export async function recordOriginSales(
  db: PgQueryable,
  bindingId: string,
  sales: readonly Readonly<{ listingId: string; soldAt: string }>[],
) {
  if (!sales.length) return;
  await db.query(
    `UPDATE channels_ebay_card_origins origin SET sold_at=sale.sold_at,
       missing_at=CASE WHEN coalesce(origin.confirmed_at,origin.missing_at)>=sale.sold_at THEN origin.missing_at ELSE greatest(now(),sale.sold_at) END,
       confirmed_at=CASE WHEN origin.confirmed_at>=sale.sold_at THEN origin.confirmed_at END,
       retry_at=now(),attempts=0
     FROM (SELECT listing_id,max(sold_at) AS sold_at FROM unnest($2::text[],$3::timestamptz[]) line(listing_id,sold_at)
       GROUP BY listing_id) sale
     WHERE origin.binding_id=$1 AND origin.external_listing_id=sale.listing_id AND NOT ${managedSql}
       AND (origin.sold_at IS NULL OR origin.sold_at<sale.sold_at)
       AND (origin.seen_at IS NULL OR origin.seen_at-make_interval(secs => $4)<sale.sold_at)`,
    [bindingId, sales.map((sale) => sale.listingId), sales.map((sale) => sale.soldAt), searchLagSeconds],
  );
}

export type MissingCard = Readonly<{
  itemId: string;
  title: string | null;
  subtitle: string | null;
  certificate: string | null;
  /** The eBay listing it was added from, while the seller's eBay account is known. */
  externalListingId: string | null;
  /** `ended`: eBay no longer sells it. `unknown`: nothing can say, because eBay is no longer connected. */
  state: "ended" | "unknown";
  missingAt: Date | null;
  /** What this row was read from. The seller's answer repeats it, and is refused once the card is missing anew. */
  seen: string | null;
  listingId: string | null;
  /** What its listing here is, as far as Channels knows. Null without one. */
  listingStatus: "draft" | "active" | "paused" | null;
  /** Its sales on eBay were counted here until eBay was disconnected, so nothing takes it off sale. */
  staysOnSale: boolean;
}>;

export const shownMissingCards = 100;

// To the microsecond, which a JavaScript date would lose.
const seenSql = `(extract(epoch FROM origin.missing_at)*1000000)::bigint::text`;

/** The cards still in stock that wait for the seller to say what became of them, the latest first. */
export async function readMissingCards(db: PgQueryable, accountId: string) {
  const { rows } = await db.query<MissingCard & { total: number }>(
    `SELECT origin.item_id AS "itemId",here.item_title AS title,here.item_subtitle AS subtitle,
       here.graded_card->>'certificationNumber' AS certificate,origin.external_listing_id AS "externalListingId",
       CASE WHEN origin.missing_at IS NULL THEN 'unknown' ELSE 'ended' END AS state,origin.missing_at AS "missingAt",${seenSql} AS seen,
       here.listing_id AS "listingId",here.listing_status AS "listingStatus",
       NOT ${goneSql} AS "staysOnSale",count(*) OVER ()::int AS total
     FROM channels_ebay_card_origins origin
     JOIN channels_inventory_item_facts item ON item.item_id=origin.item_id AND item.account_id=origin.account_id
       AND item.total_quantity>0
     LEFT JOIN LATERAL (SELECT * FROM channels_listing_publication_facts listing
       WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
         AND listing.listing_status<>'withdrawn'
       ORDER BY listing.listing_status='active' DESC,listing.listing_id LIMIT 1) here ON true
     WHERE origin.account_id=$1 AND NOT ${settledSql} AND (origin.missing_at IS NOT NULL OR NOT ${reachableSql})
       AND NOT ${orderAskedSql}
     ORDER BY origin.missing_at DESC NULLS LAST,origin.item_id LIMIT ${shownMissingCards}`,
    [accountId],
  );
  return { total: rows[0]?.total ?? 0, cards: rows.map(({ total: _total, ...card }) => card) };
}

/**
 * The seller's word that the card is still there. Refused while eBay may still be selling it, while an order of it waits
 * for an answer, and when the card was missing anew since the seller saw it.
 */
export async function confirmCardStillHere(
  db: PgQueryable,
  accountId: string,
  { itemId, seen }: Pick<MissingCard, "itemId" | "seen">,
) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_card_origins origin SET confirmed_at=coalesce(origin.confirmed_at,greatest(now(),origin.missing_at)),
       retry_at=now(),attempts=0
     WHERE origin.account_id=$1 AND origin.item_id=$2 AND ${seenSql} IS NOT DISTINCT FROM $3 AND NOT ${orderAskedSql}
       AND (origin.confirmed_at IS NOT NULL OR origin.missing_at IS NOT NULL OR NOT ${reachableSql})
     RETURNING origin.item_id`,
    [accountId, itemId, seen],
  );
  return rows.length === 1;
}

export type OriginHold = Readonly<{
  accountId: string;
  itemId: string;
  bindingId: string;
  /** The pauses to let go, or the ones made so far with the one to make now last. */
  holdIds: readonly string[];
  /** The card may be sold here again, so its listings go back to what they were. */
  settled: boolean;
  listingIds: readonly string[];
}>;

const onSaleSql = `EXISTS (SELECT 1 FROM channels_listing_publication_facts listing
  WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
    AND listing.listing_status='active')`;
/** The longest wait between two tries. */
const slowestSeconds = 60 * 60;
/** Normally enough for these facts to show a pause. A listing that is for sale after that was put back on sale. */
const settleSeconds = 5 * 60;

/**
 * Takes one card that is for sale here and may not be, however it came on sale, or one whose listings may go back. It
 * comes due again, later each time, until done. Each time it was put back on sale it is paused under a new name, because
 * a pause that something else ended, or that was let go, is never Marketplace's to make again. Once its listings may have
 * begun to go back, `held_at` is the epoch, so the next pause has a new name and waits for nothing, also when the last one
 * never finished.
 *
 * A try that did not finish is repeated under its name. Only while an older release is unfinished does every fourth try
 * take a new one, because that release may put a listing back behind the pause, which the same name can't undo.
 */
export async function claimOriginHold(db: PgQueryable): Promise<OriginHold | null> {
  const { rows } = await db.query<OriginHold>(
    `WITH next AS (SELECT origin.account_id,origin.item_id,${settledSql} AS settled FROM channels_ebay_card_origins origin
       WHERE origin.retry_at<=now() AND ${watchedSql}
         AND CASE WHEN ${settledSql} THEN origin.hold_ids<>'{}' ELSE ${goneSql} AND ${onSaleSql}
           AND (origin.held_at IS NULL OR origin.held_at<now()-make_interval(secs => $3)) END
       ORDER BY origin.retry_at,origin.item_id LIMIT 1 FOR UPDATE SKIP LOCKED)
     UPDATE channels_ebay_card_origins origin SET attempts=origin.attempts+1,
       hold_ids=CASE WHEN next.settled OR (origin.held_at IS NULL AND origin.hold_ids<>'{}'
         AND NOT (cardinality(origin.hold_ids)>1 AND origin.attempts%4=2)) THEN origin.hold_ids
         ELSE origin.hold_ids||$1::uuid END,
       held_at=CASE WHEN next.settled THEN 'epoch'::timestamptz END,
       retry_at=now()+make_interval(secs => least(60*power(2,least(origin.attempts,10)),$2))
     FROM next WHERE origin.account_id=next.account_id AND origin.item_id=next.item_id
     RETURNING origin.account_id AS "accountId",origin.item_id AS "itemId",origin.binding_id AS "bindingId",
       origin.hold_ids::text[] AS "holdIds",next.settled,
       ARRAY(SELECT listing.listing_id FROM channels_listing_publication_facts listing
         WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
         ORDER BY listing.listing_id) AS "listingIds"`,
    [randomUUID(), slowestSeconds, settleSeconds],
  );
  return rows[0] ?? null;
}

export async function finishOriginHold(db: PgQueryable, hold: OriginHold) {
  await db.query(
    `UPDATE channels_ebay_card_origins SET held_at=CASE WHEN $4 THEN NULL ELSE now() END,
       hold_ids=CASE WHEN $4 THEN '{}' ELSE hold_ids END,retry_at=now(),attempts=0
     WHERE account_id=$1 AND item_id=$2 AND hold_ids=$3::uuid[]`,
    [hold.accountId, hold.itemId, hold.holdIds, hold.settled],
  );
}

/** Forgets the cards of closed accounts, and which eBay listing a card had once the seller's eBay account is forgotten. */
export async function forgetCardOrigins(db: PgQueryable) {
  await db.query(
    `DELETE FROM channels_ebay_card_origins origin WHERE EXISTS (SELECT 1 FROM channels_ebay_closed_accounts closed
     WHERE closed.account_id=origin.account_id)`,
  );
  await db.query(
    `UPDATE channels_ebay_card_origins origin SET external_listing_id=NULL
     WHERE origin.external_listing_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.binding_id=origin.binding_id AND binding.subject_fingerprint IS NOT NULL)`,
  );
}
