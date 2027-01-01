import type { BcRetentionExemption, BcRetentionSweep, BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const ebayOrderSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261222_channels_ebay_orders",
    description: "Read each eBay seller's orders and keep the lines that sold stock managed in Chase Sets.",
    statements: [
      // One row per managed eBay listing. An ended listing keeps its row: the sale that ended it may
      // still have to be read.
      `CREATE TABLE IF NOT EXISTS channels_ebay_sale_links (
  connection_id text NOT NULL, external_listing_id text NOT NULL, variation text NOT NULL,
  account_id text NOT NULL, listing_id text NOT NULL, inventory_item_id text NOT NULL,
  counted_from timestamptz NOT NULL, sales_from timestamptz NOT NULL, ended_at timestamptz,
  PRIMARY KEY (connection_id, external_listing_id, variation),
  CHECK (counted_from<=sales_from)
 )`,
      `CREATE TABLE IF NOT EXISTS channels_ebay_order_reads (
  connection_id text PRIMARY KEY, account_id text NOT NULL,
  due_at timestamptz NOT NULL DEFAULT now(), lease_id uuid, lease_until timestamptz,
  read_through timestamptz, recheck_through timestamptz, recheck_started_at timestamptz,
  failures integer NOT NULL DEFAULT 0 CHECK (failures>=0),
  problem text CHECK (problem IN ('access-denied','unavailable','unreadable','too-many-orders')),
  CHECK ((lease_id IS NULL)=(lease_until IS NULL)), CHECK ((failures=0)=(problem IS NULL))
 )`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_order_reads_due_idx ON channels_ebay_order_reads(due_at)`,
      // Never holds anything about the buyer.
      `CREATE TABLE IF NOT EXISTS channels_ebay_order_lines (
  connection_id text NOT NULL, order_id text NOT NULL, line_item_id text NOT NULL, account_id text NOT NULL,
  external_listing_id text NOT NULL, variation text, quantity integer CHECK (quantity>0),
  unit_price_amount text, sold_at timestamptz NOT NULL, cancelled boolean NOT NULL DEFAULT false,
  state text NOT NULL CHECK (state IN ('pending','recording','recorded','unmapped','refused','in-check')),
  detail text, checked_at timestamptz,
  PRIMARY KEY (connection_id, order_id, line_item_id)
 )`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_order_lines_open_idx ON channels_ebay_order_lines(connection_id,sold_at)
 WHERE checked_at IS NULL AND (state<>'recorded' OR cancelled OR detail IS NOT NULL)`,
    ],
  },
  {
    migrationId: "20261223_channels_ebay_sold_counts",
    description: "Compare how many units eBay says it sold with the orders already read.",
    statements: [
      `ALTER TABLE channels_ebay_sale_links ADD COLUMN IF NOT EXISTS sold_base integer NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS sold_from timestamptz, ADD COLUMN IF NOT EXISTS unexplained integer CHECK (unexplained>0), ADD COLUMN IF NOT EXISTS unexplained_since timestamptz,
 ADD COLUMN IF NOT EXISTS check_due_at timestamptz`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_sale_links_check_idx ON channels_ebay_sale_links(check_due_at)
 WHERE check_due_at IS NOT NULL`,
    ],
  },
  {
    migrationId: "20261224_channels_ebay_shipping",
    description: "Keep the sale Inventory recorded for each eBay order line, so the order can be picked and shipped.",
    statements: [
      `ALTER TABLE channels_ebay_order_lines ADD COLUMN IF NOT EXISTS committed_sale jsonb`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_order_lines_sale_idx ON channels_ebay_order_lines
 (connection_id, (committed_sale->'saleKey'->>'orderLineIdentity')) WHERE committed_sale IS NOT NULL`,
    ],
  },
  {
    migrationId: "20261225_channels_ebay_shipments",
    description: "Tell eBay when an order shipped and its tracking number.",
    statements: [
      // `due_at` is empty once eBay has it or refused it.
      `CREATE TABLE IF NOT EXISTS channels_ebay_shipments (
  operation_id text PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL, connection_id text NOT NULL,
  package_id text NOT NULL, record_id text NOT NULL, order_id text NOT NULL, label_reference text NOT NULL,
  attempt_key text NOT NULL, carrier text NOT NULL CHECK (carrier IN ('USPS','UPS','FedEx')),
  tracking_number text NOT NULL, lines jsonb NOT NULL, shipped_at timestamptz NOT NULL, queued_at timestamptz NOT NULL DEFAULT now(),
  failures integer NOT NULL DEFAULT 0 CHECK (failures>=0), due_at timestamptz DEFAULT now()
 )`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_shipments_due_idx ON channels_ebay_shipments(due_at)
 WHERE due_at IS NOT NULL`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_shipments_package_idx ON channels_ebay_shipments(package_id,record_id)`,
    ],
  },
  {
    migrationId: "20261226_channels_ebay_order_totals",
    description:
      "Keep what each eBay order came to and what eBay took for it, so the seller sees what the sale earned.",
    statements: [
      // The same on every line of an order. The daily re-read of the last 30 days fills it for older lines, and later changes fill it for 90.
      `ALTER TABLE channels_ebay_order_lines ADD COLUMN IF NOT EXISTS order_totals jsonb`,
    ],
  },
  {
    migrationId: "20261230_channels_ebay_cancelled_sales",
    description: "Remember which cancelled eBay sales Inventory still has to hear of.",
    statements: [
      // Set as a cancellation is first read, so orders cancelled before this column are never told late.
      `ALTER TABLE channels_ebay_order_lines ADD COLUMN IF NOT EXISTS cancellation_untold boolean NOT NULL DEFAULT false`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_order_lines_untold_idx ON channels_ebay_order_lines(connection_id)
 WHERE cancellation_untold`,
    ],
  },
  {
    migrationId: "20270102_channels_ebay_added_card_orders",
    description: "Read the last month of eBay orders once more for cards that were added from eBay.",
    statements: [
      // Empty until the first monthly re-read that knows those cards has ended.
      `ALTER TABLE channels_ebay_order_reads ADD COLUMN IF NOT EXISTS added_cards_read_at timestamptz`,
    ],
  },
];

export const ebayOrderRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    // Inventory keeps the sale itself; a line only has to outlast every read that can still find its order.
    name: "settled-ebay-order-lines",
    tableName: "channels_ebay_order_lines",
    predicateSql:
      "candidate.sold_at < CURRENT_TIMESTAMP - interval '180 days' AND (candidate.checked_at IS NOT NULL OR (candidate.state='recorded' AND NOT candidate.cancelled AND candidate.detail IS NULL))",
    orderBySql:
      "candidate.sold_at ASC, candidate.connection_id ASC, candidate.order_id ASC, candidate.line_item_id ASC",
    intervalMs: 60 * 60 * 1000,
    batchLimit: 500,
  },
];

export const ebayOrderRetentionExemptions: readonly BcRetentionExemption[] = [
  {
    tableName: "channels_ebay_sale_links",
    owner: "channels",
    reason:
      "One row per managed eBay listing, or listing a card was added from and that sold, says which orders sold Chase Sets stock. Managing the listing again replaces it and disconnecting clears it.",
  },
  {
    tableName: "channels_ebay_order_reads",
    owner: "channels",
    reason: "One row per eBay connection holds how far its orders were read. Disconnecting clears it.",
  },
  {
    tableName: "channels_ebay_shipments",
    owner: "channels",
    reason:
      "One small row per try to mark an eBay order shipped, without the buyer's name or address. A rebuild must find it so that nothing is sent to eBay again.",
  },
];
