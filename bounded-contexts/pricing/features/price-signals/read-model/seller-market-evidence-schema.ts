import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// Market prices one seller's own extension read from TCGplayer. Every row carries the
// seller it belongs to and is read only for that seller. Shared estimates, rollups,
// public market pages and demand curves never read these tables. Rows are deleted on
// disconnect and account closure and swept after the retention window. The events
// they come from name only a pseudonym (subject), resolved through Channels.
const tables = [
  `CREATE TABLE IF NOT EXISTS pricing_seller_market_captures (
  request_id text NOT NULL,
  provider_product_id integer NOT NULL CHECK (provider_product_id > 0),
  seller_account_id text NOT NULL CHECK (seller_account_id <> ''),
  connection_id text NOT NULL,
  subject text NOT NULL,
  catalog_item_id text NOT NULL,
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  captured_at timestamptz NOT NULL,
  sales_status text NOT NULL CHECK (sales_status IN ('observed','unavailable','not-requested')),
  sales_coverage text NOT NULL,
  listings_status text NOT NULL CHECK (listings_status IN ('observed','unavailable','not-requested')),
  listings_coverage text NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (request_id, provider_product_id)
)`,
  `CREATE TABLE IF NOT EXISTS pricing_seller_market_sales (
  request_id text NOT NULL,
  provider_product_id integer NOT NULL,
  sale_index integer NOT NULL CHECK (sale_index >= 0),
  seller_account_id text NOT NULL CHECK (seller_account_id <> ''),
  catalog_item_id text NOT NULL,
  provider_condition text NOT NULL,
  provider_variant text NOT NULL,
  provider_language text NOT NULL,
  listing_type text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 0),
  unit_price_amount numeric(12,2) NOT NULL CHECK (unit_price_amount >= 0),
  shipping_amount numeric(12,2) NOT NULL CHECK (shipping_amount >= 0),
  sold_at timestamptz NOT NULL,
  PRIMARY KEY (request_id, provider_product_id, sale_index),
  FOREIGN KEY (request_id, provider_product_id) REFERENCES pricing_seller_market_captures (request_id, provider_product_id)
    ON DELETE CASCADE
)`,
  `CREATE TABLE IF NOT EXISTS pricing_seller_market_asks (
  request_id text NOT NULL,
  provider_product_id integer NOT NULL,
  ask_index integer NOT NULL CHECK (ask_index >= 0),
  seller_account_id text NOT NULL CHECK (seller_account_id <> ''),
  catalog_item_id text NOT NULL,
  anonymous_capture_seller_ordinal integer NOT NULL CHECK (anonymous_capture_seller_ordinal > 0),
  provider_condition text NOT NULL,
  provider_variant text NOT NULL,
  provider_language text NOT NULL,
  delivered_amount numeric(12,2) NOT NULL CHECK (delivered_amount >= 0),
  PRIMARY KEY (request_id, provider_product_id, ask_index),
  FOREIGN KEY (request_id, provider_product_id) REFERENCES pricing_seller_market_captures (request_id, provider_product_id)
    ON DELETE CASCADE
)`,
  // Account closure is terminal: a closed account's evidence is never projected again.
  `CREATE TABLE IF NOT EXISTS pricing_seller_market_account_erasures (
  seller_account_id text PRIMARY KEY CHECK (seller_account_id <> ''),
  erased_through timestamptz NOT NULL
)`,
  // A disconnected subject's evidence recorded at or before the withdrawal stays out on replay.
  `CREATE TABLE IF NOT EXISTS pricing_seller_market_subject_withdrawals (
  subject text PRIMARY KEY CHECK (subject <> ''),
  withdrawn_through timestamptz NOT NULL
)`,
] as const;
/**
 * The only printing and language the asks were asked for; empty when they are of every one. Null is a capture
 * of a worker that did not know the two, so its asks may be of one printing only and set no price.
 */
const listingsScope = `ALTER TABLE pricing_seller_market_captures
  ADD COLUMN IF NOT EXISTS listings_printing text, ADD COLUMN IF NOT EXISTS listings_language text`;
const indexes = [
  `pricing_seller_market_captures_seller_idx
  ON pricing_seller_market_captures (seller_account_id, catalog_item_id, captured_at DESC, request_id)`,
  `pricing_seller_market_sales_seller_idx
  ON pricing_seller_market_sales (seller_account_id, catalog_item_id, sold_at)`,
  `pricing_seller_market_captures_connection_idx
  ON pricing_seller_market_captures (seller_account_id, connection_id)`,
  `pricing_seller_market_captures_subject_idx
  ON pricing_seller_market_captures (subject, recorded_at)`,
  `pricing_seller_market_subject_withdrawals_retention_idx
  ON pricing_seller_market_subject_withdrawals (withdrawn_through, subject)`,
  `pricing_seller_market_captures_retention_idx
  ON pricing_seller_market_captures (captured_at, request_id, provider_product_id)`,
] as const;

export const pricingSellerMarketEvidenceSchemaSql =
  [...tables, listingsScope, ...indexes.map((index) => `CREATE INDEX IF NOT EXISTS ${index}`)].join(";\n") + ";";

export const pricingSellerMarketEvidenceSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261215_pricing_seller_market_evidence",
    description: "Keep seller-private TCGplayer market evidence scoped to the seller whose extension read it.",
    statements: [...tables, ...indexes.map((index) => `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index}`)],
  },
  {
    migrationId: "20270102_pricing_seller_market_listings_scope",
    description: "Keep which printing and language a seller's asks were read in.",
    statements: ["SET LOCAL lock_timeout = '5s'", listingsScope],
  },
];
