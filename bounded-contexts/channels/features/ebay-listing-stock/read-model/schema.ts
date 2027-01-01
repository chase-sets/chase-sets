import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * One run per connection: the last list of a seller's eBay slabs. One row per listing the seller confirmed says
 * what became of it, and stays when a new list replaces the run.
 */
export const ebayListingStockMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261229_channels_ebay_listing_stock",
    description: "Let a seller add the graded cards in their eBay listings to inventory, one item each.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_stock_runs (
  connection_id text PRIMARY KEY, account_id text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('reading','ready','failed')),
  reason text, list jsonb, checkpoint text, census_reservation uuid,
  asked_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz,
  due_at timestamptz, lease_id uuid, attempts integer NOT NULL DEFAULT 0,
  CHECK ((due_at IS NOT NULL) = (stage = 'reading')),
  CHECK (stage <> 'ready' OR (list IS NOT NULL AND read_at IS NOT NULL))
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_stock_runs_due_idx
  ON channels_ebay_stock_runs(due_at) WHERE due_at IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_stock (
  connection_id text NOT NULL, listing_id text NOT NULL, account_id text NOT NULL,
  listing jsonb NOT NULL, catalog_item_id text NOT NULL, grade_id text NOT NULL, storage_location_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting','added','refused')),
  reason text, item_id text, draft_id text,
  asked_at timestamptz NOT NULL DEFAULT now(), position integer NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, listing_id),
  CHECK ((status = 'refused') = (reason IS NOT NULL)),
  CHECK ((status = 'added') = (item_id IS NOT NULL AND draft_id IS NOT NULL))
)`,
    ],
  },
];
