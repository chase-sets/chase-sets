import { randomUUID } from "node:crypto";
import type { BcRetentionSweep, BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import {
  presentListing,
  publishableStock,
  type ListingFactRow,
  type ListingStockRow,
} from "../../listing-composition/read-model/queries";
import type { ChannelStockAllocationBufferPolicyValue } from "../../listing-composition/domain/allocation";
import { minimumPriceMinor, type ListedSlab, type NewListingFacts } from "../domain/new-listing";

/**
 * Listings the seller asked for that eBay does not have yet. A row is waiting while `due_at` is set,
 * refused once `reason` is, and gone once eBay has the listing.
 */
export const ebayNewListingMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261226_channels_ebay_new_listings",
    description: "Queue the eBay listings a seller asks Chase Sets to create.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_new_listings (
  connection_id text NOT NULL, listing_id text NOT NULL, account_id text NOT NULL,
  photos jsonb NOT NULL, context jsonb NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz, attempts integer NOT NULL DEFAULT 0, lease_id uuid,
  publishing_at timestamptz, reason text, message text,
  PRIMARY KEY (connection_id, listing_id),
  CHECK ((due_at IS NULL) = (reason IS NOT NULL))
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_new_listings_due_idx
  ON channels_ebay_new_listings(due_at) WHERE due_at IS NOT NULL`,
    ],
  },
];

export const ebayNewListingRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    // eBay's answer to a request nobody came back to. The listing itself can be sent again at any time.
    name: "forgotten-ebay-listing-refusals",
    tableName: "channels_ebay_new_listings",
    predicateSql: "candidate.due_at IS NULL AND candidate.requested_at < CURRENT_TIMESTAMP - interval '90 days'",
    orderBySql: "candidate.requested_at ASC, candidate.connection_id ASC, candidate.listing_id ASC",
    intervalMs: 60 * 60 * 1000,
    batchLimit: 500,
  },
];

/** Why eBay does not have the listing, when its owner has to look at it. */
export const newListingRefusals = ["already-listed", "refused", "unanswered"] as const;
export type NewListingRefusal = (typeof newListingRefusals)[number];

type Target = Readonly<{ connectionId: string; accountId: string }>;
export type NewListingRow = Readonly<{
  listingId: string;
  waiting: boolean;
  reason: NewListingRefusal | null;
  message: string | null;
}>;

export async function readNewListingRows(db: PgQueryable, target: Target): Promise<readonly NewListingRow[]> {
  const { rows } = await db.query<NewListingRow>(
    `SELECT listing_id AS "listingId",due_at IS NOT NULL AS waiting,reason,message FROM channels_ebay_new_listings
     WHERE connection_id=$1 AND account_id=$2 ORDER BY requested_at,listing_id`,
    [target.connectionId, target.accountId],
  );
  return rows;
}

/** Asks again for a refused listing and leaves one that is already waiting alone. */
export async function requestNewListings(
  db: PgQueryable,
  target: Target,
  listings: readonly Readonly<{ listingId: string; photos: readonly string[] }>[],
  context: EventStoreContext,
) {
  await db.query(
    `INSERT INTO channels_ebay_new_listings AS queued(connection_id,listing_id,account_id,photos,context,due_at)
     SELECT $1,wanted."listingId",$2,wanted.photos,$4,now()
       FROM jsonb_to_recordset($3::jsonb) AS wanted("listingId" text,photos jsonb)
     ON CONFLICT(connection_id,listing_id) DO UPDATE SET photos=EXCLUDED.photos,context=EXCLUDED.context,
       requested_at=now(),due_at=now(),attempts=0,lease_id=NULL,reason=NULL,message=NULL
     WHERE queued.account_id=EXCLUDED.account_id AND queued.due_at IS NULL`,
    [target.connectionId, target.accountId, JSON.stringify(listings), JSON.stringify(context)],
  );
}

export type NewListingClaim = Target &
  Readonly<{
    lease: string;
    listings: readonly Readonly<{
      listingId: string;
      photos: readonly string[];
      context: EventStoreContext;
      attempts: number;
      publishingAt: Date | null;
    }>[];
  }>;

/**
 * Takes one seller's oldest waiting listings, the one that waited longest first, since a pass may not get to all of
 * them. A worker that dies gives them back when the lease ends.
 */
export async function claimNewListings(
  db: PgQueryable,
  environment: ChannelEnvironment,
  limits: Readonly<{ rows: number; leaseSeconds: number }>,
): Promise<NewListingClaim | null> {
  const lease = randomUUID();
  const { rows } = await db.query<
    Target & {
      listingId: string;
      photos: string[];
      context: EventStoreContext;
      attempts: number;
      publishingAt: Date | null;
    }
  >(
    `WITH next AS (SELECT queued.connection_id FROM channels_ebay_new_listings queued
       JOIN channels_connection_facts connection ON connection.connection_id=queued.connection_id
         AND connection.environment=$2 AND connection.status='active'
       WHERE queued.due_at<=now() ORDER BY queued.due_at,queued.connection_id LIMIT 1),
     due AS (SELECT queued.connection_id,queued.listing_id,queued.due_at FROM channels_ebay_new_listings queued JOIN next USING(connection_id)
       WHERE queued.due_at<=now() ORDER BY queued.due_at,queued.listing_id LIMIT $3 FOR UPDATE OF queued SKIP LOCKED),
     taken AS (UPDATE channels_ebay_new_listings queued SET lease_id=$1,attempts=queued.attempts+1,
       due_at=now()+make_interval(secs=>$4)
     FROM due WHERE queued.connection_id=due.connection_id AND queued.listing_id=due.listing_id
     RETURNING queued.connection_id AS "connectionId",queued.account_id AS "accountId",queued.listing_id AS "listingId",
       queued.photos,queued.context,queued.attempts,queued.publishing_at AS "publishingAt",
       due.due_at AS "waitedSince")
     SELECT "connectionId","accountId","listingId",photos,context,attempts,"publishingAt"
     FROM taken ORDER BY "waitedSince","listingId"`,
    [lease, environment, limits.rows, limits.leaseSeconds],
  );
  const [first] = rows;
  return first ? { connectionId: first.connectionId, accountId: first.accountId, lease, listings: rows } : null;
}

type Held = Readonly<{ connectionId: string; lease: string }>;
const held = (claim: Held, listingId: string) => [claim.connectionId, listingId, claim.lease];

/** The moment from which a sale on eBay counts. Kept from the first try, whose answer may have been lost. */
export async function startPublishing(db: PgQueryable, claim: Held, listingId: string) {
  const { rows } = await db.query<{ publishingAt: Date }>(
    `UPDATE channels_ebay_new_listings SET publishing_at=coalesce(publishing_at,clock_timestamp())
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3 AND due_at>clock_timestamp()
     RETURNING publishing_at AS "publishingAt"`,
    held(claim, listingId),
  );
  return rows[0]?.publishingAt ?? null;
}

export async function refuseNewListing(
  db: PgQueryable,
  claim: Held,
  listingId: string,
  refusal: Readonly<{ reason: NewListingRefusal; message: string | null }>,
) {
  await db.query(
    `UPDATE channels_ebay_new_listings SET due_at=NULL,lease_id=NULL,publishing_at=NULL,reason=$4,message=$5
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3`,
    [...held(claim, listingId), refusal.reason, refusal.message],
  );
}

/** Gives a listing back for a later try, without counting this one when it never started. */
export async function postponeNewListing(
  db: PgQueryable,
  claim: Held,
  listingId: string,
  seconds: number,
  uncounted = false,
) {
  await db.query(
    `UPDATE channels_ebay_new_listings SET lease_id=NULL,due_at=now()+make_interval(secs=>$4),
       attempts=attempts-CASE WHEN $5 THEN 1 ELSE 0 END
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3`,
    [...held(claim, listingId), seconds, uncounted],
  );
}

/**
 * Keeps a request until the seller's eBay setup works again. eBay has said there is no listing of an earlier try, so
 * nothing is looked for until then, and the listing starts over with all its tries.
 */
export async function awaitSetup(db: PgQueryable, claim: Held, listingId: string, seconds: number) {
  await db.query(
    `UPDATE channels_ebay_new_listings SET lease_id=NULL,due_at=now()+make_interval(secs=>$4),attempts=0,publishing_at=NULL
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3`,
    [...held(claim, listingId), seconds],
  );
}

/** Gives back everything this seller has waiting, because none of it can be sent yet. */
export async function postponeConnection(db: PgQueryable, claim: Held, seconds: number) {
  await db.query(
    `UPDATE channels_ebay_new_listings SET lease_id=NULL,due_at=now()+make_interval(secs=>$3),
       attempts=attempts-CASE WHEN lease_id=$2 THEN 1 ELSE 0 END
     WHERE connection_id=$1 AND (lease_id=$2 OR due_at<=now())`,
    [claim.connectionId, claim.lease, seconds],
  );
}

export async function dropNewListing(db: PgQueryable, claim: Held, listingId: string) {
  await db.query(
    "DELETE FROM channels_ebay_new_listings WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3",
    held(claim, listingId),
  );
}

export async function forgetNewListings(db: PgQueryable, connectionId: string) {
  await db.query("DELETE FROM channels_ebay_new_listings WHERE connection_id=$1", [connectionId]);
}

export async function readListingCheckState(db: PgQueryable, bindingId: string) {
  const { rows } = await db.query<{ state: "checking" | "failed" | "complete" }>(
    "SELECT state FROM channels_ebay_listing_checks WHERE binding_id=$1",
    [bindingId],
  );
  return rows[0]?.state ?? null;
}

/**
 * The graded cards the last finished check saw for sale on eBay, whatever the seller answered about them.
 * Null when there is no such check to read: none ran, or the seller sees its list beside a failed confirmation,
 * which may have failed because that list is out of date.
 */
export async function readListedSlabs(db: PgQueryable, bindingId: string): Promise<readonly ListedSlab[] | null> {
  const { rows } = await db.query<{ listed: ListedSlab[] | null }>(
    `SELECT CASE WHEN result ? 'rows' AND NOT result ? 'state' THEN COALESCE((
       SELECT jsonb_agg(jsonb_build_object('certificate',seen->>'certificate','title',seen->>'title'))
       FROM jsonb_array_elements((result->'rows')||COALESCE(result#>'{legacy,rows}','[]')) seen
       WHERE seen->>'certificate' IS NOT NULL AND seen->>'quantity' IS DISTINCT FROM '0' AND NOT seen ? 'ended'
     ),'[]') END AS listed
     FROM channels_ebay_listing_checks WHERE binding_id=$1`,
    [bindingId],
  );
  return rows[0]?.listed ?? null;
}

/** eBay stops naming an offer's SKU once it sells out, so the next check looks these up itself. */
export async function rememberEbaySkus(db: PgQueryable, bindingId: string, skus: Readonly<Record<string, string>>) {
  await db.query("UPDATE channels_ebay_listing_checks SET skus=skus||$2::jsonb WHERE binding_id=$1", [
    bindingId,
    JSON.stringify(skus),
  ]);
}

/** Cards for sale here that only need a photo before they can go on eBay. */
export async function countListingsWithoutPhoto(
  db: PgQueryable,
  target: Target,
  withPhoto: readonly string[],
  linkedItems: readonly string[],
) {
  const { rows } = await db.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM channels_listing_publication_facts listing
     JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id AND item.account_id=listing.account_id
     LEFT JOIN channels_connection_publication_settings settings ON settings.connection_id=$2
     WHERE listing.account_id=$1 AND listing.listing_status='active' AND listing.price_currency_code='USD'
       AND CASE WHEN listing.channel_prices IS NULL
         THEN listing.price_amount::numeric*(100+coalesce(settings.price_increase_percent,0))
         ELSE (listing.channel_prices->>'ebay')::numeric*100 END>=$5
       AND (listing.graded_card IS NOT NULL OR jsonb_array_length(listing.selected_options)>0)
       AND item.total_quantity>(SELECT COALESCE(SUM(hold.quantity),0) FROM channels_inventory_hold_facts hold
         WHERE hold.item_id=item.item_id AND hold.status='active')
       AND NOT listing.listing_id=ANY($3::text[]) AND NOT listing.inventory_item_id=ANY($4::text[])`,
    [target.accountId, target.connectionId, withPhoto, linkedItems, minimumPriceMinor],
  );
  return rows[0]!.count;
}

/** What Chase Sets knows about these listings right now, in one read however many there are. */
export async function readNewListingFacts(
  db: PgQueryable,
  target: Target,
  listingIds: readonly string[],
  buffer: ChannelStockAllocationBufferPolicyValue,
): Promise<readonly NewListingFacts[]> {
  if (!listingIds.length) return [];
  const { rows } = await db.query<
    ListingFactRow &
      ListingStockRow & {
        storage_location_id: string | null;
        category_ids: string[];
        ebay_game_categories: { categoryId: string; gameName: string | null }[];
        products: string[];
      }
  >(
    `SELECT listing.*,COALESCE(availability.status,'available') AS seller_availability_status,
       item.total_quantity,item.storage_location_id,
       settings.publish_quantity_cap,settings.low_stock_withhold_units,
       allocation.mode AS allocation_mode,allocation.partitions AS allocation_partitions,
       (SELECT COALESCE(SUM(hold.quantity),0) FROM channels_inventory_hold_facts hold
         WHERE hold.item_id=listing.inventory_item_id AND hold.status='active') AS held_quantity,
       ARRAY(SELECT category.category_id FROM channels_catalog_item_category_facts category
         WHERE category.catalog_item_id=listing.catalog_item_id AND category.assigned ORDER BY category.category_id) AS category_ids,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('categoryId', category.category_id,
           'gameName', category_fact.ebay_game_name) ORDER BY category.category_id)
         FROM channels_catalog_item_category_facts category
         LEFT JOIN channels_catalog_category_facts category_fact ON category_fact.category_id=category.category_id
         WHERE category.catalog_item_id=listing.catalog_item_id AND category.assigned), '[]'::jsonb) AS ebay_game_categories,
       ARRAY(SELECT reference.external_key FROM channels_external_product_reference_facts reference
         WHERE reference.provider_key='ebay' AND reference.link_state='linked'
           AND reference.catalog_item_id=listing.catalog_item_id
           AND reference.selected_option_key=listing.selected_option_key ORDER BY reference.external_key) AS products
     FROM channels_listing_publication_facts listing
     LEFT JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id AND item.account_id=listing.account_id
     LEFT JOIN channels_inventory_allocation_facts allocation ON allocation.item_id=listing.inventory_item_id
       AND allocation.account_id=listing.account_id
     LEFT JOIN channels_connection_publication_settings settings ON settings.connection_id=$2
     LEFT JOIN channels_seller_availability_facts availability ON availability.account_id=listing.account_id
     WHERE listing.account_id=$1 AND listing.listing_id=ANY($3::text[])
     ORDER BY listing.item_title,listing.listing_id`,
    [target.accountId, target.connectionId, listingIds],
  );
  return rows.map((row) => ({
    listing: presentListing(
      row,
      "ebay",
      row.category_ids,
      publishableStock(row, { connectionId: target.connectionId, buffer }),
    ),
    inventoryItemId: row.inventory_item_id,
    storageLocationId: row.storage_location_id,
    products: row.products,
    ebayGameCategories: row.ebay_game_categories,
  }));
}
