import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/*
 * Immutable per-seller turnaround facts. Every row is keyed by the event that produced it and is
 * written once, so a replay writes identical rows and a correction is a new row. Money stays in
 * integer cents.
 */
const turnaroundItemsTableSql = `CREATE TABLE IF NOT EXISTS inventory_turnaround_items (
  item_id text PRIMARY KEY,
  account_id text NOT NULL
)`;

/** Gross is for the units Inventory applied; refused oversold units are only counted. */
const turnaroundSalesTableSql = `CREATE TABLE IF NOT EXISTS inventory_turnaround_sales (
  event_id text PRIMARY KEY,
  account_id text NOT NULL,
  item_id text NOT NULL,
  currency_code text NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  gross_cents numeric(38, 0) NULL,
  applied_quantity integer NOT NULL CHECK (applied_quantity >= 0),
  refused_quantity integer NOT NULL CHECK (refused_quantity >= 0),
  fee_cents numeric(38, 0) NULL,
  sold_at timestamptz NULL,
  recorded_at timestamptz NOT NULL
)`;

const turnaroundReceiptEntriesTableSql = `CREATE TABLE IF NOT EXISTS inventory_turnaround_receipt_entries (
  entry_id text PRIMARY KEY,
  receipt_id text NOT NULL,
  corrects_entry_id text NULL,
  item_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  cost_status text NOT NULL CHECK (cost_status IN ('actual', 'estimated', 'unknown')),
  currency_code text NULL,
  total_cents numeric(38, 0) NULL,
  occurred_at timestamptz NULL,
  occurrence_source text NULL CHECK (occurrence_source IN ('seller-supplied', 'import-supplied')),
  recorded_at timestamptz NOT NULL
)`;

/** Marketplace listings of a seller's items and when each became, or stopped being, orderable. */
const turnaroundListingsTableSql = `CREATE TABLE IF NOT EXISTS inventory_turnaround_listings (
  listing_id text PRIMARY KEY,
  item_id text NOT NULL,
  account_id text NOT NULL
)`;

const turnaroundListingStatesTableSql = `CREATE TABLE IF NOT EXISTS inventory_turnaround_listing_states (
  event_id text PRIMARY KEY,
  listing_id text NOT NULL,
  stream_version bigint NOT NULL CHECK (stream_version > 0),
  state text NOT NULL CHECK (state IN ('active', 'inactive')),
  at timestamptz NOT NULL
)`;

const salesAccountIndex = `inventory_turnaround_sales_account_idx
  ON inventory_turnaround_sales (account_id)`;
const receiptEntriesItemIndex = `inventory_turnaround_receipt_entries_item_idx
  ON inventory_turnaround_receipt_entries (item_id)`;
const listingsAccountIndex = `inventory_turnaround_listings_account_idx
  ON inventory_turnaround_listings (account_id, item_id)`;
const listingStatesListingIndex = `inventory_turnaround_listing_states_listing_idx
  ON inventory_turnaround_listing_states (listing_id, stream_version)`;

/** Fresh boot runs as one script, so its indexes are plain; the migration builds them concurrently. */
export const inventoryTurnaroundSchemaSql = [
  turnaroundItemsTableSql,
  turnaroundSalesTableSql,
  `CREATE INDEX IF NOT EXISTS ${salesAccountIndex}`,
  turnaroundReceiptEntriesTableSql,
  `CREATE INDEX IF NOT EXISTS ${receiptEntriesItemIndex}`,
  turnaroundListingsTableSql,
  `CREATE INDEX IF NOT EXISTS ${listingsAccountIndex}`,
  turnaroundListingStatesTableSql,
  `CREATE INDEX IF NOT EXISTS ${listingStatesListingIndex}`,
]
  .map((statement) => `${statement};`)
  .join("\n\n");

const salesAccountIndexConcurrentlySql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${salesAccountIndex}`;
const receiptEntriesItemIndexConcurrentlySql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${receiptEntriesItemIndex}`;
const listingsAccountIndexConcurrentlySql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${listingsAccountIndex}`;
const listingStatesListingIndexConcurrentlySql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${listingStatesListingIndex}`;

/** Each statement runs on its own (no data step), so the concurrent index builds never take a write lock. */
export const inventoryTurnaroundSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261217_inventory_turnaround_facts",
    description:
      "Record each seller's channel sales, receipt cost entries and listing publication as immutable turnaround facts.",
    statements: [
      turnaroundItemsTableSql,
      turnaroundSalesTableSql,
      salesAccountIndexConcurrentlySql,
      turnaroundReceiptEntriesTableSql,
      receiptEntriesItemIndexConcurrentlySql,
      turnaroundListingsTableSql,
      listingsAccountIndexConcurrentlySql,
      turnaroundListingStatesTableSql,
      listingStatesListingIndexConcurrentlySql,
    ],
  },
];
