import { defineProjectorHandlers, resolveProjectionDb } from "@chase-sets/event-core/projector";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { buildProductMeasurePublicationHandlers } from "@chase-sets/event-core-postgres";
import contextManifest from "../../context.json" with { type: "json" };
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import {
  normalizeMarketplaceReviewScoringFact,
  normalizeMarketplaceReviewSubmittedScoring,
} from "@chase-sets/event-core/review-scoring-facts";
import {
  refreshAffectedRows,
  transitionStatus,
  updateRow,
  upsertRow,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { recordRealtimeProjectionPatch, type RealtimeProjectionPatch } from "@chase-sets/platform-runtime/realtime";
import {
  createDiscoveryAccountRemovePatch,
  createDiscoveryAccountUpsertPatch,
  createDiscoveryListingPatch,
  createDiscoveryOfferPatch,
} from "../realtime-support/patches";
import { discoveryRealtimeTopics } from "../realtime-support/topics";
import {
  refreshGoogleShoppingFeedRowForListing,
  type GoogleShoppingIncrementalSyncReason,
} from "../../features/google-shopping-operations/api/feed-row-projection";
import { createMarketplaceSlug, rememberSlugRedirect } from "../runtime-support/slugs";
import { refreshSearchIndexMarketSignals } from "../../features/search/read-model/market-signals";
import { listingJsonObject, listingJsonObjectParameter, type ListingJsonObject } from "./listing-json-columns";

const measurePublicationCheckpointKey = createCheckpointKey(
  contextManifest.eventSubscriptions.find(
    (subscription) =>
      subscription.sourceContextName === "catalog" && subscription.projectionName === "discovery-market-projection",
  )!,
);

const ACCOUNT_STREAM_PREFIX = "identity.account-";
const MARKETPLACE_LISTING_STREAM_PREFIX = "marketplace.listing-";
const MARKET_ACCOUNTS_TABLE = "discovery_market_accounts";
const MARKET_LISTINGS_TABLE = "discovery_market_listings";
const OFFER_DEMAND_MATCHES_TABLE = "discovery_offer_demand_matches";
const CHECKOUT_SELL_LIST_STREAM_PREFIX = "checkout.sell-list-";
const MARKET_ACCOUNT_CREATED_COLUMNS = [
  "account_id",
  "seller_slug",
  "seller_display_name",
  "seller_listing_availability_status",
  "status",
  "status_stream_version",
  "created_at",
  "updated_at",
] as const;
const MARKET_ACCOUNT_AVAILABILITY_COLUMNS = [
  "account_id",
  "seller_listing_availability_status",
  "seller_listing_availability_reason_category",
  "seller_listing_available_again_on",
  "seller_available_again_at",
  "updated_at",
] as const;
const MARKET_LISTING_CREATED_COLUMNS = [
  "listing_id",
  "listing_slug",
  "product_slug",
  "account_id",
  "inventory_item_id",
  "catalog_catalog_item_id",
  "product_id",
  "item_title",
  "item_subtitle",
  "selected_options",
  "product_summary",
  "product_measure_snapshot",
  "graded_card",
  "storage_location_name",
  "ship_from_code",
  "price_amount",
  "price_currency_code",
  "listing_stream_version",
  "shipping_allowance_percentage_bps",
  "quantity_cap",
  "max_units_per_order",
  "max_units_per_day",
  "max_units_per_customer_account",
  "supply_total_quantity",
  "active_held_quantity",
  "status",
  "created_at",
  "updated_at",
] as const;
const MARKET_LISTING_CREATED_UPDATE_COLUMNS = [
  "listing_slug",
  "product_slug",
  "account_id",
  "inventory_item_id",
  "catalog_catalog_item_id",
  "product_id",
  "item_title",
  "item_subtitle",
  "selected_options",
  "product_summary",
  "product_measure_snapshot",
  "graded_card",
  "storage_location_name",
  "ship_from_code",
  "price_amount",
  "price_currency_code",
  "listing_stream_version",
  "shipping_allowance_percentage_bps",
  "quantity_cap",
  "max_units_per_order",
  "max_units_per_day",
  "max_units_per_customer_account",
  "supply_total_quantity",
  "active_held_quantity",
  "updated_at",
] as const;
const OFFER_DEMAND_MATCH_CREATED_COLUMNS = [
  "offer_id",
  "buyer_account_id",
  "catalog_catalog_item_id",
  "product_id",
  "item_title",
  "item_subtitle",
  "selected_options",
  "product_summary",
  "price_amount",
  "price_currency_code",
  "offer_stream_version",
  "quantity_requested",
  "status",
  "accepted_seller_account_id",
  "accepted_at",
  "created_at",
  "updated_at",
] as const;
const OFFER_DEMAND_MATCH_UPDATE_COLUMNS = [
  "buyer_account_id",
  "catalog_catalog_item_id",
  "product_id",
  "item_title",
  "item_subtitle",
  "selected_options",
  "product_summary",
  "price_amount",
  "price_currency_code",
  "offer_stream_version",
  "quantity_requested",
  "status",
  "accepted_seller_account_id",
  "accepted_at",
  "updated_at",
] as const;

function resolveSellListSellerAccountId(event: { streamId: string }, data: { sellerAccountId?: unknown }) {
  if (typeof data.sellerAccountId === "string" && data.sellerAccountId.trim()) {
    return data.sellerAccountId;
  }

  return event.streamId.startsWith(CHECKOUT_SELL_LIST_STREAM_PREFIX)
    ? event.streamId.slice(CHECKOUT_SELL_LIST_STREAM_PREFIX.length)
    : null;
}

async function loadDiscoveryMarketProductMeasureSnapshot(
  db: PgQueryable,
  catalogItemId: string,
  productId: string,
): Promise<ListingJsonObject | null> {
  const result = await db.query<{ measure_snapshot: unknown }>(
    `SELECT measure_snapshot
     FROM discovery_market_product_measures
     WHERE catalog_item_id = $1
       AND product_id = $2`,
    [catalogItemId, productId],
  );

  return listingJsonObject(result.rows[0]?.measure_snapshot);
}

async function recomputeDiscoveryMarketListingSupply(db: PgQueryable, itemId: string): Promise<string[]> {
  const updated = await db.query<{ listing_id: string }>(
    `UPDATE discovery_market_listings AS listing
     SET supply_total_quantity = supply.total_quantity,
         active_held_quantity = COALESCE(holds.held_quantity, 0)
     FROM discovery_market_supply_items AS supply
     LEFT JOIN (
       SELECT item_id, SUM(quantity)::integer AS held_quantity
       FROM discovery_market_supply_holds
       WHERE status = 'active'
       GROUP BY item_id
     ) AS holds
       ON holds.item_id = supply.item_id
     WHERE supply.item_id = $1
       AND listing.inventory_item_id = supply.item_id
     RETURNING listing.listing_id`,
    [itemId],
  );

  return updated.rows.map((row) => row.listing_id);
}

async function refreshAvailabilityListingPatches(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  listingIds: readonly string[],
) {
  for (const listingId of listingIds) {
    await refreshGoogleShoppingListing(db, event, listingId, "availability");
    await emitListingPatch(db, event, listingId);
  }
}

async function loadRealtimeListing(db: PgQueryable, listingId: string) {
  const result = await db.query<{
    listing_id: string;
    listing_slug: string;
    product_slug: string;
    account_id: string;
    seller_slug: string | null;
    seller_display_name: string | null;
    seller_listing_availability_status: "available" | "unavailable";
    seller_listing_availability_reason_category: string | null;
    seller_listing_available_again_on: string | null;
    seller_available_again_at: string | null;
    seller_at_capacity: boolean;
    seller_average_rating: string | null;
    seller_review_count: number;
    catalog_catalog_item_id: string;
    catalog_item_slug: string | null;
    product_id: string;
    item_title: string | null;
    item_subtitle: string | null;
    selected_options: unknown;
    product_summary: string | null;
    product_measure_snapshot: unknown | null;
    ship_from_code: string | null;
    price_amount: string;
    price_currency_code: string | null;
    listing_stream_version: number;
    shipping_allowance_percentage_bps: number;
    max_units_per_order: number | null;
    max_units_per_day: number | null;
    max_units_per_customer_account: number | null;
    visible_quantity: number;
    status: string;
    seller_account_status: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT
       listing.*,
       item.slug AS catalog_item_slug,
       account.seller_slug,
       account.seller_display_name,
       account.seller_listing_availability_status,
       account.status AS seller_account_status,
       account.seller_listing_availability_reason_category,
       account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
       account.seller_available_again_at::text AS seller_available_again_at,
       COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
       account.average_rating_as_seller::text AS seller_average_rating,
       account.rating_count_as_seller AS seller_review_count,
       LEAST(
         listing.quantity_cap,
         GREATEST(
           COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
           0
         )
       ) AS visible_quantity
     FROM discovery_market_listings AS listing
     INNER JOIN discovery_market_accounts AS account
       ON account.account_id = listing.account_id
     LEFT JOIN discovery_item_detail_pages AS item
       ON item.catalog_item_id = listing.catalog_catalog_item_id
     WHERE listing.listing_id = $1`,
    [listingId],
  );
  const row = result.rows[0];

  return row
    ? {
        ...row,
        selected_options: Array.isArray(row.selected_options) ? row.selected_options : [],
      }
    : null;
}

async function loadRealtimeOffer(db: PgQueryable, offerId: string) {
  const result = await db.query<{
    offer_id: string;
    buyer_account_id: string;
    buyer_slug: string | null;
    buyer_display_name: string | null;
    buyer_average_rating: string | null;
    buyer_review_count: number;
    catalog_catalog_item_id: string;
    product_id: string;
    item_title: string;
    item_subtitle: string | null;
    selected_options: unknown;
    product_summary: string | null;
    price_amount: string;
    price_currency_code: string | null;
    offer_stream_version: number;
    quantity_requested: number;
    status: string;
    buyer_account_status: string | null;
    buyer_offers_away: boolean;
    accepted_seller_account_id: string | null;
    accepted_at: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT
       offer.*,
       account.seller_slug AS buyer_slug,
       account.status AS buyer_account_status,
       COALESCE(standing.offers_away, FALSE) AS buyer_offers_away,
       account.seller_display_name AS buyer_display_name,
       account.average_rating_as_buyer::text AS buyer_average_rating,
       account.review_count_as_buyer AS buyer_review_count
     FROM discovery_offer_demand_matches AS offer
     INNER JOIN discovery_market_accounts AS account
       ON account.account_id = offer.buyer_account_id
     LEFT JOIN discovery_buyer_offer_standing AS standing
       ON standing.account_id = offer.buyer_account_id
     WHERE offer.offer_id = $1`,
    [offerId],
  );
  const row = result.rows[0];

  return row
    ? {
        ...row,
        selected_options: Array.isArray(row.selected_options) ? row.selected_options : [],
      }
    : null;
}

async function loadRealtimeMarketSummary(db: PgQueryable, catalogItemId: string) {
  const result = await db.query<{
    lowest_price_amount: string | null;
    lowest_price_currency_code: string | null;
    active_listing_count: number;
    total_visible_quantity: number;
  }>(
    `WITH startable_listing AS (
       SELECT
         discovery_market_listings.price_amount,
         discovery_market_listings.price_currency_code,
         LEAST(
           discovery_market_listings.quantity_cap,
           GREATEST(
             COALESCE(discovery_market_listings.supply_total_quantity, discovery_market_listings.quantity_cap) -
               COALESCE(discovery_market_listings.active_held_quantity, 0),
             0
           )
         ) AS visible_quantity
       FROM discovery_market_listings
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = discovery_market_listings.account_id
       WHERE catalog_catalog_item_id = $1
         AND discovery_market_listings.status = 'active'
       AND account.status = 'active'
         AND discovery_market_listings.price_currency_code ~ '^[A-Z]{3}$'
         AND discovery_market_listings.listing_stream_version > 0
         AND account.seller_listing_availability_status = 'available'
         AND discovery_market_listings.product_measure_snapshot IS NOT NULL
     )
     SELECT
       CASE
         WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_amount::numeric)::text
         ELSE NULL
       END AS lowest_price_amount,
       CASE
         WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_currency_code)
         ELSE NULL
       END AS lowest_price_currency_code,
       COUNT(*)::integer AS active_listing_count,
       COALESCE(SUM(visible_quantity), 0)::integer AS total_visible_quantity
     FROM startable_listing
     WHERE visible_quantity > 0`,
    [catalogItemId],
  );
  const row = result.rows[0];

  return row && row.active_listing_count > 0
    ? row
    : {
        lowest_price_amount: null,
        lowest_price_currency_code: null,
        active_listing_count: 0,
        total_visible_quantity: 0,
      };
}

async function emitRealtimeChanges(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  patchKey: string,
  patch: RealtimeProjectionPatch,
) {
  await recordRealtimeProjectionPatch(db, {
    sourceGlobalPosition: event.globalPosition,
    projectionName: "discovery-market-projection",
    patchKey,
    topics: patch.topics,
    recordedAt: event.timing.recordedAt,
    patch,
  });
}

async function emitListingPatch(db: PgQueryable, event: Parameters<ProjectorHandlerMap[string]>[0], listingId: string) {
  const listing = await loadRealtimeListing(db, listingId);
  if (!listing) {
    return;
  }

  await refreshSearchIndexMarketSignals(db, listing.catalog_catalog_item_id);

  const topics = [
    discoveryRealtimeTopics.publicMarket(),
    discoveryRealtimeTopics.item(listing.catalog_catalog_item_id),
    discoveryRealtimeTopics.listing(listing.listing_id),
    discoveryRealtimeTopics.account(listing.account_id),
  ];
  const summary = await loadRealtimeMarketSummary(db, listing.catalog_catalog_item_id);

  await emitRealtimeChanges(db, event, `listing:${listingId}`, createDiscoveryListingPatch(topics, listing, summary));
}

async function refreshGoogleShoppingListing(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  listingId: string,
  reason: GoogleShoppingIncrementalSyncReason,
) {
  await refreshGoogleShoppingFeedRowForListing(db, listingId, {
    reason,
    requestedAt: event.timing.recordedAt,
  });
}

async function refreshGoogleShoppingSellerListings(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  accountId: string,
  reason: GoogleShoppingIncrementalSyncReason,
) {
  await refreshAffectedRows(db, {
    select: { column: "listing_id" },
    from: { table: MARKET_LISTINGS_TABLE },
    where: [{ column: "account_id", value: accountId }],
    refresh: (listingId) => refreshGoogleShoppingListing(db, event, listingId, reason),
  });
}

async function upsertSellerAtCapacity(db: PgQueryable, accountId: string, atCapacity: boolean, recordedAt: string) {
  await db.query(
    `INSERT INTO ${MARKET_ACCOUNTS_TABLE} (account_id, seller_at_capacity, seller_at_capacity_changed_at, updated_at)
     VALUES ($1, $2, $3, $3)
     ON CONFLICT (account_id) DO UPDATE
     SET seller_at_capacity = $2,
         seller_at_capacity_changed_at = $3,
         updated_at = $3
     WHERE ${MARKET_ACCOUNTS_TABLE}.seller_at_capacity_changed_at IS NULL
        OR ${MARKET_ACCOUNTS_TABLE}.seller_at_capacity_changed_at <= $3::timestamptz`,
    [accountId, atCapacity, recordedAt],
  );
}

async function emitSellerListingPatches(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  accountId: string,
) {
  await refreshAffectedRows(db, {
    select: { column: "listing_id" },
    from: { table: MARKET_LISTINGS_TABLE },
    where: [
      { column: "account_id", value: accountId },
      { column: "status", value: "active" },
    ],
    refresh: (listingId) => emitListingPatch(db, event, listingId),
  });
}

async function emitOfferPatch(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  offerId: string,
  patchKey = `offer:${offerId}`,
) {
  const offer = await loadRealtimeOffer(db, offerId);
  if (!offer) {
    return;
  }

  await emitRealtimeChanges(
    db,
    event,
    patchKey,
    createDiscoveryOfferPatch(
      [discoveryRealtimeTopics.publicMarket(), discoveryRealtimeTopics.item(offer.catalog_catalog_item_id)],
      offer,
    ),
  );
}

/** Buyer Pause/Resume/Withdraw: status only; the Offer patch removes non-submitted Offers from live views. */
async function projectOfferLifecycleStatus(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  status: "submitted" | "paused" | "withdrawn",
) {
  const data = event.data as { offerId: string };
  const projected = await db.query<{ offer_id: string }>(
    `UPDATE discovery_offer_demand_matches
     SET status = $2,
         offer_stream_version = $3,
         updated_at = $4
     WHERE offer_id = $1
       AND offer_stream_version < $3
     RETURNING offer_id`,
    [data.offerId, status, event.streamVersion, event.timing.recordedAt],
  );
  if (projected.rows.length === 0) return;
  await emitOfferPatch(db, event, data.offerId);
}

async function markDiscoveryMarketSupplyHoldTerminal(
  db: PgQueryable,
  params: Readonly<{
    holdId: string;
    status: "released" | "expired" | "consumed";
    releasedAt: string;
    recordedAt: string;
    streamVersion: number;
  }>,
): Promise<string | null> {
  const released = await db.query<{ item_id: string }>(
    `UPDATE discovery_market_supply_holds
     SET status = $2,
         released_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE hold_id = $1
       AND last_stream_version < $5
     RETURNING item_id`,
    [params.holdId, params.status, params.releasedAt, params.recordedAt, params.streamVersion],
  );

  return released.rows[0]?.item_id ?? null;
}

async function updateDiscoveryAccountBadges(
  db: PgQueryable,
  accountId: string,
  badgeKey: string,
  assigned: boolean,
  updatedAt: string,
  founderNumber?: number,
) {
  await db.query(
    `UPDATE discovery_market_accounts
     SET badges = CASE
         WHEN $2 THEN (
           SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb)
           FROM (
             SELECT DISTINCT value
             FROM jsonb_array_elements_text(discovery_market_accounts.badges || jsonb_build_array($3::text)) AS badge(value)
           ) badges
         )
         ELSE COALESCE(
           (
             SELECT jsonb_agg(value ORDER BY value)
             FROM jsonb_array_elements_text(discovery_market_accounts.badges) AS badge(value)
             WHERE value <> $3
           ),
           '[]'::jsonb
         )
       END,
       founder_number = CASE
         WHEN $3 = 'founding-account' AND $2 THEN COALESCE($5, founder_number)
         WHEN $3 = 'founding-account' AND NOT $2 THEN NULL
         ELSE founder_number
       END,
       updated_at = $4
     WHERE account_id = $1`,
    [accountId, assigned, badgeKey, updatedAt, founderNumber ?? null],
  );
}

async function projectDiscoveryAccountStatus(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  status: "active" | "suspended" | "closed",
) {
  const accountId = extractIdFromStreamId(event.streamId, ACCOUNT_STREAM_PREFIX);
  const result = await db.query<{ account_id: string }>(
    `INSERT INTO discovery_market_accounts (account_id, status, status_stream_version, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE SET
       status = EXCLUDED.status,
       status_stream_version = EXCLUDED.status_stream_version,
       updated_at = EXCLUDED.updated_at
     WHERE discovery_market_accounts.status_stream_version < EXCLUDED.status_stream_version
     RETURNING account_id`,
    [accountId, status, event.streamVersion, event.timing.recordedAt],
  );
  return result.rows.length > 0;
}

export function buildDiscoveryMarketProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const pauseListing: ProjectorHandlerMap[string] = async (event) => {
    const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
    await transitionStatus(db, {
      table: MARKET_LISTINGS_TABLE,
      idColumn: "listing_id",
      id: listingId,
      status: "paused",
      updatedAt: event.timing.recordedAt,
    });
    await refreshGoogleShoppingListing(db, event, listingId, "visibility");
    await emitListingPatch(db, event, listingId);
  };
  return {
    "identity.account.created": async (event) => {
      const { accountId, displayName } = event.data as {
        accountId: string;
        displayName: string;
      };
      const sellerSlug = createMarketplaceSlug([displayName], accountId);

      const projected = await upsertRow(db, {
        table: MARKET_ACCOUNTS_TABLE,
        insertColumns: MARKET_ACCOUNT_CREATED_COLUMNS,
        conflictColumns: ["account_id"],
        // created_at is set once here and excluded from the conflict update so a
        // replayed or redelivered "identity.account.created" event never shifts
        // the public profile's "member since" date.
        updateColumns: MARKET_ACCOUNT_CREATED_COLUMNS.filter(
          (column) => column !== "account_id" && column !== "created_at",
        ),
        values: {
          account_id: accountId,
          seller_slug: sellerSlug,
          seller_display_name: displayName,
          seller_listing_availability_status: "available",
          status: "active",
          status_stream_version: event.streamVersion,
          created_at: event.timing.recordedAt,
          updated_at: event.timing.recordedAt,
        },
        updateOnlyWhenExistingColumnLessThan: "status_stream_version",
        returning: ["account_id"],
      });
      if (projected.rows.length === 0) return;
      await emitRealtimeChanges(
        db,
        event,
        `account:${accountId}`,
        createDiscoveryAccountUpsertPatch(
          [discoveryRealtimeTopics.publicMarket(), discoveryRealtimeTopics.account(accountId)],
          {
            account_id: accountId,
            seller_slug: sellerSlug,
            seller_display_name: displayName,
            status: "active",
            updated_at: event.timing.recordedAt,
          },
          accountId,
        ),
      );
    },
    "identity.account.profile-updated": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, ACCOUNT_STREAM_PREFIX);
      const { displayName } = event.data as { displayName: string };
      const sellerSlug = createMarketplaceSlug([displayName], accountId);
      const current = await db.query<{ seller_slug: string | null }>(
        `SELECT seller_slug FROM discovery_market_accounts WHERE account_id = $1`,
        [accountId],
      );

      const projected = await db.query<{ status: string }>(
        `INSERT INTO discovery_market_accounts (
          account_id,
            seller_slug,
            seller_display_name,
            seller_listing_availability_status,
            updated_at
        ) VALUES ($1, $2, $3, 'available', $4)
        ON CONFLICT (account_id) DO UPDATE SET
          seller_slug = EXCLUDED.seller_slug,
          seller_display_name = EXCLUDED.seller_display_name,
          seller_listing_availability_status = COALESCE(discovery_market_accounts.seller_listing_availability_status, EXCLUDED.seller_listing_availability_status),
          updated_at = EXCLUDED.updated_at
        RETURNING status`,
        [accountId, sellerSlug, displayName, event.timing.recordedAt],
      );
      await rememberSlugRedirect(db, {
        entityKind: "account",
        entityId: accountId,
        previousSlug: current.rows[0]?.seller_slug,
        nextSlug: sellerSlug,
        updatedAt: event.timing.recordedAt,
      });
      if (projected.rows[0]?.status !== "active") return;
      await emitRealtimeChanges(
        db,
        event,
        `account:${accountId}`,
        createDiscoveryAccountUpsertPatch(
          [discoveryRealtimeTopics.publicMarket(), discoveryRealtimeTopics.account(accountId)],
          {
            account_id: accountId,
            seller_slug: sellerSlug,
            seller_display_name: displayName,
            status: "active",
            updated_at: event.timing.recordedAt,
          },
          accountId,
        ),
      );
    },
    "identity.account.suspended": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, ACCOUNT_STREAM_PREFIX);
      if (!(await projectDiscoveryAccountStatus(db, event, "suspended"))) return;
      await emitAccountReputationPatches(db, event, accountId);
      await emitRealtimeChanges(
        db,
        event,
        `account:${accountId}`,
        createDiscoveryAccountRemovePatch(
          [discoveryRealtimeTopics.publicMarket(), discoveryRealtimeTopics.account(accountId)],
          accountId,
        ),
      );
    },
    "identity.account.reactivated": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, ACCOUNT_STREAM_PREFIX);
      if (!(await projectDiscoveryAccountStatus(db, event, "active"))) return;
      await emitAccountReputationPatches(db, event, accountId);
      await emitRealtimeChanges(
        db,
        event,
        `account:${accountId}`,
        createDiscoveryAccountUpsertPatch(
          [discoveryRealtimeTopics.publicMarket(), discoveryRealtimeTopics.account(accountId)],
          {
            account_id: accountId,
            status: "active",
            updated_at: event.timing.recordedAt,
          },
          accountId,
        ),
      );
    },
    "identity.account.closed": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, ACCOUNT_STREAM_PREFIX);
      if (!(await projectDiscoveryAccountStatus(db, event, "closed"))) return;
      await emitAccountReputationPatches(db, event, accountId);
      await emitRealtimeChanges(
        db,
        event,
        `account:${accountId}`,
        createDiscoveryAccountRemovePatch(
          [discoveryRealtimeTopics.publicMarket(), discoveryRealtimeTopics.account(accountId)],
          accountId,
        ),
      );
    },
    // Account badges mirror (m87 badge facts): the same
    // add/remove-one-value-from-a-jsonb-array upsert marketplace already
    // uses for `marketplace_account_pages.badges`
    // (features/listings/integrations/supply/supply-projection.ts). No
    // realtime patch is emitted for a badge change -- badges change rarely
    // (an operator action, not buyer/seller commerce activity) and the
    // public profile/item-detail already reload on their own realtime
    // topics for other reasons; a fresh page load picks up a badge change.
    "identity.account.badge-assigned": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, ACCOUNT_STREAM_PREFIX);
      const { badgeKey, founderNumber } = event.data as { badgeKey: string; founderNumber?: number };
      await updateDiscoveryAccountBadges(db, accountId, badgeKey, true, event.timing.recordedAt, founderNumber);
    },
    "identity.account.badge-removed": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, ACCOUNT_STREAM_PREFIX);
      const { badgeKey } = event.data as { badgeKey: string };
      await updateDiscoveryAccountBadges(db, accountId, badgeKey, false, event.timing.recordedAt);
    },
    "marketplace.listing.created": async (event) => {
      const data = event.data as {
        listingId: string;
        accountId: string;
        inventoryItemId: string;
        catalogItemId: string;
        productId: string;
        itemTitle: string | null;
        itemSubtitle: string | null;
        selectedOptions: unknown;
        productSummary: string | null;
        productMeasureSnapshot?: unknown;
        gradedCard?: unknown;
        storageLocationName: string | null;
        shipFromCode: string | null;
        priceAmount: string;
        priceCurrencyCode?: string | null;
        shippingAllowancePercentageBps?: number;
        quantityCap: number;
        purchaseLimits?: {
          maxUnitsPerOrder: number | null;
          maxUnitsPerDay: number | null;
          maxUnitsPerCustomerAccount: number | null;
        };
      };
      const listingSlug = createMarketplaceSlug(
        [data.itemTitle, data.itemSubtitle, data.productSummary],
        data.listingId,
      );
      const productSlug = createMarketplaceSlug(
        [data.itemTitle, data.itemSubtitle, data.productSummary],
        data.productId,
      );
      const productMeasureSnapshot =
        listingJsonObject(data.productMeasureSnapshot) ??
        (await loadDiscoveryMarketProductMeasureSnapshot(db, data.catalogItemId, data.productId));
      const current = await db.query<{
        listing_slug: string | null;
        product_slug: string | null;
      }>(
        `SELECT listing_slug, product_slug
         FROM discovery_market_listings
         WHERE listing_id = $1`,
        [data.listingId],
      );

      await upsertRow(db, {
        table: MARKET_LISTINGS_TABLE,
        insertColumns: MARKET_LISTING_CREATED_COLUMNS,
        conflictColumns: ["listing_id"],
        updateColumns: MARKET_LISTING_CREATED_UPDATE_COLUMNS,
        values: {
          listing_id: data.listingId,
          listing_slug: listingSlug,
          product_slug: productSlug,
          account_id: data.accountId,
          inventory_item_id: data.inventoryItemId,
          catalog_catalog_item_id: data.catalogItemId,
          product_id: data.productId,
          item_title: data.itemTitle,
          item_subtitle: data.itemSubtitle,
          selected_options: Array.isArray(data.selectedOptions) ? data.selectedOptions : [],
          product_summary: data.productSummary,
          product_measure_snapshot: listingJsonObjectParameter(productMeasureSnapshot),
          graded_card: listingJsonObjectParameter(data.gradedCard),
          storage_location_name: data.storageLocationName,
          ship_from_code: data.shipFromCode,
          price_amount: data.priceAmount,
          price_currency_code: data.priceCurrencyCode ?? null,
          listing_stream_version: event.streamVersion,
          shipping_allowance_percentage_bps: data.shippingAllowancePercentageBps ?? 500,
          quantity_cap: data.quantityCap,
          max_units_per_order: data.purchaseLimits?.maxUnitsPerOrder ?? null,
          max_units_per_day: data.purchaseLimits?.maxUnitsPerDay ?? null,
          max_units_per_customer_account: data.purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          supply_total_quantity: null,
          active_held_quantity: null,
          status: "draft",
          created_at: event.timing.recordedAt,
          updated_at: event.timing.recordedAt,
        },
        // The two object columns are already JSON text or SQL NULL; a jsonb cast would encode them again.
        casts: { selected_options: "jsonb" },
        updateOnlyWhenExistingColumnLessThan: "listing_stream_version",
      });
      await recomputeDiscoveryMarketListingSupply(db, data.inventoryItemId);
      await rememberSlugRedirect(db, {
        entityKind: "listing",
        entityId: data.listingId,
        previousSlug: current.rows[0]?.listing_slug,
        nextSlug: listingSlug,
        updatedAt: event.timing.recordedAt,
      });
      await rememberSlugRedirect(db, {
        entityKind: "product",
        entityId: data.productId,
        previousSlug: current.rows[0]?.product_slug,
        nextSlug: productSlug,
        updatedAt: event.timing.recordedAt,
      });
      await refreshGoogleShoppingListing(db, event, data.listingId, "listing-created");
      await emitListingPatch(db, event, data.listingId);
    },
    ...buildProductMeasurePublicationHandlers(db, measurePublicationCheckpointKey, async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        catalogItemId: string;
        products?: unknown;
      };
      const products = JSON.stringify(Array.isArray(data.products) ? data.products : []);

      await projectionDb.query(
        `DELETE FROM discovery_market_product_measures
         WHERE catalog_item_id = $1
           AND product_id NOT IN (
             SELECT measure->>'productId'
             FROM jsonb_array_elements($2::jsonb) AS product(measure)
             WHERE COALESCE(measure->>'productId', '') <> ''
           )`,
        [data.catalogItemId, products],
      );
      await projectionDb.query(
        `INSERT INTO discovery_market_product_measures (
           catalog_item_id,
           product_id,
           measure_snapshot,
           updated_at
         )
         SELECT $1, measure->>'productId', measure, $3
         FROM jsonb_array_elements($2::jsonb) AS product(measure)
         WHERE COALESCE(measure->>'productId', '') <> ''
         ON CONFLICT (catalog_item_id, product_id) DO UPDATE SET
           measure_snapshot = EXCLUDED.measure_snapshot,
           updated_at = EXCLUDED.updated_at`,
        [data.catalogItemId, products, event.timing.recordedAt],
      );

      const updated = await projectionDb.query<{ listing_id: string }>(
        `WITH resolved_products AS (
           SELECT measure
           FROM jsonb_array_elements($2::jsonb) AS product(measure)
         )
         UPDATE discovery_market_listings AS listing
         SET product_measure_snapshot = (
               SELECT measure
               FROM resolved_products
               WHERE measure->>'productId' = listing.product_id
               LIMIT 1
             ),
             updated_at = $3
         WHERE listing.catalog_catalog_item_id = $1
         RETURNING listing.listing_id`,
        [data.catalogItemId, products, event.timing.recordedAt],
      );

      for (const row of updated.rows) {
        await refreshGoogleShoppingListing(projectionDb, event, row.listing_id, "catalog");
        await emitListingPatch(projectionDb, event, row.listing_id);
      }
    }),
    "inventory.storage-location.created": async (event) => {
      const data = event.data as {
        storageLocationId: string;
        accountId: string;
        name: string;
        shipFromCode: string;
        shipFromAddress: unknown;
      };

      await db.query(
        `INSERT INTO discovery_market_supply_locations (
           storage_location_id,
           account_id,
           name,
           ship_from_code,
           ship_from_address,
           is_archived,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, false, $6)
         ON CONFLICT (storage_location_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           name = EXCLUDED.name,
           ship_from_code = EXCLUDED.ship_from_code,
           ship_from_address = EXCLUDED.ship_from_address,
           is_archived = false,
           updated_at = EXCLUDED.updated_at`,
        [
          data.storageLocationId,
          data.accountId,
          data.name,
          data.shipFromCode,
          JSON.stringify(data.shipFromAddress ?? {}),
          event.timing.recordedAt,
        ],
      );
    },
    "inventory.storage-location.updated": async (event) => {
      const data = event.data as {
        storageLocationId: string;
        name: string;
        shipFromCode: string;
        shipFromAddress: unknown;
      };

      await db.query(
        `UPDATE discovery_market_supply_locations
         SET name = $2,
             ship_from_code = $3,
             ship_from_address = $4,
             updated_at = $5
         WHERE storage_location_id = $1`,
        [
          data.storageLocationId,
          data.name,
          data.shipFromCode,
          JSON.stringify(data.shipFromAddress ?? {}),
          event.timing.recordedAt,
        ],
      );
    },
    "inventory.storage-location.archived": async (event) => {
      const data = event.data as { storageLocationId: string };

      await db.query(
        `UPDATE discovery_market_supply_locations
         SET is_archived = true,
             updated_at = $2
         WHERE storage_location_id = $1`,
        [data.storageLocationId, event.timing.recordedAt],
      );
    },
    "inventory.item.created": async (event) => {
      const data = event.data as {
        itemId: string;
        accountId?: string;
        catalogItemId?: string;
        productId?: string;
        selectedOptions?: unknown;
        gradedCard?: unknown;
        storageLocationId?: string;
        totalQuantity: number;
      };

      await db.query(
        `INSERT INTO discovery_market_supply_items (
           item_id,
           account_id,
           catalog_catalog_item_id,
           product_id,
           selected_options,
           graded_card,
           storage_location_id,
           total_quantity,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (item_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
           product_id = EXCLUDED.product_id,
           selected_options = EXCLUDED.selected_options,
           graded_card = EXCLUDED.graded_card,
           storage_location_id = EXCLUDED.storage_location_id,
           total_quantity = EXCLUDED.total_quantity,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE discovery_market_supply_items.last_stream_version < EXCLUDED.last_stream_version`,
        [
          data.itemId,
          data.accountId ?? null,
          data.catalogItemId ?? null,
          data.productId ?? null,
          JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : []),
          data.gradedCard === null || typeof data.gradedCard !== "object" ? null : JSON.stringify(data.gradedCard),
          data.storageLocationId ?? null,
          data.totalQuantity,
          event.streamVersion,
          event.timing.recordedAt,
        ],
      );

      const listingIds = await recomputeDiscoveryMarketListingSupply(db, data.itemId);
      await refreshAvailabilityListingPatches(db, event, listingIds);
    },
    "inventory.item.adjusted": async (event) => {
      const data = event.data as {
        itemId: string;
        quantityDelta: number;
      };

      await db.query(
        `UPDATE discovery_market_supply_items
         SET total_quantity = total_quantity + $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4`,
        [data.itemId, data.quantityDelta, event.timing.recordedAt, event.streamVersion],
      );

      const listingIds = await recomputeDiscoveryMarketListingSupply(db, data.itemId);
      await refreshAvailabilityListingPatches(db, event, listingIds);
    },
    "inventory.hold.placed": async (event) => {
      const data = event.data as {
        holdId: string;
        itemId: string;
        quantity: number;
      };

      await db.query(
        `INSERT INTO discovery_market_supply_holds (
           hold_id,
           item_id,
           quantity,
           status,
           released_at,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, 'active', NULL, $4, $5)
         ON CONFLICT (hold_id) DO UPDATE SET
           item_id = EXCLUDED.item_id,
           quantity = EXCLUDED.quantity,
           status = EXCLUDED.status,
           released_at = EXCLUDED.released_at,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE discovery_market_supply_holds.last_stream_version < EXCLUDED.last_stream_version`,
        [data.holdId, data.itemId, data.quantity, event.streamVersion, event.timing.recordedAt],
      );

      const listingIds = await recomputeDiscoveryMarketListingSupply(db, data.itemId);
      await refreshAvailabilityListingPatches(db, event, listingIds);
    },
    "inventory.hold.converted": async (event) => {
      const data = event.data as {
        holdId: string;
      };

      await db.query(
        `UPDATE discovery_market_supply_holds
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.extended": async (event) => {
      const data = event.data as {
        holdId: string;
      };

      await db.query(
        `UPDATE discovery_market_supply_holds
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.released": async (event) => {
      const data = event.data as {
        holdId: string;
        releasedAt: string;
      };

      const itemId = await markDiscoveryMarketSupplyHoldTerminal(db, {
        holdId: data.holdId,
        status: "released",
        releasedAt: data.releasedAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      });
      if (itemId) {
        const listingIds = await recomputeDiscoveryMarketListingSupply(db, itemId);
        await refreshAvailabilityListingPatches(db, event, listingIds);
      }
    },
    "inventory.hold.expired": async (event) => {
      const data = event.data as {
        holdId: string;
        expiredAt: string;
      };

      const itemId = await markDiscoveryMarketSupplyHoldTerminal(db, {
        holdId: data.holdId,
        status: "expired",
        releasedAt: data.expiredAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      });
      if (itemId) {
        const listingIds = await recomputeDiscoveryMarketListingSupply(db, itemId);
        await refreshAvailabilityListingPatches(db, event, listingIds);
      }
    },
    ...defineProjectorHandlers<Pick<ChaseSetsEventPayloads, "inventory.hold.consumed">>({
      "inventory.hold.consumed": async (event) => {
        const { data } = event;

        const itemId = await markDiscoveryMarketSupplyHoldTerminal(db, {
          holdId: data.holdId,
          status: "consumed",
          releasedAt: data.consumedAt,
          recordedAt: event.timing.recordedAt,
          streamVersion: event.streamVersion,
        });
        if (itemId) {
          const listingIds = await recomputeDiscoveryMarketListingSupply(db, itemId);
          await refreshAvailabilityListingPatches(db, event, listingIds);
        }
      },
    }),
    "marketplace.listing.price-updated": async (event) => {
      const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
      await db.query(
        `UPDATE discovery_market_listings
         SET price_amount = $2,
             price_currency_code = $3,
             listing_stream_version = $4,
             shipping_allowance_percentage_bps = COALESCE($5, shipping_allowance_percentage_bps),
             updated_at = $6
         WHERE listing_id = $1
           AND listing_stream_version < $4`,
        [
          listingId,
          (event.data as { priceAmount: string }).priceAmount,
          (event.data as { priceCurrencyCode?: string | null }).priceCurrencyCode ?? null,
          event.streamVersion,
          (event.data as { shippingAllowancePercentageBps?: number }).shippingAllowancePercentageBps ?? null,
          event.timing.recordedAt,
        ],
      );
      await refreshGoogleShoppingListing(db, event, listingId, "price");
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.quantity-cap-updated": async (event) => {
      const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
      const purchaseLimits = (
        event.data as {
          purchaseLimits?: {
            maxUnitsPerOrder: number | null;
            maxUnitsPerDay: number | null;
            maxUnitsPerCustomerAccount: number | null;
          };
        }
      ).purchaseLimits;
      const hasPurchaseLimits = purchaseLimits !== undefined;
      await db.query(
        `UPDATE discovery_market_listings
         SET quantity_cap = $2,
             shipping_allowance_percentage_bps = COALESCE($3, shipping_allowance_percentage_bps),
             max_units_per_order = CASE WHEN $4 THEN $5 ELSE max_units_per_order END,
             max_units_per_day = CASE WHEN $4 THEN $6 ELSE max_units_per_day END,
             max_units_per_customer_account = CASE WHEN $4 THEN $7 ELSE max_units_per_customer_account END,
             updated_at = $8
         WHERE listing_id = $1`,
        [
          listingId,
          (event.data as { quantityCap: number }).quantityCap,
          (event.data as { shippingAllowancePercentageBps?: number }).shippingAllowancePercentageBps ?? null,
          hasPurchaseLimits,
          purchaseLimits?.maxUnitsPerOrder ?? null,
          purchaseLimits?.maxUnitsPerDay ?? null,
          purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          event.timing.recordedAt,
        ],
      );
      await refreshGoogleShoppingListing(db, event, listingId, "availability");
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.purchase-limits-updated": async (event) => {
      const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
      const { purchaseLimits } = event.data as {
        purchaseLimits: {
          maxUnitsPerOrder: number | null;
          maxUnitsPerDay: number | null;
          maxUnitsPerCustomerAccount: number | null;
        };
      };
      await updateRow(db, {
        table: MARKET_LISTINGS_TABLE,
        setColumns: ["max_units_per_order", "max_units_per_day", "max_units_per_customer_account", "updated_at"],
        values: {
          max_units_per_order: purchaseLimits.maxUnitsPerOrder,
          max_units_per_day: purchaseLimits.maxUnitsPerDay,
          max_units_per_customer_account: purchaseLimits.maxUnitsPerCustomerAccount,
          updated_at: event.timing.recordedAt,
        },
        where: { columns: ["listing_id"], values: { listing_id: listingId } },
      });
      await refreshGoogleShoppingListing(db, event, listingId, "eligibility");
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.certification-number-set": async (event) => {
      const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
      const { certificationNumber } = event.data;
      if (typeof certificationNumber !== "string" || !certificationNumber) {
        throw new Error("Invalid Listing certification number event.");
      }
      await db.query(
        `UPDATE discovery_market_listings
         SET graded_card = jsonb_set(graded_card, '{certificationNumber}', to_jsonb($2::text)),
             updated_at = $3
         WHERE listing_id = $1`,
        [listingId, certificationNumber, event.timing.recordedAt],
      );
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.published": async (event) => {
      const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
      await transitionStatus(db, {
        table: MARKET_LISTINGS_TABLE,
        idColumn: "listing_id",
        id: listingId,
        status: "active",
        updatedAt: event.timing.recordedAt,
      });
      await refreshGoogleShoppingListing(db, event, listingId, "visibility");
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.paused": pauseListing,
    "marketplace.listing.auto-unlisted": pauseListing,
    "marketplace.listing.operator-unlisted": pauseListing,
    "marketplace.listing.withdrawn": async (event) => {
      const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
      await transitionStatus(db, {
        table: MARKET_LISTINGS_TABLE,
        idColumn: "listing_id",
        id: listingId,
        status: "withdrawn",
        updatedAt: event.timing.recordedAt,
      });
      await refreshGoogleShoppingListing(db, event, listingId, "visibility");
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.seller-listing-availability.disabled": async (event) => {
      const data = event.data as {
        accountId: string;
        reasonCategory: string | null;
        availableAgainOn: string | null;
        availableAgainAt?: string | null;
      };

      await upsertRow(db, {
        table: MARKET_ACCOUNTS_TABLE,
        insertColumns: MARKET_ACCOUNT_AVAILABILITY_COLUMNS,
        conflictColumns: ["account_id"],
        values: {
          account_id: data.accountId,
          seller_listing_availability_status: "unavailable",
          seller_listing_availability_reason_category: data.reasonCategory,
          seller_listing_available_again_on: data.availableAgainOn,
          // Legacy `.disabled` events carry no `availableAgainAt` payload key
          // at all (m127 pre-migration), so the buyer-facing "back on
          // {date}" copy correctly falls back to the bare "unavailable" state
          // instead of a fabricated date.
          seller_available_again_at: data.availableAgainAt ?? null,
          updated_at: event.timing.recordedAt,
        },
      });
      await refreshGoogleShoppingSellerListings(db, event, data.accountId, "seller-availability");
      await emitSellerListingPatches(db, event, data.accountId);
    },
    "marketplace.seller-listing-availability.enabled": async (event) => {
      const data = event.data as { accountId: string };

      await upsertRow(db, {
        table: MARKET_ACCOUNTS_TABLE,
        insertColumns: MARKET_ACCOUNT_AVAILABILITY_COLUMNS,
        conflictColumns: ["account_id"],
        values: {
          account_id: data.accountId,
          seller_listing_availability_status: "available",
          seller_listing_availability_reason_category: null,
          seller_listing_available_again_on: null,
          seller_available_again_at: null,
          updated_at: event.timing.recordedAt,
        },
      });
      await refreshGoogleShoppingSellerListings(db, event, data.accountId, "seller-availability");
      await emitSellerListingPatches(db, event, data.accountId);
    },
    // At-capacity buyer signal (m127, producer: ordering's open-order
    // enforcement slice -- registered ahead of that slice landing, the
    // standard parallel-lane pattern this projection already uses elsewhere).
    // Guarded by `seller_at_capacity_changed_at` rather than the account's
    // shared `updated_at` (which many unrelated fields also bump) so a
    // late-arriving, out-of-order `reached`/`cleared` can never clobber a
    // newer crossing -- last-writer-by-event-time wins, replay-safe, and
    // idempotent under duplicate delivery of the same event.
    "ordering.seller-capacity.reached": async (event) => {
      const data = event.data as { accountId: string };
      await upsertSellerAtCapacity(db, data.accountId, true, event.timing.recordedAt);
      await emitSellerListingPatches(db, event, data.accountId);
    },
    "ordering.seller-capacity.cleared": async (event) => {
      const data = event.data as { accountId: string };
      await upsertSellerAtCapacity(db, data.accountId, false, event.timing.recordedAt);
      await emitSellerListingPatches(db, event, data.accountId);
    },
    "marketplace.offer.submitted": async (event) => {
      const data = event.data as {
        offerId: string;
        buyerAccountId: string;
        catalogItemId: string;
        productId: string;
        itemTitle: string;
        itemSubtitle: string | null;
        selectedOptions: unknown;
        productSummary: string | null;
        priceAmount: string;
        priceCurrencyCode?: string | null;
        quantityRequested: number;
      };

      await upsertRow(db, {
        table: OFFER_DEMAND_MATCHES_TABLE,
        insertColumns: OFFER_DEMAND_MATCH_CREATED_COLUMNS,
        conflictColumns: ["offer_id"],
        updateColumns: OFFER_DEMAND_MATCH_UPDATE_COLUMNS,
        values: {
          offer_id: data.offerId,
          buyer_account_id: data.buyerAccountId,
          catalog_catalog_item_id: data.catalogItemId,
          product_id: data.productId,
          item_title: data.itemTitle,
          item_subtitle: data.itemSubtitle,
          selected_options: Array.isArray(data.selectedOptions) ? data.selectedOptions : [],
          product_summary: data.productSummary,
          price_amount: data.priceAmount,
          price_currency_code: data.priceCurrencyCode ?? null,
          offer_stream_version: event.streamVersion,
          quantity_requested: data.quantityRequested,
          status: "submitted",
          accepted_seller_account_id: null,
          accepted_at: null,
          created_at: event.timing.recordedAt,
          updated_at: event.timing.recordedAt,
        },
        casts: { selected_options: "jsonb" },
        updateOnlyWhenExistingColumnLessThan: "offer_stream_version",
      });
      await emitOfferPatch(db, event, data.offerId);
    },
    "marketplace.offer.price-updated": async (event) => {
      const data = event.data as { offerId: string; priceAmount: string; priceCurrencyCode: string };
      const projected = await db.query<{ offer_id: string }>(
        `UPDATE discovery_offer_demand_matches
         SET price_amount = $2,
             price_currency_code = $3,
             offer_stream_version = $4,
             updated_at = $5
         WHERE offer_id = $1
           AND offer_stream_version < $4
         RETURNING offer_id`,
        [data.offerId, data.priceAmount, data.priceCurrencyCode, event.streamVersion, event.timing.recordedAt],
      );
      if (projected.rows.length === 0) return;
      await emitOfferPatch(db, event, data.offerId);
    },
    "marketplace.offer.paused": (event) => projectOfferLifecycleStatus(db, event, "paused"),
    "marketplace.offer.resumed": (event) => projectOfferLifecycleStatus(db, event, "submitted"),
    "marketplace.offer.withdrawn": (event) => projectOfferLifecycleStatus(db, event, "withdrawn"),
    "marketplace.offer.accepted": async (event) => {
      const data = event.data as {
        offerId: string;
        sellerAccountId: string;
        acceptedAt: string;
      };

      const projected = await db.query<{ offer_id: string }>(
        `UPDATE discovery_offer_demand_matches
         SET status = 'accepted',
             accepted_seller_account_id = $2,
             accepted_at = $3,
             updated_at = $3,
             offer_stream_version = $4
         WHERE offer_id = $1
           AND offer_stream_version < $4
         RETURNING offer_id`,
        [data.offerId, data.sellerAccountId, data.acceptedAt, event.streamVersion],
      );
      if (projected.rows.length === 0) return;
      await db.query(
        `DELETE FROM discovery_item_detail_sell_list_lines
         WHERE seller_account_id = $1
           AND line_type = 'selected-offer'
           AND offer_id = $2`,
        [data.sellerAccountId, data.offerId],
      );
      await emitOfferPatch(db, event, data.offerId);
    },
    "checkout.sell-list.line-added": async (event) => {
      const data = event.data as {
        sellerAccountId: string;
        lineId: string;
        lineType: string;
        offerId: string | null;
        catalogItemId: string;
        productId: string;
        quantity: number;
      };
      const conflictTarget = data.offerId
        ? "(seller_account_id, offer_id) WHERE offer_id IS NOT NULL"
        : "(seller_account_id, line_id)";

      await db.query(
        `INSERT INTO discovery_item_detail_sell_list_lines (
           seller_account_id,
           line_id,
           line_type,
           offer_id,
           catalog_catalog_item_id,
           product_id,
           quantity,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT ${conflictTarget} DO UPDATE
         SET line_id = EXCLUDED.line_id,
             line_type = EXCLUDED.line_type,
             offer_id = EXCLUDED.offer_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             quantity = EXCLUDED.quantity,
             updated_at = EXCLUDED.updated_at`,
        [
          data.sellerAccountId,
          data.lineId,
          data.lineType === "selected-offer" ? "selected-offer" : "product",
          data.offerId,
          data.catalogItemId,
          data.productId,
          data.quantity,
          event.timing.recordedAt,
        ],
      );
    },
    "checkout.sell-list.line-quantity-set": async (event) => {
      const data = event.data as { sellerAccountId?: string | null; lineId: string; quantity: number };
      const sellerAccountId = resolveSellListSellerAccountId(event, data);

      if (sellerAccountId) {
        await db.query(
          `UPDATE discovery_item_detail_sell_list_lines
           SET quantity = $3,
               updated_at = $4
           WHERE seller_account_id = $1
             AND line_id = $2`,
          [sellerAccountId, data.lineId, data.quantity, event.timing.recordedAt],
        );
        return;
      }

      await db.query(
        `UPDATE discovery_item_detail_sell_list_lines
         SET quantity = $2,
             updated_at = $3
         WHERE line_id = $1`,
        [data.lineId, data.quantity, event.timing.recordedAt],
      );
    },
    "checkout.sell-list.line-removed": async (event) => {
      const data = event.data as { sellerAccountId?: string | null; lineId: string };
      const sellerAccountId = resolveSellListSellerAccountId(event, data);

      if (sellerAccountId) {
        await db.query(
          `DELETE FROM discovery_item_detail_sell_list_lines
           WHERE seller_account_id = $1
             AND line_id = $2`,
          [sellerAccountId, data.lineId],
        );
        return;
      }

      await db.query(
        `DELETE FROM discovery_item_detail_sell_list_lines
         WHERE line_id = $1`,
        [data.lineId],
      );
    },
    "checkout.sell-list.checkout-confirmed": async (event) => {
      const data = event.data as {
        sellerAccountId: string;
        completedLineIds: string[];
        remainingLineQuantities: readonly { lineId: string; quantity: number }[];
      };

      if (Array.isArray(data.completedLineIds) && data.completedLineIds.length > 0) {
        await db.query(
          `DELETE FROM discovery_item_detail_sell_list_lines
           WHERE seller_account_id = $1
             AND line_id = ANY($2::text[])`,
          [data.sellerAccountId, data.completedLineIds],
        );
      }

      for (const entry of data.remainingLineQuantities) {
        await db.query(
          `UPDATE discovery_item_detail_sell_list_lines
           SET quantity = $3,
               updated_at = $4
           WHERE seller_account_id = $1
             AND line_id = $2`,
          [data.sellerAccountId, entry.lineId, entry.quantity, event.timing.recordedAt],
        );
      }
    },
    "marketplace.review.submitted": async (event) => {
      const data = event.data as {
        reviewId: string;
        orderId: string;
        authorAccountId: string;
        subjectAccountId: string;
        authorRole: string;
        rating: number;
        feedback: string | null;
        submittedAt: string;
      };
      const scoring = normalizeMarketplaceReviewSubmittedScoring(event.data);

      await db.query(
        `INSERT INTO discovery_market_account_reviews (
           review_id,
           order_id,
           author_account_id,
           subject_account_id,
           author_role,
           rating,
           feedback,
           status,
           submitted_at,
           updated_at,
           held,
           scoring_disposition,
           scoring_reason_code,
           scoring_policy_version,
           scoring_source_fact_versions,
           scoring_operational_signal
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $8, false, $9, $10, $11, $12::jsonb, $13)
         ON CONFLICT (review_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           author_account_id = EXCLUDED.author_account_id,
           subject_account_id = EXCLUDED.subject_account_id,
           author_role = EXCLUDED.author_role,
           rating = EXCLUDED.rating,
           feedback = EXCLUDED.feedback,
           status = EXCLUDED.status,
           scoring_disposition = EXCLUDED.scoring_disposition,
           scoring_reason_code = EXCLUDED.scoring_reason_code,
           scoring_policy_version = EXCLUDED.scoring_policy_version,
           scoring_source_fact_versions = EXCLUDED.scoring_source_fact_versions,
           scoring_operational_signal = EXCLUDED.scoring_operational_signal,
           submitted_at = COALESCE(discovery_market_account_reviews.submitted_at, EXCLUDED.submitted_at),
           updated_at = EXCLUDED.updated_at`,
        [
          data.reviewId,
          data.orderId,
          data.authorAccountId,
          data.subjectAccountId,
          data.authorRole,
          data.rating,
          data.feedback,
          data.submittedAt,
          scoring.scoringDisposition,
          scoring.reasonCode,
          scoring.policyVersion,
          JSON.stringify(scoring.sourceFactVersions),
          scoring.operationalSignal,
        ],
      );
      await refreshAccountReputation(db, data.subjectAccountId, data.submittedAt);
      await emitAccountReputationPatches(db, event, data.subjectAccountId);
    },
    "marketplace.review.updated": async (event) => {
      const data = event.data as {
        reviewId: string;
        rating: number;
        feedback: string | null;
        updatedAt: string;
      };
      const subjectResult = await updateRow(db, {
        table: "discovery_market_account_reviews",
        setColumns: ["rating", "feedback", "updated_at"],
        values: { rating: data.rating, feedback: data.feedback, updated_at: data.updatedAt },
        where: { columns: ["review_id"], values: { review_id: data.reviewId } },
        returning: ["subject_account_id"],
      });
      const subjectAccountId = subjectResult.rows[0]?.subject_account_id;
      if (typeof subjectAccountId !== "string") {
        return;
      }

      await refreshAccountReputation(db, subjectAccountId, data.updatedAt);
      await emitAccountReputationPatches(db, event, subjectAccountId);
    },
    "marketplace.review.withdrawn": async (event) => {
      const data = event.data as {
        reviewId: string;
        withdrawnAt: string;
      };
      const subjectResult = await transitionStatus(db, {
        table: "discovery_market_account_reviews",
        idColumn: "review_id",
        id: data.reviewId,
        status: "withdrawn",
        updatedAt: data.withdrawnAt,
        returning: ["subject_account_id"],
      });
      const subjectAccountId = subjectResult.rows[0]?.subject_account_id;
      if (typeof subjectAccountId !== "string") {
        return;
      }

      await refreshAccountReputation(db, subjectAccountId, data.withdrawnAt);
      await emitAccountReputationPatches(db, event, subjectAccountId);
    },
    "marketplace.review.revealed": async (event) => {
      const data = event.data as {
        reviewId: string;
        revealedAt: string;
      };
      // Raw SQL (not the updateRow helper): the idempotency guard needs
      // "revealed_at IS NULL", which updateRow's `where` equality cannot
      // express (a NULL-valued `=` comparison never matches in Postgres).
      const subjectResult = await db.query<{ subject_account_id: string }>(
        `UPDATE discovery_market_account_reviews
         SET revealed_at = $2
         WHERE review_id = $1
           AND revealed_at IS NULL
         RETURNING subject_account_id`,
        [data.reviewId, data.revealedAt],
      );
      const subjectAccountId = subjectResult.rows[0]?.subject_account_id;
      if (typeof subjectAccountId !== "string") {
        return;
      }

      await refreshAccountReputation(db, subjectAccountId, data.revealedAt);
      await emitAccountReputationPatches(db, event, subjectAccountId);
    },
    "marketplace.review.feedback-redacted": async (event) => {
      const data = event.data as { reviewId: string; redactedAt: string };

      // No reputation/patch refresh: the rating stands and reputation
      // counters never store feedback text -- only the mirrored row's own
      // display needs updating.
      await db.query(
        `UPDATE discovery_market_account_reviews
         SET feedback = NULL,
             feedback_redacted_at = $2,
             updated_at = $2
         WHERE review_id = $1`,
        [data.reviewId, data.redactedAt],
      );
    },
    "marketplace.review.reply-submitted": async (event) => {
      const data = event.data as {
        reviewId: string;
        replyId: string;
        feedback: string;
        submittedAt: string;
      };

      const updated = await db.query<{ subject_account_id: string }>(
        `UPDATE discovery_market_account_reviews
         SET reply_id = $2,
             reply_feedback = $3,
             reply_status = 'active',
             reply_submitted_at = $4,
             reply_withdrawn_at = NULL,
             updated_at = $4
         WHERE review_id = $1
         RETURNING subject_account_id`,
        [data.reviewId, data.replyId, data.feedback, data.submittedAt],
      );
      const subjectAccountId = updated.rows[0]?.subject_account_id;
      if (subjectAccountId) {
        await emitAccountReputationPatches(db, event, subjectAccountId);
      }
    },
    "marketplace.review.reply-withdrawn": async (event) => {
      const data = event.data as { reviewId: string; withdrawnAt: string };

      const updated = await db.query<{ subject_account_id: string }>(
        `UPDATE discovery_market_account_reviews
         SET reply_status = 'withdrawn',
             reply_withdrawn_at = $2,
             updated_at = $2
         WHERE review_id = $1
         RETURNING subject_account_id`,
        [data.reviewId, data.withdrawnAt],
      );
      const subjectAccountId = updated.rows[0]?.subject_account_id;
      if (subjectAccountId) {
        await emitAccountReputationPatches(db, event, subjectAccountId);
      }
    },
    "marketplace.review-scoring.disposition-projected.v1": async (event) => {
      const fact = normalizeMarketplaceReviewScoringFact(event.data);
      const affected = await db.query<{ subject_account_id: string }>(
        `UPDATE discovery_market_account_reviews
         SET scoring_disposition = CASE WHEN author_role = 'buyer' THEN $2 ELSE $4 END,
             scoring_reason_code = CASE WHEN author_role = 'buyer' THEN $3 ELSE $5 END,
             scoring_policy_version = $6,
             scoring_source_fact_versions = $7::jsonb,
             scoring_operational_signal = $8,
             last_scoring_stream_version = $9,
             updated_at = GREATEST(updated_at, $10::timestamptz)
         WHERE order_id = $1
           AND last_scoring_stream_version <= $9
         RETURNING subject_account_id`,
        [
          fact.orderId,
          fact.buyerToSeller.scoringDisposition,
          fact.buyerToSeller.reasonCode,
          fact.sellerToBuyer.scoringDisposition,
          fact.sellerToBuyer.reasonCode,
          fact.buyerToSeller.policyVersion,
          JSON.stringify(fact.buyerToSeller.sourceFactVersions),
          fact.buyerToSeller.operationalSignal ?? fact.sellerToBuyer.operationalSignal,
          event.streamVersion,
          fact.projectedAt,
        ],
      );
      for (const subjectAccountId of new Set(affected.rows.map((row) => row.subject_account_id))) {
        await refreshAccountReputation(db, subjectAccountId, fact.projectedAt);
        await emitAccountReputationPatches(db, event, subjectAccountId);
      }
    },
    ...Object.fromEntries(
      [
        "marketplace.review-hold.placed",
        "marketplace.review-hold.extended",
        "marketplace.review-hold.reduced",
        "marketplace.review-hold.released",
        "marketplace.review-hold.terminal-recorded",
      ].map((eventType) => [
        eventType,
        async (event: Parameters<ProjectorHandlerMap[string]>[0]) => {
          const data = event.data as {
            orderId: string;
            heldDirections: readonly string[];
            lifecycleAt: string;
          };
          const affected = await db.query<{ subject_account_id: string }>(
            `UPDATE discovery_market_account_reviews
             SET held = CASE
               WHEN author_role = 'buyer' THEN 'buyer-to-seller' = ANY($2::text[])
               ELSE 'seller-to-buyer' = ANY($2::text[])
             END,
                 updated_at = GREATEST(updated_at, $3::timestamptz)
             WHERE order_id = $1
             RETURNING subject_account_id`,
            [data.orderId, data.heldDirections, data.lifecycleAt],
          );
          for (const subjectAccountId of new Set(affected.rows.map((row) => row.subject_account_id))) {
            await refreshAccountReputation(db, subjectAccountId, data.lifecycleAt);
            await emitAccountReputationPatches(db, event, subjectAccountId);
          }
        },
      ]),
    ),
  };
}

// Splits reputation into as-seller (reviews authored by buyers) and as-buyer
// (reviews authored by sellers) dimensions (m108): `discovery_market_account_reviews`
// already stores `author_role` on every row; the fix is aggregating WITH it
// instead of blending both roles into one counter.
async function refreshAccountReputation(db: PgQueryable, accountId: string, updatedAt: string) {
  await db.query(
    `INSERT INTO discovery_market_accounts (
       account_id,
       average_rating_as_seller,
       review_count_as_seller,
       rating_count_as_seller,
       rating_1_count_as_seller,
       rating_2_count_as_seller,
       rating_3_count_as_seller,
       rating_4_count_as_seller,
       rating_5_count_as_seller,
       average_rating_as_buyer,
       review_count_as_buyer,
       rating_count_as_buyer,
       rating_1_count_as_buyer,
       rating_2_count_as_buyer,
       rating_3_count_as_buyer,
       rating_4_count_as_buyer,
       rating_5_count_as_buyer,
       reputation_updated_at,
       updated_at
     )
     SELECT
       $1,
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included') = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included')::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'buyer')::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included')::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 5)::integer,
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included') = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included')::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'seller')::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included')::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 5)::integer,
       $2,
       $2
     FROM discovery_market_account_reviews
     WHERE subject_account_id = $1
       AND status = 'active'
       AND revealed_at IS NOT NULL
       AND held = false
     ON CONFLICT (account_id) DO UPDATE SET
       average_rating_as_seller = EXCLUDED.average_rating_as_seller,
       review_count_as_seller = EXCLUDED.review_count_as_seller,
       rating_count_as_seller = EXCLUDED.rating_count_as_seller,
       rating_1_count_as_seller = EXCLUDED.rating_1_count_as_seller,
       rating_2_count_as_seller = EXCLUDED.rating_2_count_as_seller,
       rating_3_count_as_seller = EXCLUDED.rating_3_count_as_seller,
       rating_4_count_as_seller = EXCLUDED.rating_4_count_as_seller,
       rating_5_count_as_seller = EXCLUDED.rating_5_count_as_seller,
       average_rating_as_buyer = EXCLUDED.average_rating_as_buyer,
       review_count_as_buyer = EXCLUDED.review_count_as_buyer,
       rating_count_as_buyer = EXCLUDED.rating_count_as_buyer,
       rating_1_count_as_buyer = EXCLUDED.rating_1_count_as_buyer,
       rating_2_count_as_buyer = EXCLUDED.rating_2_count_as_buyer,
       rating_3_count_as_buyer = EXCLUDED.rating_3_count_as_buyer,
       rating_4_count_as_buyer = EXCLUDED.rating_4_count_as_buyer,
       rating_5_count_as_buyer = EXCLUDED.rating_5_count_as_buyer,
       reputation_updated_at = EXCLUDED.reputation_updated_at,
       updated_at = EXCLUDED.updated_at`,
    [accountId, updatedAt],
  );
}

async function emitAccountReputationPatches(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  accountId: string,
) {
  await emitAccountMarketPatches(db, event, accountId);
}

/** Reconcile all live rows affected by an account lifecycle change in bounded keyset pages. */
async function emitAccountMarketPatches(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  accountId: string,
) {
  let listingCursor = "";
  for (;;) {
    const listings = await db.query<{ listing_id: string }>(
      `SELECT listing_id
       FROM ${MARKET_LISTINGS_TABLE}
       WHERE account_id = $1
         AND status = 'active'
         AND listing_id > $2
       ORDER BY listing_id ASC
       LIMIT 100`,
      [accountId, listingCursor],
    );
    if (listings.rows.length === 0) break;
    for (const row of listings.rows) await emitListingPatch(db, event, row.listing_id);
    listingCursor = listings.rows[listings.rows.length - 1]!.listing_id;
    if (listings.rows.length < 100) break;
  }

  await emitBuyerOfferPatches(db, event, accountId);
}

export async function emitBuyerOfferPatches(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  accountId: string,
  patchKeyPrefix = "offer",
) {
  let offerCursor = "";
  for (;;) {
    const offers = await db.query<{ offer_id: string }>(
      `SELECT offer_id
       FROM ${OFFER_DEMAND_MATCHES_TABLE}
       WHERE buyer_account_id = $1
         AND status = 'submitted'
         AND offer_id > $2
       ORDER BY offer_id ASC
       LIMIT 100`,
      [accountId, offerCursor],
    );
    if (offers.rows.length === 0) break;
    for (const row of offers.rows) await emitOfferPatch(db, event, row.offer_id, `${patchKeyPrefix}:${row.offer_id}`);
    offerCursor = offers.rows[offers.rows.length - 1]!.offer_id;
    if (offers.rows.length < 100) break;
  }
}
