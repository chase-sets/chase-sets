import type { BcSchemaMigration, BcSchemaMigrationClient } from "@chase-sets/bounded-context-module";
import { refreshSearchIndexMarketSignals } from "../../features/search/read-model/market-signals";

// One pass per row. The nested CASE parses only text that pg_input_is_valid accepts, so a
// malformed value cannot fail the bootstrap; any other non-object snapshot becomes SQL NULL.
// A snapshot that was JSON null or malformed hid nothing in SQL before (JSON null passes
// IS NOT NULL), so its item's persisted search signals must be recomputed afterwards.
const listingJsonObjectBackfillSql = `UPDATE discovery_market_listings
   SET product_measure_snapshot = CASE
         WHEN jsonb_typeof(product_measure_snapshot) = 'object' THEN product_measure_snapshot
         WHEN jsonb_typeof(product_measure_snapshot) = 'string'
              AND pg_input_is_valid(product_measure_snapshot #>> '{}', 'jsonb')
           THEN CASE
                  WHEN jsonb_typeof((product_measure_snapshot #>> '{}')::jsonb) = 'object'
                    THEN (product_measure_snapshot #>> '{}')::jsonb
                END
       END,
       graded_card = CASE WHEN jsonb_typeof(graded_card) = 'null' THEN NULL ELSE graded_card END
   WHERE jsonb_typeof(product_measure_snapshot) <> 'object'
      OR jsonb_typeof(graded_card) = 'null'
   RETURNING catalog_catalog_item_id`;

export const discoveryMarketSchemaSql = `CREATE TABLE IF NOT EXISTS discovery_buyer_offer_standing (
  account_id text PRIMARY KEY,
  offers_away boolean NOT NULL,
  away_stream_version integer NOT NULL
);

CREATE TABLE IF NOT EXISTS discovery_market_accounts (
  account_id text PRIMARY KEY,
  seller_slug text NOT NULL DEFAULT '',
  seller_display_name text NULL,
  status text NOT NULL DEFAULT 'active',
  status_stream_version integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS seller_slug text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS status_stream_version integer NOT NULL DEFAULT 0;

ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS seller_listing_availability_status text NOT NULL DEFAULT 'available',
  ADD COLUMN IF NOT EXISTS seller_listing_availability_reason_category text NULL,
  ADD COLUMN IF NOT EXISTS seller_listing_available_again_on date NULL;

-- Buyer-facing away/capacity messaging (m127): available_again_at is the
-- authoritative resume instant (marketplace.seller-listing-availability
-- .disabled/.enabled), distinct from the legacy date-only
-- seller_listing_available_again_on above. at_capacity_changed_at guards the
-- boolean against out-of-order ordering.seller-capacity.reached/.cleared
-- replay -- an older event can never clobber a newer one.
ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS seller_available_again_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS seller_at_capacity boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS seller_at_capacity_changed_at timestamptz NULL;

-- Reputation columns are role-split (m108): as-seller counters reflect
-- reviews authored by buyers about this account, as-buyer counters reflect
-- reviews authored by sellers. seller_average_rating output columns must
-- read the as-seller columns and buyer_average_rating output columns must
-- read the as-buyer columns.
ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS average_rating_as_seller numeric(4, 2) NULL,
  ADD COLUMN IF NOT EXISTS review_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_1_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_2_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_3_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_4_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_5_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS average_rating_as_buyer numeric(4, 2) NULL,
  ADD COLUMN IF NOT EXISTS review_count_as_buyer integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_count_as_buyer integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_1_count_as_buyer integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_2_count_as_buyer integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_3_count_as_buyer integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_4_count_as_buyer integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_5_count_as_buyer integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reputation_updated_at timestamptz NULL;

-- Public profile "member since" (m108, #4268): set once from
-- identity.account.created and never overwritten afterward.
ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS created_at timestamptz NULL;

-- Account badges mirror (m87 badge facts, m108 #4271): mirrors Identity's
-- identity.account.badge-assigned/-removed events the same way marketplace's
-- marketplace_account_pages.badges already does, so the public profile and
-- item-detail seller block can render the trusted-seller badge (and any
-- future badge) without a new cross-context runtime dependency on identity.
ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS badges jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS founder_number integer NULL;

CREATE TABLE IF NOT EXISTS discovery_market_account_reviews (
  review_id text PRIMARY KEY,
  order_id text NULL,
  author_account_id text NOT NULL DEFAULT '',
  subject_account_id text NOT NULL,
  author_role text NOT NULL DEFAULT '',
  rating integer NOT NULL,
  feedback text NULL,
  status text NOT NULL,
  submitted_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  held boolean NOT NULL DEFAULT false,
  scoring_disposition text NOT NULL DEFAULT 'included',
  scoring_reason_code text NOT NULL DEFAULT 'normal-completion',
  scoring_policy_version text NOT NULL DEFAULT 'resolution-aware-v1',
  scoring_source_fact_versions jsonb NOT NULL DEFAULT '[]'::jsonb,
  scoring_operational_signal text NULL,
  last_scoring_stream_version bigint NOT NULL DEFAULT 0
);

ALTER TABLE discovery_market_account_reviews
  ADD COLUMN IF NOT EXISTS author_account_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS author_role text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS feedback text NULL,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS order_id text NULL,
  ADD COLUMN IF NOT EXISTS held boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS scoring_disposition text NOT NULL DEFAULT 'included',
  ADD COLUMN IF NOT EXISTS scoring_reason_code text NOT NULL DEFAULT 'normal-completion',
  ADD COLUMN IF NOT EXISTS scoring_policy_version text NOT NULL DEFAULT 'resolution-aware-v1',
  ADD COLUMN IF NOT EXISTS scoring_source_fact_versions jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS scoring_operational_signal text NULL,
  ADD COLUMN IF NOT EXISTS last_scoring_stream_version bigint NOT NULL DEFAULT 0;

-- Double-blind reveal (m108): a review contributes to
-- discovery_market_accounts reputation counters only once revealed_at is set.
ALTER TABLE discovery_market_account_reviews
  ADD COLUMN IF NOT EXISTS revealed_at timestamptz NULL;

-- Moderation + subject reply mirror (m108, #4269): the public profile is a
-- consumer of these too, so the discovery mirror carries the same
-- redaction marker and single threaded reply the marketplace source of
-- truth does.
ALTER TABLE discovery_market_account_reviews
  ADD COLUMN IF NOT EXISTS feedback_redacted_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS reply_id text NULL,
  ADD COLUMN IF NOT EXISTS reply_feedback text NULL,
  ADD COLUMN IF NOT EXISTS reply_status text NULL,
  ADD COLUMN IF NOT EXISTS reply_submitted_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS reply_withdrawn_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS discovery_market_account_reviews_subject_idx
  ON discovery_market_account_reviews (subject_account_id, status);

CREATE TABLE IF NOT EXISTS discovery_market_listings (
  listing_id text PRIMARY KEY,
  listing_slug text NOT NULL DEFAULT '',
  product_slug text NOT NULL DEFAULT '',
  account_id text NOT NULL,
  inventory_item_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  item_title text NULL,
  item_subtitle text NULL,
  selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_summary text NULL,
  product_measure_snapshot jsonb NULL,
  graded_card jsonb NULL,
  storage_location_name text NULL,
  ship_from_code text NULL,
  price_amount text NOT NULL,
  price_currency_code text NULL,
  listing_stream_version integer NOT NULL DEFAULT 0,
  shipping_allowance_percentage_bps integer NOT NULL DEFAULT 500,
  quantity_cap integer NOT NULL DEFAULT 0,
  max_units_per_order integer NULL,
  max_units_per_day integer NULL,
  max_units_per_customer_account integer NULL,
  supply_total_quantity integer NULL,
  active_held_quantity integer NULL,
  status text NOT NULL DEFAULT 'draft',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE discovery_market_listings
  ADD COLUMN IF NOT EXISTS listing_slug text NOT NULL DEFAULT '';

ALTER TABLE discovery_market_listings
  ADD COLUMN IF NOT EXISTS product_slug text NOT NULL DEFAULT '';

ALTER TABLE discovery_market_listings
  ADD COLUMN IF NOT EXISTS shipping_allowance_percentage_bps integer NOT NULL DEFAULT 500;

ALTER TABLE discovery_market_listings
  ADD COLUMN IF NOT EXISTS product_measure_snapshot jsonb NULL,
  ADD COLUMN IF NOT EXISTS graded_card jsonb NULL,
  ADD COLUMN IF NOT EXISTS supply_total_quantity integer NULL,
  ADD COLUMN IF NOT EXISTS active_held_quantity integer NULL;

ALTER TABLE discovery_market_listings
  ADD COLUMN IF NOT EXISTS max_units_per_order integer NULL,
  ADD COLUMN IF NOT EXISTS max_units_per_day integer NULL,
  ADD COLUMN IF NOT EXISTS max_units_per_customer_account integer NULL;

CREATE INDEX IF NOT EXISTS discovery_market_listings_catalog_item_idx
  ON discovery_market_listings (catalog_catalog_item_id);
CREATE INDEX IF NOT EXISTS discovery_market_listings_version_idx
  ON discovery_market_listings (product_id);
CREATE INDEX IF NOT EXISTS discovery_market_listings_account_idx
  ON discovery_market_listings (account_id);
CREATE INDEX IF NOT EXISTS discovery_market_listings_status_idx
  ON discovery_market_listings (status);
CREATE INDEX IF NOT EXISTS discovery_market_listings_selected_options_idx
  ON discovery_market_listings USING gin (selected_options);

CREATE TABLE IF NOT EXISTS discovery_market_supply_items (
  item_id text PRIMARY KEY,
  account_id text NULL,
  catalog_catalog_item_id text NULL,
  product_id text NULL,
  selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  graded_card jsonb NULL,
  storage_location_id text NULL,
  total_quantity integer NOT NULL CHECK (total_quantity >= 0),
  last_stream_version integer NOT NULL CHECK (last_stream_version >= 1),
  updated_at timestamptz NOT NULL
);

ALTER TABLE discovery_market_supply_items
  ADD COLUMN IF NOT EXISTS account_id text NULL,
  ADD COLUMN IF NOT EXISTS catalog_catalog_item_id text NULL,
  ADD COLUMN IF NOT EXISTS product_id text NULL,
  ADD COLUMN IF NOT EXISTS selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS graded_card jsonb NULL,
  ADD COLUMN IF NOT EXISTS storage_location_id text NULL;

CREATE TABLE IF NOT EXISTS discovery_market_supply_holds (
  hold_id text PRIMARY KEY,
  item_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 0),
  status text NOT NULL,
  released_at timestamptz NULL,
  last_stream_version integer NOT NULL CHECK (last_stream_version >= 1),
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS discovery_market_supply_holds_item_idx
  ON discovery_market_supply_holds (item_id, status);

CREATE TABLE IF NOT EXISTS discovery_market_supply_locations (
  storage_location_id text PRIMARY KEY,
  account_id text NOT NULL,
  name text NOT NULL,
  ship_from_code text NOT NULL,
  ship_from_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_archived boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS discovery_market_supply_locations_account_idx
  ON discovery_market_supply_locations (account_id, is_archived);

CREATE TABLE IF NOT EXISTS discovery_market_product_measures (
  catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  measure_snapshot jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (catalog_item_id, product_id)
);

CREATE INDEX IF NOT EXISTS discovery_market_product_measures_catalog_idx
  ON discovery_market_product_measures (catalog_item_id);

CREATE TABLE IF NOT EXISTS discovery_offer_demand_matches (
  offer_id text PRIMARY KEY,
  buyer_account_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  item_title text NOT NULL,
  item_subtitle text NULL,
  selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_summary text NULL,
  price_amount text NOT NULL,
  price_currency_code text NULL,
  offer_stream_version integer NOT NULL DEFAULT 0,
  quantity_requested integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'submitted',
  accepted_seller_account_id text NULL,
  accepted_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS discovery_offer_demand_matches_catalog_item_idx
  ON discovery_offer_demand_matches (catalog_catalog_item_id);
CREATE INDEX IF NOT EXISTS discovery_offer_demand_matches_product_idx
  ON discovery_offer_demand_matches (product_id);
CREATE INDEX IF NOT EXISTS discovery_offer_demand_matches_buyer_idx
  ON discovery_offer_demand_matches (buyer_account_id);
CREATE INDEX IF NOT EXISTS discovery_offer_demand_matches_status_idx
  ON discovery_offer_demand_matches (status);
CREATE INDEX IF NOT EXISTS discovery_offer_demand_matches_selected_options_idx
  ON discovery_offer_demand_matches USING gin (selected_options);

CREATE TABLE IF NOT EXISTS discovery_item_detail_sell_list_lines (
  seller_account_id text NOT NULL,
  line_id text NOT NULL,
  line_type text NOT NULL,
  offer_id text NULL,
  catalog_catalog_item_id text NOT NULL DEFAULT '',
  product_id text NOT NULL DEFAULT '',
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (seller_account_id, line_id)
);

CREATE INDEX IF NOT EXISTS discovery_item_detail_sell_list_lines_seller_idx
  ON discovery_item_detail_sell_list_lines (seller_account_id, updated_at DESC, line_id ASC);

CREATE UNIQUE INDEX IF NOT EXISTS discovery_item_detail_sell_list_lines_offer_unique_idx
  ON discovery_item_detail_sell_list_lines (seller_account_id, offer_id)
  WHERE offer_id IS NOT NULL;

-- One row per Marketplace photo fact the listing photo projection has decided. A reset never
-- truncates it, so a rebuild or a replay finds the decision and notifies nobody again.
CREATE TABLE IF NOT EXISTS discovery_listing_photo_notification_decisions (
  event_id text PRIMARY KEY,
  listing_id text NOT NULL,
  source_global_position bigint NOT NULL CHECK (source_global_position >= 0),
  notified boolean NOT NULL,
  recorded_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS discovery_listing_photo_notification_decisions_recorded_idx
  ON discovery_listing_photo_notification_decisions (recorded_at);`;

export const discoveryMarketSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261225_discovery_market_listings_inventory_item_idx",
    description: "Find an inventory item's latest listing without scanning every Discovery market listing.",
    statements: [
      `SET lock_timeout = '5s'`,
      // A concurrent build may leave an invalid index without a ledger receipt.
      // Earlier code ignores the index, so rolling back can leave it in place.
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_market_listings_inventory_item_idx`,
      // Only the item, which is all its lookups filter on. Leaving updated_at out does not let price
      // changes update rows in place: the account's index below holds it.
      `CREATE INDEX CONCURRENTLY discovery_market_listings_inventory_item_idx
  ON discovery_market_listings (inventory_item_id)`,
    ],
  },
  {
    migrationId: "20261217_discovery_market_listing_json_objects",
    description:
      "Store Discovery market listing shipping measures and graded cards as jsonb objects or SQL NULL, converting the JSON text and JSON null that listing creation wrote, and refresh the search market signals of affected items (#12748).",
    statements: [],
    // Runs in the migration transaction with the ledger row, so a retry repeats both the
    // conversion and the refresh. Rolling back the code needs no data rollback: earlier
    // readers accept objects and SQL NULL, and the earlier writer only touches new rows.
    dataStep: async (db: BcSchemaMigrationClient) => {
      await db.query("SET LOCAL lock_timeout = '5s'");
      const converted = await db.query<{ catalog_catalog_item_id: string }>(listingJsonObjectBackfillSql);
      const catalogItemIds = [...new Set(converted.rows.map((row) => row.catalog_catalog_item_id))].sort();
      for (const catalogItemId of catalogItemIds) await refreshSearchIndexMarketSignals(db, catalogItemId);
    },
    emptyDatabaseStatements: [],
  },
  {
    migrationId: "20261017_discovery_market_account_status_stream_version",
    description: "Add stream-fenced account lifecycle status to Discovery market mirrors.",
    statements: [
      `ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS status_stream_version integer NOT NULL DEFAULT 0`,
    ],
  },
  {
    migrationId: "20260907_discovery_market_price_currency",
    description: "Store Marketplace Listing and Offer prices as version-fenced nullable currency pairs.",
    statements: [
      `ALTER TABLE discovery_market_listings
  ADD COLUMN IF NOT EXISTS price_currency_code text NULL,
  ADD COLUMN IF NOT EXISTS listing_stream_version integer NOT NULL DEFAULT 0`,
      `ALTER TABLE discovery_offer_demand_matches
  ADD COLUMN IF NOT EXISTS price_currency_code text NULL,
  ADD COLUMN IF NOT EXISTS offer_stream_version integer NOT NULL DEFAULT 0`,
    ],
  },
  {
    migrationId: "20260715_discovery_market_review_scoring",
    description: "Persist canonical scoring disposition in Discovery reputation inputs.",
    statements: [
      `SET lock_timeout = '5s'`,
      `ALTER TABLE discovery_market_accounts
  ADD COLUMN IF NOT EXISTS rating_count_as_seller integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_count_as_buyer integer NOT NULL DEFAULT 0`,
      `ALTER TABLE discovery_market_account_reviews
  ADD COLUMN IF NOT EXISTS scoring_disposition text NOT NULL DEFAULT 'included',
  ADD COLUMN IF NOT EXISTS scoring_reason_code text NOT NULL DEFAULT 'normal-completion',
  ADD COLUMN IF NOT EXISTS scoring_policy_version text NOT NULL DEFAULT 'resolution-aware-v1',
  ADD COLUMN IF NOT EXISTS scoring_source_fact_versions jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS scoring_operational_signal text NULL,
  ADD COLUMN IF NOT EXISTS last_scoring_stream_version bigint NOT NULL DEFAULT 0`,
      `UPDATE discovery_market_accounts
   SET rating_count_as_seller = review_count_as_seller,
       rating_count_as_buyer = review_count_as_buyer`,
    ],
  },
  {
    migrationId: "20260714_discovery_market_review_holds",
    description: "Exclude held order reviews from Discovery profiles and reputation inputs.",
    statements: [
      `SET lock_timeout = '5s'`,
      `ALTER TABLE discovery_market_account_reviews
  ADD COLUMN IF NOT EXISTS order_id text NULL,
  ADD COLUMN IF NOT EXISTS held boolean NOT NULL DEFAULT false`,
    ],
  },
  {
    migrationId: "20260707_discovery_market_slug_and_supply_lookup_indexes",
    description: "Create Discovery market lookup indexes for seller, listing, product, and supply facts.",
    statements: [
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS discovery_market_accounts_seller_slug_idx
  ON discovery_market_accounts (seller_slug) WHERE seller_slug <> '';`,
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS discovery_market_listings_listing_slug_idx
  ON discovery_market_listings (listing_slug) WHERE listing_slug <> '';`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_market_listings_product_slug_idx
  ON discovery_market_listings (product_slug);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_market_supply_items_account_catalog_idx
  ON discovery_market_supply_items (account_id, catalog_catalog_item_id);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_market_supply_items_storage_location_idx
  ON discovery_market_supply_items (storage_location_id);`,
    ],
  },
  {
    migrationId: "20260710_discovery_market_accounts_role_split_drop_legacy_columns",
    description:
      "Drop the pre-role-split blended reputation columns from discovery_market_accounts now that as-seller/as-buyer columns are populated (m108).",
    statements: [
      `SET lock_timeout = '2s'`,
      `ALTER TABLE discovery_market_accounts
  DROP COLUMN IF EXISTS average_rating,
  DROP COLUMN IF EXISTS review_count,
  DROP COLUMN IF EXISTS rating_1_count,
  DROP COLUMN IF EXISTS rating_2_count,
  DROP COLUMN IF EXISTS rating_3_count,
  DROP COLUMN IF EXISTS rating_4_count,
  DROP COLUMN IF EXISTS rating_5_count`,
    ],
  },
  {
    migrationId: "20260711_discovery_market_account_reviews_reveal",
    description:
      "Add the revealed_at gate to discovery_market_account_reviews and mark every existing (pre-launch) row revealed (m108).",
    statements: [
      `SET lock_timeout = '5s'`,
      `ALTER TABLE discovery_market_account_reviews ADD COLUMN IF NOT EXISTS revealed_at timestamptz NULL`,
      `UPDATE discovery_market_account_reviews
   SET revealed_at = updated_at
   WHERE status = 'active'
     AND revealed_at IS NULL`,
    ],
  },
  {
    migrationId: "20260711_discovery_market_accounts_created_at_backfill",
    description:
      "Backfill discovery_market_accounts.created_at for rows that predate the column (m108 public profile, #4268); best-effort approximation from updated_at since the true registration timestamp was never captured pre-launch.",
    statements: [
      `SET lock_timeout = '2s'`,
      `UPDATE discovery_market_accounts
   SET created_at = updated_at
   WHERE created_at IS NULL`,
    ],
  },
  {
    migrationId: "20260711_discovery_market_account_reviews_public_list_idx",
    description:
      "Index discovery_market_account_reviews for the public profile's revealed-only, role-filterable, paginated review list (m108, #4268).",
    statements: [
      `SET lock_timeout = '5s'`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_market_account_reviews_public_list_idx
  ON discovery_market_account_reviews (subject_account_id, revealed_at, updated_at DESC)
  WHERE status = 'active' AND revealed_at IS NOT NULL;`,
    ],
  },
  {
    migrationId: "20261225_discovery_market_listings_account_visible_idx",
    description: "Page and count an account's buyer-visible Discovery market listings without reading all of them.",
    statements: [
      `SET lock_timeout = '5s'`,
      // A concurrent build may leave an invalid index without a ledger receipt.
      // Earlier code ignores the index, so rolling back can leave it in place.
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_market_listings_account_visible_idx`,
      // The listing half of buyerVisibleListingPredicateSql: a listing with nothing left to sell is
      // not in the index, so a page never reads past sold-out ones.
      `CREATE INDEX CONCURRENTLY discovery_market_listings_account_visible_idx
  ON discovery_market_listings (account_id, updated_at DESC)
  WHERE status = 'active'
    AND price_currency_code IS NOT NULL
    AND listing_stream_version > 0
    AND product_measure_snapshot IS NOT NULL
    AND LEAST(
      quantity_cap,
      GREATEST(COALESCE(supply_total_quantity, quantity_cap) - COALESCE(active_held_quantity, 0), 0)
    ) > 0`,
    ],
  },
];
