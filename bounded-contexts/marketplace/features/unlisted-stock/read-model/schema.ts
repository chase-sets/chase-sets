import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

const createReviewsSql = `CREATE TABLE IF NOT EXISTS marketplace_unlisted_stock_reviews (
  account_id text PRIMARY KEY,
  pricing_id text NOT NULL,
  revision integer NOT NULL,
  status text NOT NULL CHECK (status IN ('pricing', 'ready', 'listing', 'completed')),
  after_item_id text NOT NULL DEFAULT '',
  priced_at timestamptz NULL,
  confirmed_revision integer NULL,
  event_context jsonb NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'listing' OR event_context IS NOT NULL)
)`;

const createItemsSql = `CREATE TABLE IF NOT EXISTS marketplace_unlisted_stock_review_items (
  account_id text NOT NULL,
  inventory_item_id text NOT NULL,
  pricing_id text NOT NULL,
  item_title text NULL,
  item_subtitle text NULL,
  product_summary text NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  price_amount numeric(12,2) NULL CHECK (price_amount > 0),
  price_currency_code text NULL,
  price_basis text NULL CHECK (price_basis IN ('rules', 'market', 'seller')),
  blocked boolean NOT NULL DEFAULT false,
  reason text NULL,
  outcome text NULL CHECK (outcome IN ('listed', 'not-listed')),
  listing_id text NULL,
  attempts integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, inventory_item_id),
  CHECK (price_amount IS NULL OR price_currency_code IS NOT NULL)
)`;

export const marketplaceUnlistedStockSchemaSql = `
${createReviewsSql};

${createItemsSql};
`;

export const marketplaceUnlistedStockSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261224_marketplace_unlisted_stock_reviews",
    description:
      "Keep each seller's review of the stock they have not listed, its prices and what became of each item.",
    statements: [createReviewsSql, createItemsSql],
  },
];
