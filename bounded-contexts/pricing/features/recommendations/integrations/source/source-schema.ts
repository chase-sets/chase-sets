import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

const repricingProductListingIndexSql = `CREATE INDEX IF NOT EXISTS pricing_market_listing_inputs_product_status_idx
  ON pricing_market_listing_inputs (catalog_catalog_item_id, product_id, status)`;

const pricingCatalogCategorySchemaSql = `
CREATE TABLE IF NOT EXISTS pricing_catalog_category_inputs (
  category_id text PRIMARY KEY,
  name text NOT NULL,
  status text NOT NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version integer NOT NULL
);
`;

const pricingCatalogProductLineTablesSql = `
CREATE TABLE IF NOT EXISTS pricing_catalog_reference_inputs (
  catalog_item_id text NOT NULL,
  field_id text NOT NULL,
  reference_id text NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version integer NOT NULL CHECK (last_stream_version >= 1),
  PRIMARY KEY (catalog_item_id, field_id)
);

CREATE TABLE IF NOT EXISTS pricing_catalog_reference_records (
  reference_id text PRIMARY KEY,
  type_key text NOT NULL,
  name text NOT NULL,
  relationships jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version integer NOT NULL CHECK (last_stream_version >= 1)
);
`;

const pricingCatalogProductLineBootIndexSql = `
CREATE INDEX IF NOT EXISTS pricing_catalog_reference_inputs_reference_idx
  ON pricing_catalog_reference_inputs (reference_id);
`;

const pricingCatalogProductLineIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS pricing_catalog_reference_inputs_reference_idx
  ON pricing_catalog_reference_inputs (reference_id)`;

export const pricingRecommendationSourceSchemaSql = `
${pricingCatalogCategorySchemaSql}
${pricingCatalogProductLineTablesSql}
${pricingCatalogProductLineBootIndexSql}
CREATE TABLE IF NOT EXISTS pricing_catalog_item_inputs (
  catalog_item_id text PRIMARY KEY,
  language_code text NOT NULL DEFAULT 'en',
  title text NOT NULL,
  subtitle text NULL,
  status text NOT NULL,
  category_ids text[] NOT NULL DEFAULT '{}',
  product_line_reference_id text NULL,
  product_line_name text NULL,
  product_line_version integer NULL,
  slug text NULL,
  updated_at timestamptz NOT NULL
);

ALTER TABLE pricing_catalog_item_inputs
  ADD COLUMN IF NOT EXISTS language_code text NOT NULL DEFAULT 'en';

ALTER TABLE pricing_catalog_item_inputs
  ADD COLUMN IF NOT EXISTS category_ids text[] NOT NULL DEFAULT '{}';

ALTER TABLE pricing_catalog_item_inputs
  ADD COLUMN IF NOT EXISTS product_line_reference_id text NULL;

ALTER TABLE pricing_catalog_item_inputs
  ADD COLUMN IF NOT EXISTS product_line_name text NULL;

ALTER TABLE pricing_catalog_item_inputs
  ADD COLUMN IF NOT EXISTS product_line_version integer NULL;
-- Public market pages address catalog items by slug. Minted locally
-- (see ../../../../support/runtime-support/slugs.ts) from title/subtitle/id
-- already carried on the events this projection already consumes -- no new
-- event subscription needed, just a subscriptionVersion bump so replay
-- backfills the column for every pre-existing row.
ALTER TABLE pricing_catalog_item_inputs
  ADD COLUMN IF NOT EXISTS slug text NULL;

CREATE TABLE IF NOT EXISTS pricing_inventory_item_inputs (
  item_id text PRIMARY KEY,
  seller_account_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  total_quantity integer NOT NULL CHECK (total_quantity >= 0),
  acquisition_cost_amount numeric(12, 2) NULL,
  acquisition_cost_currency_code text NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version integer NOT NULL CHECK (last_stream_version >= 1)
);

ALTER TABLE pricing_inventory_item_inputs
  ADD COLUMN IF NOT EXISTS acquisition_cost_amount numeric(12, 2) NULL;

ALTER TABLE pricing_inventory_item_inputs
  ADD COLUMN IF NOT EXISTS acquisition_cost_currency_code text NULL;

CREATE TABLE IF NOT EXISTS pricing_inventory_hold_inputs (
  hold_id text PRIMARY KEY,
  item_id text NOT NULL,
  seller_account_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 0),
  status text NOT NULL,
  released_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version integer NOT NULL CHECK (last_stream_version >= 1)
);

CREATE INDEX IF NOT EXISTS pricing_inventory_item_inputs_lookup_idx
  ON pricing_inventory_item_inputs (seller_account_id, catalog_catalog_item_id, product_id);

CREATE INDEX IF NOT EXISTS pricing_inventory_hold_inputs_item_idx
  ON pricing_inventory_hold_inputs (item_id, status);

CREATE TABLE IF NOT EXISTS pricing_market_listing_inputs (
  listing_id text PRIMARY KEY,
  seller_account_id text NOT NULL,
  inventory_item_id text NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  price_amount numeric(12, 2) NOT NULL,
  price_currency_code text NULL,
  quantity_cap integer NOT NULL CHECK (quantity_cap >= 0),
  status text NOT NULL,
  grading text NULL CHECK (grading IS NULL OR grading IN ('graded', 'raw', 'sealed-wrapper')),
  created_at timestamptz NULL,
  pause_reason text NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version integer NOT NULL DEFAULT 0 CHECK (last_stream_version >= 0)
);

ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS price_currency_code text NULL;

CREATE INDEX IF NOT EXISTS pricing_market_listing_inputs_lookup_idx
  ON pricing_market_listing_inputs (seller_account_id, catalog_catalog_item_id, product_id, status);

${repricingProductListingIndexSql};

ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS inventory_item_id text NULL;

ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS grading text NULL
  CHECK (grading IS NULL OR grading IN ('graded', 'raw', 'sealed-wrapper'));

ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS created_at timestamptz NULL;

ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS pause_reason text NULL;

-- Stale-input guard: the listing handlers only advance a row when the event
-- carries a newer stream version, so a redelivered old price/lifecycle event
-- can never regress a newer competitor price. Backfilled lock-safely with a
-- constant 0 default (0 = pre-versioned baseline that the next real event,
-- always version >= 1, supersedes).
ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS last_stream_version integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS pricing_buyer_offer_inputs (
  offer_id text PRIMARY KEY,
  buyer_account_id text NOT NULL,
  seller_account_id text NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  price_amount numeric(12, 2) NOT NULL,
  price_currency_code text NULL,
  quantity_requested integer NOT NULL CHECK (quantity_requested > 0),
  status text NOT NULL,
  accepted_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version integer NOT NULL DEFAULT 0 CHECK (last_stream_version >= 0)
);

ALTER TABLE pricing_buyer_offer_inputs
  ADD COLUMN IF NOT EXISTS price_currency_code text NULL;

CREATE INDEX IF NOT EXISTS pricing_buyer_offer_inputs_lookup_idx
  ON pricing_buyer_offer_inputs (catalog_catalog_item_id, product_id, status);

-- Stale-input guard: submitted/accepted upserts only advance a row when the
-- offer-stream version is newer, so a redelivered submitted can never clobber
-- an accepted price. Backfilled lock-safely with a constant 0 default.
ALTER TABLE pricing_buyer_offer_inputs
  ADD COLUMN IF NOT EXISTS last_stream_version integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS pricing_order_signal_lines (
  order_id text NOT NULL,
  line_id text NOT NULL,
  buyer_account_id text NOT NULL,
  seller_account_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  unit_price_amount numeric(12, 2) NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  status text NOT NULL,
  ready_for_fulfillment_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (order_id, line_id)
);

CREATE INDEX IF NOT EXISTS pricing_order_signal_lines_lookup_idx
  ON pricing_order_signal_lines (seller_account_id, catalog_catalog_item_id, product_id, status);

CREATE TABLE IF NOT EXISTS pricing_fulfillment_signal_lines (
  shipment_id text NOT NULL,
  line_id text NOT NULL,
  order_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  status text NOT NULL,
  delivered_at timestamptz NULL,
  returned_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (shipment_id, line_id)
);

CREATE INDEX IF NOT EXISTS pricing_fulfillment_signal_lines_lookup_idx
  ON pricing_fulfillment_signal_lines (catalog_catalog_item_id, product_id, status);
`;

export const pricingRecommendationSourceSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20270102_pricing_wrapped_listing_grading",
    description: "Keep cards sealed in their original wrappers apart from loose cards in repricing.",
    statements: [
      `ALTER TABLE pricing_market_listing_inputs
       DROP CONSTRAINT IF EXISTS pricing_market_listing_inputs_grading_check,
       ADD CONSTRAINT pricing_market_listing_inputs_grading_check
       CHECK (grading IS NULL OR grading IN ('graded', 'raw', 'sealed-wrapper'))`,
    ],
  },
  {
    migrationId: "20261016_pricing_product_line_inputs",
    description: "Project Catalog-owned Product Line references onto Pricing catalog inputs.",
    statements: [
      pricingCatalogProductLineTablesSql,
      pricingCatalogProductLineIndexSql,
      `ALTER TABLE pricing_catalog_item_inputs ADD COLUMN IF NOT EXISTS product_line_reference_id text NULL`,
      `ALTER TABLE pricing_catalog_item_inputs ADD COLUMN IF NOT EXISTS product_line_name text NULL`,
      `ALTER TABLE pricing_catalog_item_inputs ADD COLUMN IF NOT EXISTS product_line_version integer NULL`,
    ],
  },
  {
    migrationId: "20260914_pricing_catalog_category_inputs",
    description: "Replay Catalog category names and lifecycle for account policy controls.",
    statements: [pricingCatalogCategorySchemaSql],
  },
  {
    migrationId: "20260914_pricing_repricing_product_listing_index",
    description: "Support set-based repricing asks by product and listing status.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS pricing_market_listing_inputs_product_status_idx
       ON pricing_market_listing_inputs (catalog_catalog_item_id, product_id, status)`,
    ],
  },
  {
    migrationId: "20260907_pricing_recommendation_source_money_currencies",
    description:
      "Carry nullable acquisition-cost and Offer currencies so legacy amount-only facts remain ineligible for repricing arithmetic.",
    statements: [
      `ALTER TABLE pricing_inventory_item_inputs
  ADD COLUMN IF NOT EXISTS acquisition_cost_currency_code text NULL`,
      `ALTER TABLE pricing_buyer_offer_inputs
  ADD COLUMN IF NOT EXISTS price_currency_code text NULL`,
    ],
  },
  {
    migrationId: "20260907_pricing_market_listing_input_price_currency",
    description:
      "Project nullable Marketplace listing price currency without defaulting historical amount-only listing events.",
    statements: [
      `ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS price_currency_code text NULL`,
    ],
  },
  {
    migrationId: "20260720_pricing_market_listing_inputs_grading",
    description: "Add grading to projected listing inputs for repricing rule evaluation.",
    statements: [
      `ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS grading text NULL
  CHECK (grading IS NULL OR grading IN ('graded', 'raw'))`,
    ],
  },
  {
    migrationId: "20260720_pricing_market_listing_inputs_created_at",
    description: "Add listing creation time to projected listing inputs for repricing rule evaluation.",
    statements: [
      `ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS created_at timestamptz NULL`,
    ],
  },
  {
    migrationId: "20260720_pricing_market_listing_inputs_pause_reason",
    description: "Add listing pause reason to projected listing inputs for repricing rule evaluation.",
    statements: [
      `ALTER TABLE pricing_market_listing_inputs
  ADD COLUMN IF NOT EXISTS pause_reason text NULL`,
    ],
  },
  {
    migrationId: "20260720_pricing_market_listing_inputs_inventory_index",
    description: "Index projected listing inputs by seller inventory item and status.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS pricing_market_listing_inputs_inventory_idx
  ON pricing_market_listing_inputs (seller_account_id, inventory_item_id, status)
  WHERE inventory_item_id IS NOT NULL`,
    ],
  },
];
