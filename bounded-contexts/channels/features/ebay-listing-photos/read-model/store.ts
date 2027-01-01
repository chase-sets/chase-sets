import { randomUUID } from "node:crypto";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import { maximumPhotoCards, type BroughtPhoto, type MissedPhoto, type PhotoFailure } from "../domain/listing-photos";
import { stockDraftSql } from "../../ebay-listing-stock/read-model/store";
import type { SlabDraft } from "./slab-drafts";

/**
 * One row per eBay listing whose photos a seller asked for. It waits until the listing's card is in inventory, and
 * then says which photos came into the card's draft listing. Marketplace keeps the photos.
 */
export const ebayListingPhotoMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261230_channels_ebay_listing_photos",
    description: "Let a seller bring the photos of their eBay listings into the draft listings of the same cards.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_photos (
  connection_id text NOT NULL, listing_id text NOT NULL, account_id text NOT NULL, authority jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting','done','failed')),
  reason text, brought jsonb NOT NULL DEFAULT '[]', missed jsonb NOT NULL DEFAULT '[]',
  left_out integer NOT NULL DEFAULT 0 CHECK (left_out>=0),
  asked_at timestamptz NOT NULL DEFAULT now(), due_at timestamptz, lease_id uuid, attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id, listing_id),
  CHECK ((due_at IS NOT NULL) = (status = 'waiting')),
  CHECK ((status = 'failed') = (reason IS NOT NULL))
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_photos_due_idx
  ON channels_ebay_listing_photos(due_at) WHERE due_at IS NOT NULL`,
    ],
  },
  {
    migrationId: "20261231_channels_ebay_listing_photo_drafts",
    description: "Name the draft of a card that was added to inventory without the list of a seller's eBay slabs.",
    statements: ["ALTER TABLE channels_ebay_listing_photos ADD COLUMN IF NOT EXISTS draft_id text"],
  },
];

type Target = Readonly<{ connectionId: string; accountId: string }>;
/** Who asked, so what is added later is recorded under their name. */
type Authority = Readonly<{ tenantId: string; userId: string }>;
const authorityOf = ({ tenantId, audit }: EventStoreContext): Authority => ({
  tenantId,
  userId: audit.performedByUserId,
});
export const contextOf = (accountId: string, { tenantId, userId }: Authority) =>
  ({ tenantId, audit: { performedByUserId: userId, forAccountId: accountId } }) as EventStoreContext;

const waiting = `account_id=EXCLUDED.account_id,authority=EXCLUDED.authority,status='waiting',reason=NULL,missed='[]',
  left_out=0,asked_at=now(),due_at=now(),lease_id=NULL,attempts=0`;

/** Asks for the photos of cards that are in inventory already. False when one of them is not. */
export async function requestPhotos(
  db: PgQueryable,
  target: Target,
  listingIds: readonly string[],
  matched: readonly SlabDraft[],
  context: EventStoreContext,
): Promise<boolean> {
  const { rows } = await db.query<{ known: number }>(
    `WITH matched AS (SELECT "listingId" AS listing_id,"draftId" AS draft_id
       FROM jsonb_to_recordset($5::jsonb) AS slab("listingId" text,"draftId" text) WHERE "listingId"=ANY($3::text[])),
     wanted AS (SELECT listing_id,draft_id FROM matched
       UNION ALL SELECT listing_id,NULL FROM channels_ebay_listing_stock
         WHERE connection_id=$1 AND account_id=$2 AND status='added' AND listing_id=ANY($3::text[])
           AND listing_id NOT IN (SELECT listing_id FROM matched)),
     asked AS (INSERT INTO channels_ebay_listing_photos AS photos(connection_id,listing_id,account_id,authority,status,due_at,draft_id)
       SELECT $1,listing_id,$2,$4,'waiting',now(),draft_id FROM wanted
       ON CONFLICT(connection_id,listing_id) DO UPDATE SET ${waiting},draft_id=EXCLUDED.draft_id
         WHERE photos.status<>'waiting' OR photos.draft_id IS DISTINCT FROM EXCLUDED.draft_id)
     SELECT count(*)::integer AS known FROM wanted`,
    [
      target.connectionId,
      target.accountId,
      listingIds,
      JSON.stringify(authorityOf(context)),
      JSON.stringify(matched.map(({ listingId, draftId }) => ({ listingId, draftId }))),
    ],
  );
  return rows[0]!.known === listingIds.length;
}

/** Keeps the seller's word on photos with the cards they confirm. The photos are read once a card is in inventory. */
export async function requestPhotosWithCards(
  db: PgQueryable,
  target: Target,
  listingIds: readonly string[],
  wanted: boolean,
  context: EventStoreContext,
) {
  const cards = `SELECT listing_id FROM channels_ebay_listing_stock
    WHERE connection_id=$1 AND account_id=$2 AND status<>'added' AND listing_id=ANY($3::text[])`;
  const values = [target.connectionId, target.accountId, listingIds];
  await db.query(
    `DELETE FROM channels_ebay_listing_photos WHERE connection_id=$1 AND listing_id IN (${cards})`,
    values,
  );
  if (wanted)
    await db.query(
      `INSERT INTO channels_ebay_listing_photos(connection_id,listing_id,account_id,authority,status,due_at)
       SELECT $1,listing_id,$2,$4,'waiting',now() FROM (${cards}) card`,
      [...values, JSON.stringify(authorityOf(context))],
    );
}

export type PhotoRow = Readonly<{
  listingId: string;
  /** The draft that was found by the slab. Null for the one the list gave its card. */
  draftId: string | null;
  status: "waiting" | "done" | "failed";
  reason: PhotoFailure | null;
  brought: readonly BroughtPhoto[];
  missed: readonly MissedPhoto[];
  leftOut: number;
}>;

export async function readPhotoRows(
  db: PgQueryable,
  target: Target,
  listingIds: readonly string[],
): Promise<ReadonlyMap<string, PhotoRow>> {
  const { rows } = await db.query<PhotoRow>(
    `SELECT listing_id AS "listingId",draft_id AS "draftId",status,reason,brought,missed,left_out AS "leftOut"
     FROM channels_ebay_listing_photos WHERE connection_id=$1 AND account_id=$2 AND listing_id=ANY($3::text[])`,
    [target.connectionId, target.accountId, listingIds],
  );
  return new Map(rows.map((row) => [row.listingId, row]));
}

export type PhotoClaim = Target &
  Readonly<{
    listingId: string;
    draftId: string;
    /** The draft was found by the slab's certificate, so that must still hold when photos come in. */
    matched: boolean;
    authority: Authority;
    brought: readonly BroughtPhoto[];
    attempts: number;
    lease: string;
  }>;

/** Takes the cards of the seller who waits longest, as many as one read of eBay answers for. */
export async function claimPhotos(
  db: PgQueryable,
  environment: ChannelEnvironment,
  leaseSeconds: number,
): Promise<readonly PhotoClaim[]> {
  const due = `channels_ebay_listing_photos photos
     LEFT JOIN channels_ebay_listing_stock stock ON stock.connection_id=photos.connection_id
       AND stock.listing_id=photos.listing_id AND stock.account_id=photos.account_id AND stock.status='added'`;
  const known = "coalesce(stock.draft_id,photos.draft_id) IS NOT NULL";
  const { rows } = await db.query<PhotoClaim>(
    `WITH seller AS (SELECT photos.connection_id FROM ${due}
       JOIN channels_connection_facts connection ON connection.connection_id=photos.connection_id
         AND connection.environment=$2 AND connection.status='active'
       WHERE photos.due_at<=now() AND ${known} ORDER BY photos.due_at,photos.connection_id LIMIT 1),
     next AS (SELECT photos.connection_id,photos.listing_id,coalesce(photos.draft_id,${stockDraftSql}) AS draft_id,
         photos.draft_id IS NOT NULL AS matched FROM ${due}
       JOIN seller ON seller.connection_id=photos.connection_id
       WHERE photos.due_at<=now() AND ${known} ORDER BY photos.due_at,photos.listing_id LIMIT $4 FOR UPDATE OF photos SKIP LOCKED)
     UPDATE channels_ebay_listing_photos photos
       SET lease_id=$1,attempts=photos.attempts+1,due_at=now()+make_interval(secs=>$3)
     FROM next WHERE photos.connection_id=next.connection_id AND photos.listing_id=next.listing_id
     RETURNING photos.connection_id AS "connectionId",photos.account_id AS "accountId",photos.listing_id AS "listingId",
       next.draft_id AS "draftId",next.matched,photos.authority,photos.brought,photos.attempts,photos.lease_id AS lease`,
    [randomUUID(), environment, leaseSeconds, maximumPhotoCards],
  );
  return rows;
}

/** Another worker took the cards, or the connection ended, so nothing more may happen for this claim. */
export class PhotoLeaseLost extends Error {}

/** Keeps every card of a claim that is not finished, so a card with many photos does not cost the next ones their turn. */
export async function keepPhotoLease(db: PgQueryable, { connectionId, listingId, lease }: PhotoClaim, seconds: number) {
  const { rows } = await db.query<{ listing_id: string }>(
    `UPDATE channels_ebay_listing_photos SET due_at=clock_timestamp()+make_interval(secs=>$3)
     WHERE connection_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING listing_id`,
    [connectionId, lease, seconds],
  );
  if (!rows.some((row) => row.listing_id === listingId)) throw new PhotoLeaseLost("The photos are no longer held.");
}

async function change(db: PgQueryable, claim: PhotoClaim, assignments: string, values: readonly unknown[]) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_listing_photos SET ${assignments}
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3 AND due_at>clock_timestamp() RETURNING listing_id`,
    [claim.connectionId, claim.listingId, claim.lease, ...values],
  );
  if (!rows.length) throw new PhotoLeaseLost("The photos are no longer held.");
}

export const saveBroughtPhotos = (db: PgQueryable, claim: PhotoClaim, brought: readonly BroughtPhoto[]) =>
  change(db, claim, "brought=$4", [JSON.stringify(brought)]);
export const finishPhotos = (db: PgQueryable, claim: PhotoClaim, missed: readonly MissedPhoto[], leftOut: number) =>
  change(db, claim, "status='done',due_at=NULL,lease_id=NULL,missed=$4,left_out=$5", [JSON.stringify(missed), leftOut]);
export const failPhotos = (db: PgQueryable, claim: PhotoClaim, reason: PhotoFailure) =>
  change(db, claim, "status='failed',due_at=NULL,lease_id=NULL,reason=$4", [reason]);
export const postponePhotos = (db: PgQueryable, claim: PhotoClaim, seconds: number) =>
  change(db, claim, "lease_id=NULL,due_at=now()+make_interval(secs=>$4)", [seconds]);

/** What a seller asked for this long ago is no longer kept. */
export const oldPhotosSql = "photos.asked_at<now()-interval '90 days'";

/** Removes what belongs to a connection that has ended or a card nobody kept, and old results. */
export async function forgetPhotos(db: PgQueryable) {
  await db.query(
    `DELETE FROM channels_ebay_listing_photos photos WHERE ${oldPhotosSql}
     OR NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.current_connection_id=photos.connection_id)
     OR (photos.draft_id IS NULL AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_stock stock
       WHERE stock.connection_id=photos.connection_id AND stock.listing_id=photos.listing_id))`,
  );
}
