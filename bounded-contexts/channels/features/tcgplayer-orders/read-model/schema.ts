import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import {
  tcgplayerSellerAccountSchema,
  tcgplayerSellerBindingBackfill,
  tcgplayerSellerBindingSchema,
} from "./seller-binding";
import { orderLineCardsTable, photoListingsTable, photoListingSkuIndex } from "./line-cards";

// The SKU a listing identity names. TCGplayer exports key each row `product:<sku>`; the bare form is older.
const decoder = `CREATE OR REPLACE FUNCTION channel_tcgplayer_listing_sku(identity text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $fn$
DECLARE parts text[];
BEGIN
  parts := regexp_match(identity, '^tcgplayer:([0-9]+):((?:product:)?([0-9]+)):([0-9]+):(.*)$', 's');
  IF parts IS NULL OR parts[1] <> length(parts[2])::text
    OR parts[3] !~ '^[1-9][0-9]{0,19}$'
    OR parts[4] <> (length(parts[5]) + regexp_count(parts[5], U&'[\\+010000-\\+10FFFF]'))::text THEN
    RETURN NULL;
  END IF;
  RETURN parts[3];
END; $fn$`;
const concurrentSkuIndex = `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_tcgplayer_sku_idx ON channels_channel_listing_links
        (connection_id,channel_tcgplayer_listing_sku(external_listing_id))
        WHERE NOT (last_desired_intent='delist' AND publish_state='delisted')`;
const tables = [
  `CREATE TABLE IF NOT EXISTS channel_order_consumer (
    connection_id text PRIMARY KEY, cursor text, owner text, lease_until timestamptz,
    revision bigint NOT NULL DEFAULT 0, last_scanned_at timestamptz NOT NULL DEFAULT '1970-01-01'
  )`,
  `CREATE TABLE IF NOT EXISTS channel_order_observations (
    provider_event_id text PRIMARY KEY, connection_id text NOT NULL, account_id text NOT NULL,
    sequence bigint NOT NULL, pull_id text, order_reference text, record jsonb,
    state text NOT NULL CHECK (state IN ('pending','processing','gap','completed','expired','invalid')),
    gap_reason text, line_outcomes jsonb NOT NULL DEFAULT '[]', revision bigint NOT NULL DEFAULT 0,
    received_at timestamptz NOT NULL, attempted_at timestamptz NOT NULL DEFAULT '1970-01-01'
  )`,
  `CREATE TABLE IF NOT EXISTS channel_order_lines (
    connection_id text NOT NULL, sale_key_fingerprint text NOT NULL, facts_fingerprint text NOT NULL,
    committed_sale jsonb NOT NULL, backdated boolean NOT NULL, PRIMARY KEY (connection_id,sale_key_fingerprint)
  )`,
  `CREATE TABLE IF NOT EXISTS channel_order_attention (
    account_id text NOT NULL, connection_id text NOT NULL, order_reference text NOT NULL, reason text NOT NULL,
    generation bigint NOT NULL, affected_lines jsonb NOT NULL, opened_at timestamptz NOT NULL, resolved_at timestamptz,
    PRIMARY KEY (connection_id,order_reference,reason)
  )`,
  `CREATE TABLE IF NOT EXISTS channel_order_pulls (
    connection_id text NOT NULL, pull_id text NOT NULL, state text NOT NULL,
    gap_reason text, order_count integer NOT NULL, line_count integer NOT NULL, sale_count integer NOT NULL,
    gap_count integer NOT NULL, revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (connection_id,pull_id)
  )`,
] as const;
const indexes = [
  `CREATE INDEX IF NOT EXISTS channel_order_facts_interval_idx ON channel_order_observations (connection_id,received_at,sequence)
    WHERE record->>'kind'='order' OR order_reference IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS channel_tcgplayer_sku_idx ON channels_channel_listing_links
    (connection_id,channel_tcgplayer_listing_sku(external_listing_id))
    WHERE NOT (last_desired_intent='delist' AND publish_state='delisted')`,
  `CREATE INDEX IF NOT EXISTS channel_order_recovery_idx ON channel_order_observations (connection_id,attempted_at,sequence)
    WHERE state IN ('pending','processing','gap')`,
  `CREATE INDEX IF NOT EXISTS channel_order_pull_idx ON channel_order_observations (connection_id,pull_id,sequence)`,
  `CREATE INDEX IF NOT EXISTS channel_order_attention_open_idx ON channel_order_attention (account_id,connection_id,order_reference,reason)
    WHERE resolved_at IS NULL`,
] as const;
const historyTables = [
  `CREATE TABLE IF NOT EXISTS channel_order_history_files (
    account_id text NOT NULL, attempt uuid NOT NULL, digest text NOT NULL, inserted integer NOT NULL DEFAULT 0,
    PRIMARY KEY(account_id,attempt)
  )`,
  `CREATE TABLE IF NOT EXISTS channel_order_history_scans (
    connection_id text PRIMARY KEY, account_id text NOT NULL, scan_id uuid NOT NULL,
    seller text, requested_order text, page_offset integer NOT NULL DEFAULT 0, listing boolean NOT NULL DEFAULT true,
    page_failures integer NOT NULL DEFAULT 0, page_gap boolean NOT NULL DEFAULT false, last_list_total integer,
    total integer, checked integer NOT NULL DEFAULT 0, status text NOT NULL,
    due_at timestamptz NOT NULL, lease uuid, pairing_id text, last_attempt timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS channel_order_history_members (
    connection_id text NOT NULL, order_number text NOT NULL, scan_id uuid NOT NULL,
    signature text, recorded_signature text, checked boolean NOT NULL DEFAULT false,
    missing boolean NOT NULL DEFAULT false, failures integer NOT NULL DEFAULT 0,
    PRIMARY KEY (connection_id, order_number)
  )`,
  `CREATE INDEX IF NOT EXISTS channel_order_history_pending_idx
    ON channel_order_history_members (connection_id,scan_id,failures,order_number) WHERE NOT checked AND NOT missing`,
  `CREATE TABLE IF NOT EXISTS channel_order_history (
    account_id text NOT NULL, order_number text NOT NULL, sold_at timestamptz NOT NULL,
    revision integer NOT NULL, source text NOT NULL, facts jsonb NOT NULL, last_scan uuid,
    PRIMARY KEY (account_id, order_number)
  )`,
  `CREATE INDEX IF NOT EXISTS channel_order_history_seller_idx
    ON channel_order_history (account_id, sold_at DESC, order_number)`,
  `CREATE TABLE IF NOT EXISTS channel_order_history_revisions (
    account_id text NOT NULL, order_number text NOT NULL, revision integer NOT NULL,
    source text NOT NULL, facts jsonb NOT NULL, observed_at timestamptz NOT NULL,
    PRIMARY KEY (account_id, order_number, revision)
  )`,
];
// One row per connection whose seller has turned automatic sales on at least once. absorb_from is
// the cutoff: NULL records no sales. interval_from opens the applied Live export's capture interval.
const absorptionTable = `CREATE TABLE IF NOT EXISTS channel_order_absorption (
    connection_id text PRIMARY KEY, account_id text NOT NULL,
    absorb_from timestamptz, interval_from timestamptz,
    snapshot_id text, snapshot_captured_at timestamptz,
    revision bigint NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL,
    CHECK (absorb_from IS NOT NULL OR (interval_from IS NULL AND snapshot_id IS NULL AND snapshot_captured_at IS NULL)),
    CHECK ((snapshot_captured_at IS NULL) = (interval_from IS NULL)),
    CHECK ((snapshot_captured_at IS NULL) = (snapshot_id IS NULL))
  )`;
// The line identities an observation began recording, written before Inventory is asked and never
// cleared. Inventory commits the sale in its own database, so this mark is what later reads of the
// order are compared with even when the recording read stopped before its own line rows.
const saleStartedColumn =
  "ALTER TABLE channel_order_observations ADD COLUMN IF NOT EXISTS sale_started jsonb NOT NULL DEFAULT '[]'";
// The stock item each line's sale was sent to, written with the mark above. A listing can be linked to
// another item before a stopped attempt is finished, and Inventory may hold the sale on the first one.
const saleTargetsColumn =
  "ALTER TABLE channel_order_observations ADD COLUMN IF NOT EXISTS sale_targets jsonb NOT NULL DEFAULT '[]'";
// When interpreting the observation last failed. It says whose turn it is while the state is 'processing', and is
// kept apart from attempted_at, which the previous release takes observations by.
const failedAtColumn = "ALTER TABLE channel_order_observations ADD COLUMN IF NOT EXISTS failed_at timestamptz";
// When the paired browser last read the seller's TCGplayer orders: a page or a detail TCGplayer
// answered, including one that no longer exists. A claim, a refusal or a failed read leaves it.
const historyReadColumn = "ALTER TABLE channel_order_history_scans ADD COLUMN IF NOT EXISTS last_read_at timestamptz";
// The orders waiting to ship are listed between and during passes: when that list is next due, where
// it continues, and whether the open lease asked for it. rescan_at keeps the next pass's own time.
const newOrderColumns = [
  `ALTER TABLE channel_order_history_scans ADD COLUMN IF NOT EXISTS rescan_at timestamptz,
    ADD COLUMN IF NOT EXISTS new_orders_due_at timestamptz,
    ADD COLUMN IF NOT EXISTS new_orders_offset integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS new_orders_requested boolean NOT NULL DEFAULT false`,
  "ALTER TABLE channel_order_history_members ADD COLUMN IF NOT EXISTS new_order boolean NOT NULL DEFAULT false",
] as const;
// Whether the open lease's connector is asked how orders ship, and which orders it already answered
// for: an order still waiting to ship is read once more when nobody asked before.
const shippingColumns = [
  "ALTER TABLE channel_order_history_scans ADD COLUMN IF NOT EXISTS asks_shipping boolean NOT NULL DEFAULT false",
  "ALTER TABLE channel_order_history_members ADD COLUMN IF NOT EXISTS shipping_read boolean NOT NULL DEFAULT false",
] as const;
// When the connector last asked for the order's detail, whatever it answered. A sold order that left
// TCGplayer's list is asked for again by this time.
const memberReadColumn = "ALTER TABLE channel_order_history_members ADD COLUMN IF NOT EXISTS read_at timestamptz";
// Whether the last list of orders waiting to ship was read to its end. A claim clears it until TCGplayer answers.
const newOrdersReadColumn =
  "ALTER TABLE channel_order_history_scans ADD COLUMN IF NOT EXISTS new_orders_read boolean NOT NULL DEFAULT false";
// The seller's answer for an issue. An answered issue never opens again: `handled` leaves its stock to
// the seller, `record` has a sale made while stock was being read recorded after all.
const attentionAnswerColumn =
  "ALTER TABLE channel_order_attention ADD COLUMN IF NOT EXISTS answer text CHECK (answer IN ('handled','record'))";
const historyOverlap =
  "IF NOT EXISTS channel_order_observations_history_idx ON channel_order_observations (account_id,order_reference) WHERE order_reference IS NOT NULL";
export const tcgplayerOrdersSchemaSql =
  [
    decoder,
    ...tables,
    ...indexes,
    ...historyTables,
    `CREATE INDEX ${historyOverlap}`,
    tcgplayerSellerBindingSchema,
    tcgplayerSellerAccountSchema,
    absorptionTable,
    saleStartedColumn,
    historyReadColumn,
    ...newOrderColumns,
    attentionAnswerColumn,
    ...shippingColumns,
    saleTargetsColumn,
    memberReadColumn,
    newOrdersReadColumn,
    failedAtColumn,
    photoListingsTable,
    photoListingSkuIndex,
    orderLineCardsTable,
  ].join(";\n") + ";";
export const tcgplayerOrdersSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261008_channels_tcgplayer_orders",
    description: "Recoverable connector sale interpretation, SKU lookup and independent order attention.",
    statements: [
      decoder,
      ...tables,
      concurrentSkuIndex,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_order_recovery_idx ON channel_order_observations (connection_id,attempted_at,sequence)
        WHERE state IN ('pending','processing','gap')`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_order_pull_idx ON channel_order_observations (connection_id,pull_id,sequence)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_order_attention_open_idx ON channel_order_attention (account_id,connection_id,order_reference,reason)
        WHERE resolved_at IS NULL`,
    ],
  },
  {
    migrationId: "20261012_channels_recorded_order_interval",
    description: "Index interval-bounded receipt scans for snapshot pair accounting.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_order_facts_interval_idx
      ON channel_order_observations (connection_id,received_at,sequence)
      WHERE record->>'kind'='order' OR order_reference IS NOT NULL`,
    ],
  },
  {
    migrationId: "20261214_channels_order_history",
    description: "Store address-free rolling observations and immutable revisions separately from live sales.",
    statements: [...historyTables, `CREATE INDEX CONCURRENTLY ${historyOverlap}`],
  },
  {
    migrationId: "20261215_channels_tcgplayer_seller_binding",
    description: "Bind each TCGplayer connection to one seller for order history and market evidence alike.",
    statements: [tcgplayerSellerBindingSchema, tcgplayerSellerAccountSchema, ...tcgplayerSellerBindingBackfill],
  },
  {
    migrationId: "20261220_channels_tcgplayer_sale_absorption",
    description: "Keep each connection's sale absorption cutoff and each observation's started sale lines.",
    statements: ["SET LOCAL lock_timeout = '5s'", absorptionTable, saleStartedColumn],
  },
  {
    migrationId: "20261221_channels_order_history_last_read",
    description: "Keep when each connection's paired browser last read the seller's TCGplayer orders.",
    statements: ["SET LOCAL lock_timeout = '5s'", historyReadColumn],
  },
  {
    migrationId: "20261222_channels_order_history_new_orders",
    description: "Keep when each connection's orders waiting to ship are next listed, apart from the full pass.",
    statements: ["SET LOCAL lock_timeout = '5s'", ...newOrderColumns],
  },
  {
    migrationId: "20261226_channels_order_attention_answer",
    description: "Keep the seller's answer for each order issue.",
    statements: ["SET LOCAL lock_timeout = '5s'", attentionAnswerColumn],
  },
  {
    migrationId: "20261227_channels_order_history_shipping",
    description: "Keep which orders the connector was asked how they ship, never the answer.",
    statements: ["SET LOCAL lock_timeout = '5s'", ...shippingColumns],
  },
  {
    migrationId: "20261228_channels_tcgplayer_listing_sku_keys",
    description: "Read the SKU from the listing keys TCGplayer exports use, and index the links by it again.",
    statements: [
      "SET LOCAL lock_timeout = '5s'",
      decoder,
      "DROP INDEX CONCURRENTLY IF EXISTS channel_tcgplayer_sku_idx",
      concurrentSkuIndex,
    ],
  },
  {
    migrationId: "20261229_channels_order_sale_targets",
    description: "Keep which stock item each order line's sale was sent to, so a stopped attempt can be finished.",
    statements: ["SET LOCAL lock_timeout = '5s'", saleTargetsColumn],
  },
  {
    migrationId: "20261230_channels_order_history_member_read",
    description: "Keep when each order's detail was last asked for, so a sold order that left the list is followed.",
    statements: ["SET LOCAL lock_timeout = '5s'", memberReadColumn],
  },
  {
    migrationId: "20261231_channels_order_history_new_orders_read",
    description:
      "Keep whether the orders waiting to ship were read, so quantities only go up on TCGplayer when they were.",
    statements: ["SET LOCAL lock_timeout = '5s'", newOrdersReadColumn],
  },
  {
    migrationId: "20261231_channels_order_failed_at",
    description: "Keep when interpreting an order last failed, so the orders after it are not held back.",
    statements: ["SET LOCAL lock_timeout = '5s'", failedAtColumn],
  },
  {
    migrationId: "20270101_channels_order_line_cards",
    description:
      "Keep the TCGplayer listings with photos, and which card each order line that could be one of them was.",
    statements: [photoListingsTable, photoListingSkuIndex, orderLineCardsTable],
  },
];
