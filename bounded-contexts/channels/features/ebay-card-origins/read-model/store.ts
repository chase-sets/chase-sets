import { randomUUID } from "node:crypto";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { OriginReading } from "../domain/card-origin";

// Cards that were added from an eBay listing. Anything added before this was kept, or by a process of an earlier
// release, is taken from the rows of the confirmed listings.
const addedSql = `INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at)
  SELECT stock.account_id,stock.item_id,binding.binding_id,stock.listing_id,stock.updated_at
  FROM channels_ebay_listing_stock stock
  JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=stock.connection_id
    AND binding.account_id=stock.account_id AND binding.subject_fingerprint IS NOT NULL
  WHERE stock.status='added'`;

/**
 * One row per inventory item that was added from an eBay listing, for as long as the account exists. `missing_at` is
 * when a listing check first saw that listing sold or ended, and `confirmed_at` when the seller said that the card is
 * still there. `hold_id` names the pause of its listings here, from before it is asked for until it is let go, and
 * `held_at` is when they were all paused.
 */
export const ebayCardOriginMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20270101_channels_ebay_card_origins",
    description: "Remember which eBay listing a card was added from, so it is not sold here after it sold there.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_card_origins (
  account_id text NOT NULL, item_id text NOT NULL, binding_id text NOT NULL, external_listing_id text,
  added_at timestamptz NOT NULL, seen_at timestamptz, missing_at timestamptz, confirmed_at timestamptz,
  hold_id uuid, held_at timestamptz, retry_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, item_id),
  CHECK (held_at IS NULL OR hold_id IS NOT NULL)
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_card_origins_binding_idx ON channels_ebay_card_origins(binding_id)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_card_origins_hold_idx ON channels_ebay_card_origins(retry_at)
  WHERE missing_at IS NOT NULL OR hold_id IS NOT NULL`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_sale_links_item_idx
  ON channels_ebay_sale_links(account_id,inventory_item_id)`,
      `${addedSql} ON CONFLICT DO NOTHING`,
    ],
  },
];

/** Chase Sets manages its eBay listing, so a sale there is counted here. A disconnect ends this. */
const managedSql = `EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id)`;

/** Whether nothing stands against selling the card here: it is managed, or the seller said that it is still there. */
const settledSql = `(origin.confirmed_at IS NOT NULL OR ${managedSql})`;

/** Whether a listing check can still say what became of the eBay listing. */
const reachableSql = `(origin.external_listing_id IS NOT NULL AND EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
  JOIN channels_connection_facts connection ON connection.connection_id=binding.current_connection_id
    AND connection.status<>'disconnected'
  WHERE binding.binding_id=origin.binding_id))`;

export async function rememberAddedCards(db: PgQueryable, accountId?: string) {
  await db.query(`${addedSql} AND ($1::text IS NULL OR stock.account_id=$1) ON CONFLICT DO NOTHING`, [
    accountId ?? null,
  ]);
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

/**
 * Records what a finished listing check read, in the transaction that finishes it. `startedAt` is before its first
 * read, so it says nothing about a card added since, or about one the seller looked at since. A managed listing is
 * never missing: its sales were counted here until it ended.
 */
export async function recordOriginReading(
  db: PgQueryable,
  bindingId: string,
  reading: OriginReading | null,
  startedAt: Date,
) {
  if (!reading) return;
  await db.query(
    `UPDATE channels_ebay_card_origins origin SET
       seen_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN $4 ELSE seen_at END,
       missing_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN NULL
         WHEN ${managedSql} THEN missing_at ELSE coalesce(missing_at,$4) END,
       confirmed_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN NULL ELSE confirmed_at END,
       retry_at=now(),attempts=0
     WHERE binding_id=$1 AND external_listing_id<>ALL($3::text[]) AND added_at<$4
       AND (confirmed_at IS NULL OR confirmed_at<$4)`,
    [bindingId, reading.live, reading.unclear, startedAt],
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
  listingId: string | null;
  /** What its listing here is, as far as Channels knows. Null without one. */
  listingStatus: "draft" | "active" | "paused" | null;
}>;

export const shownMissingCards = 100;

/** The cards still in stock that wait for the seller to say what became of them, the latest first. */
export async function readMissingCards(db: PgQueryable, accountId: string) {
  const { rows } = await db.query<MissingCard & { total: number }>(
    `SELECT origin.item_id AS "itemId",here.item_title AS title,here.item_subtitle AS subtitle,
       here.graded_card->>'certificationNumber' AS certificate,origin.external_listing_id AS "externalListingId",
       CASE WHEN origin.missing_at IS NULL THEN 'unknown' ELSE 'ended' END AS state,origin.missing_at AS "missingAt",
       here.listing_id AS "listingId",here.listing_status AS "listingStatus",
       count(*) OVER ()::int AS total
     FROM channels_ebay_card_origins origin
     JOIN channels_inventory_item_facts item ON item.item_id=origin.item_id AND item.account_id=origin.account_id
       AND item.total_quantity>0
     LEFT JOIN LATERAL (SELECT * FROM channels_listing_publication_facts listing
       WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
         AND listing.listing_status<>'withdrawn'
       ORDER BY listing.listing_status='active' DESC,listing.listing_id LIMIT 1) here ON true
     WHERE origin.account_id=$1 AND NOT ${settledSql} AND (origin.missing_at IS NOT NULL OR NOT ${reachableSql})
     ORDER BY origin.missing_at DESC NULLS LAST,origin.item_id LIMIT ${shownMissingCards}`,
    [accountId],
  );
  return { total: rows[0]?.total ?? 0, cards: rows.map(({ total: _total, ...card }) => card) };
}

/** The seller's word that the card is still there. Refused while eBay may still be selling it. */
export async function confirmCardStillHere(db: PgQueryable, accountId: string, itemId: string) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_card_origins origin SET confirmed_at=coalesce(origin.confirmed_at,now()),retry_at=now(),attempts=0
     WHERE origin.account_id=$1 AND origin.item_id=$2
       AND (origin.confirmed_at IS NOT NULL OR origin.missing_at IS NOT NULL OR NOT ${reachableSql})
     RETURNING origin.item_id`,
    [accountId, itemId],
  );
  return rows.length === 1;
}

export type OriginHold = Readonly<{
  accountId: string;
  itemId: string;
  bindingId: string;
  holdId: string;
  /** The card may be sold here again, so its listings go back to what they were. */
  settled: boolean;
  attempts: number;
  listingIds: readonly string[];
  /** Whether one of them is for sale, as far as Channels knows. */
  onSale: boolean;
}>;

const onSaleSql = `EXISTS (SELECT 1 FROM channels_listing_publication_facts listing
  WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
    AND listing.listing_status='active')`;
/** The longest wait between two tries, and far longer than these facts take to show a pause. */
const slowestSeconds = 60 * 60;
// On sale again although it was paused, by something that does not ask Channels.
const backOnSaleSql = `(origin.held_at<now()-make_interval(secs => $2) AND ${onSaleSql})`;

/** Takes one card whose listings here have to be paused or put back. It comes due again, later each time, until done. */
export async function claimOriginHold(db: PgQueryable): Promise<OriginHold | null> {
  const { rows } = await db.query<OriginHold>(
    `WITH next AS (SELECT origin.account_id,origin.item_id,${settledSql} AS settled FROM channels_ebay_card_origins origin
       WHERE origin.retry_at<=now() AND (origin.missing_at IS NOT NULL OR origin.hold_id IS NOT NULL)
         AND CASE WHEN ${settledSql} THEN origin.hold_id IS NOT NULL
         ELSE origin.missing_at IS NOT NULL AND (origin.held_at IS NULL OR ${backOnSaleSql}) END
       ORDER BY origin.retry_at,origin.item_id LIMIT 1 FOR UPDATE SKIP LOCKED)
     UPDATE channels_ebay_card_origins origin SET attempts=origin.attempts+1,
       hold_id=CASE WHEN next.settled OR origin.held_at IS NULL THEN coalesce(origin.hold_id,$1) ELSE $1 END,
       held_at=CASE WHEN next.settled THEN origin.held_at END,
       retry_at=now()+make_interval(secs => least(60*power(2,least(origin.attempts,10)),$2))
     FROM next WHERE origin.account_id=next.account_id AND origin.item_id=next.item_id
     RETURNING origin.account_id AS "accountId",origin.item_id AS "itemId",origin.binding_id AS "bindingId",
       origin.hold_id AS "holdId",origin.attempts,next.settled,
       ${onSaleSql} AS "onSale",
       ARRAY(SELECT listing.listing_id FROM channels_listing_publication_facts listing
         WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
         ORDER BY listing.listing_id) AS "listingIds"`,
    [randomUUID(), slowestSeconds],
  );
  return rows[0] ?? null;
}

export async function finishOriginHold(db: PgQueryable, hold: OriginHold) {
  await db.query(
    `UPDATE channels_ebay_card_origins SET held_at=CASE WHEN $4 THEN NULL ELSE now() END,
       hold_id=CASE WHEN $4 THEN NULL ELSE hold_id END,retry_at=now(),attempts=0
     WHERE account_id=$1 AND item_id=$2 AND hold_id=$3`,
    [hold.accountId, hold.itemId, hold.holdId, hold.settled],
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
