import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * The Trades Tape: one normalized row per order line that reaches a sale,
 * backfilled entirely by projection replay over Ordering and Fulfillment
 * events (no cold-start era -- see bounded-contexts/pricing/GLOSSARY.md
 * "Trades Tape").
 *
 * `pricing_market_trades` is a brand-new table, so its indexes are created
 * directly in boot schema SQL alongside `CREATE TABLE` -- the
 * migration-ledger + `CREATE INDEX CONCURRENTLY` discipline applies to
 * indexes added against columns on already-populated tables, not to indexes
 * declared with the table itself.
 */
export const pricingMarketTradesSchemaSql = `
CREATE TABLE IF NOT EXISTS pricing_shipping_evidence (
  subject_id text NOT NULL,
  event_id text NOT NULL,
  recorded_at timestamptz NOT NULL,
  fact jsonb NOT NULL,
  PRIMARY KEY (subject_id, event_id)
);

CREATE TABLE IF NOT EXISTS pricing_market_trades (
  order_id text NOT NULL,
  line_id text NOT NULL,
  inventory_item_id text NULL,
  seller_account_id text NOT NULL,
  buyer_account_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  unit_price_amount numeric(12, 2) NOT NULL,
  currency_code text NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  quantity integer NOT NULL CHECK (quantity > 0),
  sale_channel text NOT NULL CHECK (sale_channel IN ('listing', 'offer-accepted', 'buy-now')),
  -- Retained rows acquire this from Ordering replay, not from updated_at.
  order_created_at timestamptz NULL,
  shipment_id text NULL,
  -- Payment capture (order.ready-for-fulfillment-recorded). NULL means the
  -- order line has not yet printed on the tape.
  sold_at timestamptz NULL,
  -- Delivery (fulfillment.shipment.delivered). NULL until the shipment
  -- carrying this line is marked delivered.
  settled_at timestamptz NULL,
  -- Set true by an m109 authenticity-case 'passed' verdict on the trade's
  -- order (see integrations/integrity/integrity-projection.ts).
  verified boolean NOT NULL DEFAULT false,
  -- 'fraud-flagged' comes from Settlement payout review hold placement,
  -- Stripe early-fraud-warning receipts, and frozen Identity badge history.
  -- 'self-dealing' is pair-scoped proxy self-dealing: Pricing
  -- writes it only when Settlement has flagged a linkage cluster containing
  -- BOTH counterparties. Same-account orders remain hard-blocked upstream.
  excluded boolean NOT NULL DEFAULT false,
  exclusion_reason text NULL CHECK (exclusion_reason IN ('refunded', 'cancelled', 'fraud-flagged', 'self-dealing')),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (order_id, line_id),
  CHECK (
    (excluded = false AND exclusion_reason IS NULL) OR
    (excluded = true AND exclusion_reason IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS pricing_market_trades_time_series_idx
  ON pricing_market_trades (catalog_catalog_item_id, product_id, sold_at DESC);

CREATE INDEX IF NOT EXISTS pricing_market_trades_included_time_series_idx
  ON pricing_market_trades (catalog_catalog_item_id, product_id, sold_at DESC)
  WHERE excluded = false;

CREATE INDEX IF NOT EXISTS pricing_market_trades_shipment_idx
  ON pricing_market_trades (shipment_id)
  WHERE shipment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS pricing_market_trade_denominations (
  order_id text PRIMARY KEY,
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  captured_at timestamptz NOT NULL
);

-- Tape-integrity correlation seam: m109 authenticity verdicts carry only
-- caseId, not orderId/lineId, so this small side table remembers the
-- caseId -> orderId link recorded when the case opens (which does carry
-- orderId) for the verdict-recorded reaction to join back through. Owned by
-- the same pricing-market-trades-projection group as pricing_market_trades
-- itself -- it exists purely to serve that projection's own reactions, never
-- queried by another projection or route.
CREATE TABLE IF NOT EXISTS pricing_market_trade_authenticity_cases (
  case_id text PRIMARY KEY,
  order_id text NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS pricing_market_trade_authenticity_cases_order_idx
  ON pricing_market_trade_authenticity_cases (order_id);

-- Pricing's local, replayable view of Settlement-owned linkage facts. Cleared
-- rows are retained so the flagged -> cleared lifecycle is inspectable and a
-- replay converges without consulting Settlement's private risk read model.
CREATE TABLE IF NOT EXISTS pricing_market_trade_linkage_clusters (
  cluster_hash text PRIMARY KEY,
  signal_kind text NOT NULL CHECK (signal_kind IN ('shared-instrument', 'shared-address')),
  account_ids text[] NOT NULL CHECK (cardinality(account_ids) >= 2),
  flagged boolean NOT NULL,
  stream_version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS pricing_market_trade_linkage_clusters_accounts_idx
  ON pricing_market_trade_linkage_clusters USING gin (account_ids)
  WHERE flagged = true;

CREATE TABLE IF NOT EXISTS pricing_market_trade_payout_review_cutoffs (
  account_id text PRIMARY KEY,
  placed_at timestamptz NOT NULL
);

-- Retroactive tape corrections can target days older than the closer's live
-- trailing window. Integrity reactions enqueue the distinct affected day
-- tuples here; the scheduled rollup closer drains them with a bounded batch.
CREATE TABLE IF NOT EXISTS pricing_market_trade_rollup_rederive_queue (
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  day date NOT NULL,
  queued_at timestamptz NOT NULL,
  generation bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (catalog_catalog_item_id, product_id, day)
);

CREATE INDEX IF NOT EXISTS pricing_market_trade_rollup_rederive_queue_age_idx
  ON pricing_market_trade_rollup_rederive_queue (queued_at, catalog_catalog_item_id, product_id, day);
`;

export const pricingMarketTradeLinkageExpansionSchemaSql = `
ALTER TABLE pricing_market_trade_linkage_clusters
  ADD COLUMN IF NOT EXISTS stream_version bigint NOT NULL DEFAULT 0;
`;

export const pricingMarketTradesSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261213_pricing_shipping_basket_window",
    description: "Find candidate seller orders in the shipping basket evidence window.",
    statements: [
      `SET lock_timeout = '5s'`,
      // A concurrent build may leave an invalid index without a ledger receipt.
      `DROP INDEX CONCURRENTLY IF EXISTS pricing_market_trades_seller_sold_order_idx`,
      `CREATE INDEX CONCURRENTLY pricing_market_trades_seller_sold_order_idx
       ON pricing_market_trades (seller_account_id, sold_at, order_id) WHERE sold_at IS NOT NULL`,
    ],
  },
  {
    migrationId: "20261120_pricing_market_trade_integrity_replay",
    description: "Retain immutable order creation times and version linkage applications.",
    statements: [
      `ALTER TABLE pricing_market_trades ADD COLUMN IF NOT EXISTS order_created_at timestamptz NULL`,
      `ALTER TABLE pricing_market_trade_linkage_clusters ADD COLUMN IF NOT EXISTS stream_version bigint NOT NULL DEFAULT 0`,
    ],
  },
  {
    migrationId: "20260927_pricing_market_trade_denominations",
    description: "Persist Payments capture denomination for replayed Trades Tape lines.",
    statements: [
      `CREATE TABLE IF NOT EXISTS pricing_market_trade_denominations (
  order_id text PRIMARY KEY,
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  captured_at timestamptz NOT NULL
)`,
      `ALTER TABLE pricing_market_trades
  ADD COLUMN IF NOT EXISTS currency_code text NULL CHECK (currency_code ~ '^[A-Z]{3}$')`,
    ],
  },
  {
    migrationId: "20260908_pricing_market_trades_inventory_item",
    description: "Retain Ordering's Inventory Item identity on replayed Trades Tape lines for Economics evidence.",
    statements: [
      `ALTER TABLE pricing_market_trades
  ADD COLUMN IF NOT EXISTS inventory_item_id text NULL`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS pricing_market_trades_inventory_item_idx
  ON pricing_market_trades (seller_account_id, inventory_item_id, sold_at)
  WHERE inventory_item_id IS NOT NULL`,
    ],
  },
  {
    migrationId: "20260720_pricing_rollup_rederive_queue_generation",
    description: "Version every rollup re-derive enqueue so concurrent acknowledgments cannot lose work.",
    statements: [
      `ALTER TABLE pricing_market_trade_rollup_rederive_queue
  ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 1`,
    ],
  },
];
