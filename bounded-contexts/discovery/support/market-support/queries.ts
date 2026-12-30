import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { cardVariantColumnSql } from "../../features/search/read-model/card-variant";
import type { DiscoverySitemapEntityCounts, DiscoverySitemapEntityKind } from "../client-support/contracts";
import { buyerVisibleListingPredicateSql, buyerVisibleListingQuantitySql } from "./listing-visibility";
import { pickDiscoveryPublicListingFields } from "./public-listing";

export type DiscoveryPublicListingRow = Readonly<{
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
  /** Account badges mirror (m87 badge facts, m108 reputation) -- e.g. "trusted-seller". */
  seller_badges: readonly string[];
  seller_founder_number: number | null;
  google_shopping_structured_data_payload: unknown | null;
  catalog_catalog_item_id: string;
  catalog_item_slug: string | null;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  /** Absent on a read that has no use for it. */
  card_variant?: string | null;
  selected_options: unknown;
  product_summary: string | null;
  graded_card: unknown | null;
  ship_from_code: string | null;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number;
  shipping_allowance_percentage_bps: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  status: string;
  visible_quantity: number;
  created_at: string;
  updated_at: string;
}>;

type DiscoveryPublicListingDbRow = DiscoveryPublicListingRow &
  Readonly<{
    product_measure_snapshot?: unknown;
    supply_total_quantity?: unknown;
    active_held_quantity?: unknown;
  }>;

// Role-split reputation (m108): as-seller counters reflect reviews authored
// by buyers about this account, as-buyer counters reflect reviews authored
// by sellers. Mirrors marketplace's ReviewSummaryRow shape so both role
// dimensions render from a single round trip.
export type DiscoveryPublicAccountRow = Readonly<{
  account_id: string;
  account_slug: string;
  account_display_name: string | null;
  status: string;
  created_at: string | null;
  /** Account badges mirror (m87 badge facts, m108 reputation) -- e.g. "trusted-seller". */
  badges: readonly string[];
  founder_number: number | null;
  average_rating_as_seller: string | null;
  review_count_as_seller: number;
  rating_count_as_seller: number;
  rating_1_count_as_seller: number;
  rating_2_count_as_seller: number;
  rating_3_count_as_seller: number;
  rating_4_count_as_seller: number;
  rating_5_count_as_seller: number;
  average_rating_as_buyer: string | null;
  review_count_as_buyer: number;
  rating_count_as_buyer: number;
  rating_1_count_as_buyer: number;
  rating_2_count_as_buyer: number;
  rating_3_count_as_buyer: number;
  rating_4_count_as_buyer: number;
  rating_5_count_as_buyer: number;
  /** Null when only a bounded count was asked for and the account has more than the bound. */
  active_listing_count: number | null;
  updated_at: string;
  reviews: Readonly<{ items: readonly DiscoveryPublicAccountReviewRow[]; total: number }>;
  /** One page of the account's visible Listings. */
  listings: DiscoveryPublicListingRow[];
  /** Where the next page of Listings starts; null on the last one. */
  next_listing_cursor: string | null;
}>;

export type DiscoveryPublicAccountReviewRow = Readonly<{
  review_id: string;
  author_account_id: string;
  author_display_name: string | null;
  author_role: string;
  rating: number;
  feedback: string | null;
  scoring_disposition: "included" | "context-only";
  submitted_at: string | null;
  updated_at: string;
  // Subject reply mirror (m108): a single threaded response, visible
  // wherever the review renders.
  reply_feedback: string | null;
  reply_status: string | null;
  reply_submitted_at: string | null;
}>;

// The account's own role in the underlying order ("which of my roles was
// reviewed") -- the opposite of the stored `author_role`, since a review's
// author reviews the counterparty. Mirrors marketplace's
// roleToAuthorRoleFilter (never blend the two directions).
export type DiscoveryPublicAccountReviewRoleFilter = "seller" | "buyer";

function reviewRoleToAuthorRole(role: DiscoveryPublicAccountReviewRoleFilter): "buyer" | "seller" {
  return role === "seller" ? "buyer" : "seller";
}

function normalizeReviewPageParams(params: Readonly<{ limit?: number; offset?: number }>) {
  return {
    limit: Math.max(1, Math.min(params.limit ?? 10, 100)),
    offset: Math.max(0, params.offset ?? 0),
  };
}

// Defensive jsonb->array normalization (mirrors marketplace's
// normalizeBadgeArray in features/listings/read-model/queries.ts) --
// account badges are a small, closed vocabulary rendered directly, so a
// malformed or unexpected jsonb shape degrades to "no badges" rather than
// throwing.
function normalizeBadgeArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function mapListing(row: DiscoveryPublicListingDbRow): DiscoveryPublicListingRow {
  return {
    ...pickDiscoveryPublicListingFields(row),
    selected_options: Array.isArray(row.selected_options) ? row.selected_options : [],
    google_shopping_structured_data_payload: objectValue(row.google_shopping_structured_data_payload),
    seller_badges: normalizeBadgeArray(row.seller_badges),
  };
}

export async function getDiscoveryPublicListingBySlug(
  db: PgQueryable,
  slug: string,
): Promise<DiscoveryPublicListingRow | null> {
  const result = await db.query<DiscoveryPublicListingDbRow>(
    `WITH candidate_listing AS (
       SELECT
         listing.*,
         item.slug AS catalog_item_slug,
         account.seller_slug,
         account.seller_display_name,
         account.status AS seller_account_status,
         account.seller_listing_availability_status,
         account.seller_listing_availability_reason_category,
         account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
         account.seller_available_again_at::text AS seller_available_again_at,
         COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
         account.average_rating_as_seller::text AS seller_average_rating,
         COALESCE(account.rating_count_as_seller, 0)::integer AS seller_review_count,
         COALESCE(account.badges, '[]'::jsonb) AS seller_badges,
         account.founder_number AS seller_founder_number,
         google_feed.payload AS google_shopping_structured_data_payload,
       ${buyerVisibleListingQuantitySql("listing")} AS visible_quantity
       FROM (
         -- One indexed lookup per kind of reference. An OR across them, two of
         -- which come from the redirect row, reads every listing. A retired slug
         -- has at most one redirect row, so each subquery is a single value.
         SELECT * FROM discovery_market_listings WHERE listing_id = $1
         UNION ALL
         SELECT * FROM discovery_market_listings WHERE listing_slug = $1 AND listing_slug <> ''
         UNION ALL
         SELECT * FROM discovery_market_listings
         WHERE listing_id = (
           SELECT entity_id FROM discovery_slug_redirects WHERE entity_kind = 'listing' AND slug = $1
         )
         UNION ALL
         SELECT * FROM discovery_market_listings
         WHERE listing_slug <> '' AND listing_slug = (
           SELECT target_slug FROM discovery_slug_redirects WHERE entity_kind = 'listing' AND slug = $1
         )
       ) AS listing
       LEFT JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       LEFT JOIN discovery_item_detail_pages AS item
         ON item.catalog_item_id = listing.catalog_catalog_item_id
       LEFT JOIN discovery_google_shopping_feed_rows AS google_feed
         ON google_feed.listing_id = listing.listing_id
        AND google_feed.eligibility_status = 'eligible'
        AND google_feed.tombstone_status = 'live'
        AND google_feed.payload IS NOT NULL
        AND google_feed.payload <> '{}'::jsonb
     )
     -- Structurally real gates this direct-URL lookup (status/measure-
     -- snapshot/quantity), deliberately NOT seller_listing_availability_status
     -- or at-capacity: a direct listing URL renders visible-but-unbuyable
     -- away/at-capacity messaging instead of a bare "not found" (m127
     -- #4883). Search/browse stays gated on availability via the unchanged
     -- buyerVisibleListingPredicateSql choke point elsewhere.
     SELECT *,
       ${cardVariantColumnSql("candidate_listing.catalog_catalog_item_id")}
     FROM candidate_listing
     WHERE status = 'active'
       AND seller_account_status = 'active'
       AND product_measure_snapshot IS NOT NULL
       AND visible_quantity > 0
     ORDER BY
       (listing_slug = $1) DESC,
       (listing_id = $1) DESC
     LIMIT 1`,
    [slug],
  );

  return result.rows[0] ? mapListing(result.rows[0]) : null;
}

export async function getDiscoveryPublicListingById(
  db: PgQueryable,
  listingId: string,
): Promise<DiscoveryPublicListingRow | null> {
  const result = await db.query<DiscoveryPublicListingDbRow>(
    `SELECT listing.*,
       item.slug AS catalog_item_slug,
       account.seller_slug,
       account.seller_display_name,
       account.seller_listing_availability_status,
       account.seller_listing_availability_reason_category,
       account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
       account.seller_available_again_at::text AS seller_available_again_at,
       COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
       account.average_rating_as_seller::text AS seller_average_rating,
       COALESCE(account.rating_count_as_seller, 0)::integer AS seller_review_count,
       COALESCE(account.badges, '[]'::jsonb) AS seller_badges,
       account.founder_number AS seller_founder_number,
       NULL AS google_shopping_structured_data_payload,
       ${buyerVisibleListingQuantitySql("listing")} AS visible_quantity
     FROM discovery_market_listings AS listing
     LEFT JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id
     LEFT JOIN discovery_item_detail_pages AS item ON item.catalog_item_id = listing.catalog_catalog_item_id
     WHERE listing.listing_id = $1
       AND ${buyerVisibleListingPredicateSql("listing", "account")}
     LIMIT 1`,
    [listingId],
  );
  return result.rows[0] ? mapListing(result.rows[0]) : null;
}

/** The Listings one page of an account shows. */
export const DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE = 24;
/** The most Listings a bounded count reads. */
export const DISCOVERY_ACCOUNT_LISTING_COUNT_BOUND = 1000;

// The last Listing of a page in the page order: update time in microseconds, currency, price, id.
const ACCOUNT_LISTING_CURSOR_PATTERN =
  /^([0-9]{1,16})~([A-Z]{3})~([0-9]{1,12}(?:\.[0-9]{1,8})?)~([A-Za-z0-9_:.-]{1,200})$/;

const accountListingOrderSql = `listing.updated_at DESC, listing.price_currency_code ASC NULLS LAST,
         listing.price_amount::numeric ASC, listing.listing_id ASC`;

export async function getDiscoveryPublicAccountBySlug(
  db: PgQueryable,
  slug: string,
  options: Readonly<{
    reviewRole?: DiscoveryPublicAccountReviewRoleFilter;
    reviewLimit?: number;
    reviewOffset?: number;
    /** A `next_listing_cursor`; anything else reads the first page. */
    listingsAfter?: string;
    /** Stop counting Listings at the bound, for reads repeated on every live change. */
    boundedListingCount?: boolean;
  }> = {},
): Promise<DiscoveryPublicAccountRow | null> {
  const accountResult = await db.query<
    Omit<DiscoveryPublicAccountRow, "listings" | "next_listing_cursor" | "active_listing_count" | "reviews">
  >(
    `SELECT
       account.account_id,
       account.seller_slug AS account_slug,
       account.seller_display_name AS account_display_name,
       account.status,
       account.created_at::text AS created_at,
       account.average_rating_as_seller::text AS average_rating_as_seller,
       COALESCE(account.review_count_as_seller, 0)::integer AS review_count_as_seller,
       COALESCE(account.rating_count_as_seller, 0)::integer AS rating_count_as_seller,
       COALESCE(account.rating_1_count_as_seller, 0)::integer AS rating_1_count_as_seller,
       COALESCE(account.rating_2_count_as_seller, 0)::integer AS rating_2_count_as_seller,
       COALESCE(account.rating_3_count_as_seller, 0)::integer AS rating_3_count_as_seller,
       COALESCE(account.rating_4_count_as_seller, 0)::integer AS rating_4_count_as_seller,
       COALESCE(account.rating_5_count_as_seller, 0)::integer AS rating_5_count_as_seller,
       account.average_rating_as_buyer::text AS average_rating_as_buyer,
       COALESCE(account.review_count_as_buyer, 0)::integer AS review_count_as_buyer,
       COALESCE(account.rating_count_as_buyer, 0)::integer AS rating_count_as_buyer,
       COALESCE(account.rating_1_count_as_buyer, 0)::integer AS rating_1_count_as_buyer,
       COALESCE(account.rating_2_count_as_buyer, 0)::integer AS rating_2_count_as_buyer,
       COALESCE(account.rating_3_count_as_buyer, 0)::integer AS rating_3_count_as_buyer,
       COALESCE(account.rating_4_count_as_buyer, 0)::integer AS rating_4_count_as_buyer,
       COALESCE(account.rating_5_count_as_buyer, 0)::integer AS rating_5_count_as_buyer,
       COALESCE(account.badges, '[]'::jsonb) AS badges,
       account.founder_number,
       account.updated_at::text AS updated_at
     FROM discovery_market_accounts AS account
     LEFT JOIN discovery_slug_redirects AS redirect
       ON redirect.entity_kind = 'account'
      AND redirect.slug = $1
     WHERE account.seller_slug = $1
        OR account.account_id = $1
        OR account.account_id = redirect.entity_id
        OR account.seller_slug = redirect.target_slug
     ORDER BY
       (account.seller_slug = $1) DESC,
       (account.account_id = $1) DESC
     LIMIT 1`,
    [slug],
  );
  const rawAccount = accountResult.rows[0];

  if (!rawAccount) {
    return null;
  }

  const account = { ...rawAccount, badges: normalizeBadgeArray(rawAccount.badges) };

  // Privacy pass: a suspended or closed account renders a
  // minimal "unavailable" profile -- no listings, no review content, no
  // pagination round trip.
  if (account.status !== "active") {
    return {
      ...account,
      active_listing_count: 0,
      reviews: { items: [], total: 0 },
      listings: [],
      next_listing_cursor: null,
    };
  }

  const { limit, offset } = normalizeReviewPageParams({ limit: options.reviewLimit, offset: options.reviewOffset });
  const reviewValues: unknown[] = [account.account_id];
  let reviewRoleClause = "";
  if (options.reviewRole) {
    reviewValues.push(reviewRoleToAuthorRole(options.reviewRole));
    reviewRoleClause = `\n         AND review.author_role = $${reviewValues.length}`;
  }

  const listingCursor = ACCOUNT_LISTING_CURSOR_PATTERN.exec(options.listingsAfter ?? "")?.slice(1) ?? [];
  const listingCursorClause = listingCursor.length
    ? `
           AND listing.updated_at <= 'epoch'::timestamptz + $2::bigint * interval '1 microsecond'
           AND (
             listing.updated_at < 'epoch'::timestamptz + $2::bigint * interval '1 microsecond'
             OR (listing.price_currency_code, listing.price_amount::numeric, listing.listing_id)
               > ($3::text, $4::numeric, $5::text)
           )`
    : "";
  const pastBound = DISCOVERY_ACCOUNT_LISTING_COUNT_BOUND + 1;
  const listingCountSql = options.boundedListingCount ? `NULLIF(COUNT(*), ${pastBound})` : "COUNT(*)";
  const listingCountLimitClause = options.boundedListingCount ? `\n         LIMIT ${pastBound}` : "";

  const [listingResult, reviewCountResult, reviewItemsResult, listingCountResult] = await Promise.all([
    db.query<DiscoveryPublicListingDbRow & Readonly<{ listing_cursor: string }>>(
      // The account decides once whether any Listing shows, and the page is chosen before the item
      // join, so an unavailable seller's Listings are not read and only a page's rows are joined.
      // The Listings name the account by parameter, so the plan uses this seller's own row estimate
      // rather than an average seller's.
      `SELECT
         listing.*,
         item.slug AS catalog_item_slug,
         account.seller_slug,
         account.seller_display_name,
         account.seller_listing_availability_status,
         account.seller_listing_availability_reason_category,
         account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
         account.seller_available_again_at::text AS seller_available_again_at,
         COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
         account.average_rating_as_seller::text AS seller_average_rating,
         COALESCE(account.rating_count_as_seller, 0)::integer AS seller_review_count,
         COALESCE(account.badges, '[]'::jsonb) AS seller_badges,
         account.founder_number AS seller_founder_number,
         NULL::jsonb AS google_shopping_structured_data_payload,
         ${cardVariantColumnSql("listing.catalog_catalog_item_id")},
         concat_ws('~', (extract(epoch FROM listing.updated_at) * 1000000)::bigint,
           listing.price_currency_code, listing.price_amount, listing.listing_id) AS listing_cursor
       FROM discovery_market_accounts AS account
       CROSS JOIN LATERAL (
         SELECT
           listing.*,
           ${buyerVisibleListingQuantitySql("listing")} AS visible_quantity
         FROM discovery_market_listings AS listing
         WHERE listing.account_id = $1
           AND ${buyerVisibleListingPredicateSql("listing", "account")}${listingCursorClause}
         ORDER BY ${accountListingOrderSql}
         LIMIT ${DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE + 1}
       ) AS listing
       LEFT JOIN discovery_item_detail_pages AS item
         ON item.catalog_item_id = listing.catalog_catalog_item_id
       WHERE account.account_id = $1
       ORDER BY ${accountListingOrderSql}`,
      [account.account_id, ...listingCursor],
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM discovery_market_account_reviews AS review
       WHERE review.subject_account_id = $1
         AND review.status = 'active'
         AND review.revealed_at IS NOT NULL
         AND review.held = false${reviewRoleClause}`,
      reviewValues,
    ),
    db.query<DiscoveryPublicAccountReviewRow>(
      `SELECT
         review.review_id,
         review.author_account_id,
         author.seller_display_name AS author_display_name,
         review.author_role,
         review.rating,
         review.feedback,
         review.scoring_disposition,
         review.submitted_at::text AS submitted_at,
         review.updated_at::text AS updated_at,
         CASE WHEN review.reply_status = 'active' THEN review.reply_feedback ELSE NULL END AS reply_feedback,
         review.reply_status,
         review.reply_submitted_at::text AS reply_submitted_at
       FROM discovery_market_account_reviews AS review
       LEFT JOIN discovery_market_accounts AS author
         ON author.account_id = review.author_account_id
       WHERE review.subject_account_id = $1
         AND review.status = 'active'
         AND review.revealed_at IS NOT NULL
         AND review.held = false${reviewRoleClause}
       ORDER BY review.updated_at DESC, review.review_id DESC
       LIMIT $${reviewValues.length + 1} OFFSET $${reviewValues.length + 2}`,
      [...reviewValues, limit, offset],
    ),
    db.query<{ count: string | null }>(
      `SELECT ${listingCountSql} AS count
       FROM discovery_market_accounts AS account
       CROSS JOIN LATERAL (
         SELECT 1
         FROM discovery_market_listings AS listing
         WHERE listing.account_id = $1
           AND ${buyerVisibleListingPredicateSql("listing", "account")}${listingCountLimitClause}
       ) AS visible
       WHERE account.account_id = $1`,
      [account.account_id],
    ),
  ]);
  const listingRows = listingResult.rows.slice(0, DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE);
  const listingCount = listingCountResult.rows[0]?.count ?? null;

  return {
    ...account,
    active_listing_count: listingCount === null ? null : Number(listingCount),
    reviews: { items: reviewItemsResult.rows, total: Number(reviewCountResult.rows[0]?.count ?? 0) },
    listings: listingRows.map(mapListing),
    next_listing_cursor:
      listingResult.rows.length > listingRows.length ? (listingRows.at(-1)?.listing_cursor ?? null) : null,
  };
}

/** Kept well under the sitemap protocol's 50,000-URL-per-file ceiling. */
export const DISCOVERY_SITEMAP_PAGE_SIZE = 5000;

export const DISCOVERY_SITEMAP_ENTITY_KINDS: readonly DiscoverySitemapEntityKind[] = [
  "items",
  "categories",
  "sellers",
  "listings",
  "sets",
];

/**
 * Counts every crawlable public URL per sitemap entity kind so the marketplace
 * sitemap index can compute how many paginated child sitemaps each kind needs,
 * instead of silently truncating past a fixed row cap.
 */
export async function countDiscoveryPublicSitemapEntities(db: PgQueryable): Promise<DiscoverySitemapEntityCounts> {
  const [items, categories, sellers, listings, sets] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM discovery_item_detail_pages
       WHERE slug <> '' AND status = 'active'`,
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM discovery_categories
       WHERE slug <> '' AND status = 'active' AND item_count > 0`,
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM discovery_market_accounts AS account
       WHERE account.seller_slug <> ''
         AND account.status = 'active'
         AND EXISTS (
           SELECT 1
             FROM discovery_market_listings AS listing
             WHERE listing.account_id = account.account_id
               AND ${buyerVisibleListingPredicateSql("listing", "account")}
         )`,
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.listing_slug <> ''
         AND ${buyerVisibleListingPredicateSql("listing", "account")}`,
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM discovery_search_catalog_reference_records
       WHERE slug <> '' AND status = 'active'`,
    ),
  ]);

  return {
    items: Number(items.rows[0]?.count ?? 0),
    categories: Number(categories.rows[0]?.count ?? 0),
    sellers: Number(sellers.rows[0]?.count ?? 0),
    listings: Number(listings.rows[0]?.count ?? 0),
    sets: Number(sets.rows[0]?.count ?? 0),
  };
}

/**
 * Returns one 1-indexed page of crawlable public URLs for a sitemap entity kind,
 * ordered by a stable slug so pages stay consistent as `updated_at` changes between
 * requests. Callers use {@link countDiscoveryPublicSitemapEntities} to know how many
 * pages exist per kind.
 */
export async function listDiscoveryPublicSitemapEntityPage(
  db: PgQueryable,
  kind: DiscoverySitemapEntityKind,
  page: number,
): Promise<Array<{ path: string; updated_at: string }>> {
  const limit = DISCOVERY_SITEMAP_PAGE_SIZE;
  const offset = Math.max(page - 1, 0) * DISCOVERY_SITEMAP_PAGE_SIZE;

  switch (kind) {
    case "items": {
      const result = await db.query<{ slug: string; updated_at: string }>(
        `SELECT slug, updated_at
         FROM discovery_item_detail_pages
         WHERE slug <> '' AND status = 'active'
         ORDER BY slug ASC
         LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return result.rows.map((row) => ({ path: `/items/${row.slug}`, updated_at: row.updated_at }));
    }
    case "categories": {
      const result = await db.query<{ slug: string; updated_at: string }>(
        `SELECT slug, updated_at
         FROM discovery_categories
         WHERE slug <> '' AND status = 'active' AND item_count > 0
         ORDER BY slug ASC
         LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return result.rows.map((row) => ({ path: `/categories/${row.slug}`, updated_at: row.updated_at }));
    }
    case "sellers": {
      const result = await db.query<{ seller_slug: string; updated_at: string }>(
        `SELECT account.seller_slug, account.updated_at
         FROM discovery_market_accounts AS account
         WHERE account.seller_slug <> ''
           AND account.status = 'active'
           AND EXISTS (
             SELECT 1
               FROM discovery_market_listings AS listing
               WHERE listing.account_id = account.account_id
                 AND ${buyerVisibleListingPredicateSql("listing", "account")}
           )
         ORDER BY account.seller_slug ASC
         LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return result.rows.map((row) => ({ path: `/accounts/${row.seller_slug}`, updated_at: row.updated_at }));
    }
    case "listings": {
      const result = await db.query<{ listing_slug: string; updated_at: string }>(
        `SELECT listing.listing_slug, listing.updated_at
         FROM discovery_market_listings AS listing
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = listing.account_id
         WHERE listing.listing_slug <> ''
           AND ${buyerVisibleListingPredicateSql("listing", "account")}
         ORDER BY listing.listing_slug ASC
         LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return result.rows.map((row) => ({ path: `/listings/${row.listing_slug}`, updated_at: row.updated_at }));
    }
    case "sets": {
      const result = await db.query<{ slug: string; updated_at: string }>(
        `SELECT slug, updated_at
         FROM discovery_search_catalog_reference_records
         WHERE slug <> '' AND status = 'active'
         ORDER BY slug ASC
         LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return result.rows.map((row) => ({ path: `/sets/${row.slug}`, updated_at: row.updated_at }));
    }
    default: {
      const exhaustive: never = kind;
      throw new Error(`Unsupported sitemap entity kind: ${String(exhaustive)}`);
    }
  }
}

function objectValue(value: unknown): Record<string, unknown> | null {
  if (!value) {
    return null;
  }
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}
