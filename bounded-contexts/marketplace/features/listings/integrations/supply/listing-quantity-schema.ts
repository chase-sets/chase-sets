import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * What each Order takes from each Listing, and since when sales use up the quantity a seller typed. Neither table is
 * a page anyone reads: a rebuild keeps both, so it never counts a sale from before the start.
 */
export const marketplaceListingQuantitySchemaSql = `
CREATE TABLE IF NOT EXISTS marketplace_order_listing_quantities (
  order_id text PRIMARY KEY,
  listings jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS marketplace_listing_quantity_start (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  started_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO marketplace_listing_quantity_start DEFAULT VALUES ON CONFLICT DO NOTHING;
`;

export const marketplaceListingQuantitySchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261229_marketplace_listing_quantity_use",
    description: "Record which Listings each Order sells from, and that sales use up a typed quantity from now on.",
    statements: ["SET LOCAL lock_timeout = '5s';", marketplaceListingQuantitySchemaSql],
  },
];
