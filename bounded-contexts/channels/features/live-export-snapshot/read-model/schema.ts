import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

const createChannelLiveExportConsumerSql = `CREATE TABLE IF NOT EXISTS channel_live_export_consumer (
  connection_id text PRIMARY KEY,
  cursor text NULL,
  owner text NULL,
  lease_until timestamptz NULL,
  revision bigint NOT NULL DEFAULT 0,
  last_scanned_at timestamptz NOT NULL DEFAULT '1970-01-01'
)`;

/** The newest export whose listed SKUs Inventory has already been given. */
const linksNotedSequence =
  "ALTER TABLE channel_live_export_consumer ADD COLUMN IF NOT EXISTS links_noted_sequence bigint NOT NULL DEFAULT 0";

/** When giving Inventory the connection's listed SKUs was last tried, so a failing one waits behind the others. */
const linksTriedAt =
  "ALTER TABLE channel_live_export_consumer ADD COLUMN IF NOT EXISTS links_tried_at timestamptz NULL";

/** When the seller's listings were last matched to the TCGplayer listings they already have. */
const listingsLinkedAt =
  "ALTER TABLE channel_live_export_consumer ADD COLUMN IF NOT EXISTS listings_linked_at timestamptz NULL";

/** Which listing managed a SKU's TCGplayer row until another took it over, so an earlier sale still finds its stock. */
const createRowHandoversSql = `CREATE TABLE IF NOT EXISTS channel_tcgplayer_row_handovers (
  connection_id text NOT NULL,
  sku_id text NOT NULL,
  handed_over_at timestamptz NOT NULL,
  listing_id text NOT NULL,
  PRIMARY KEY (connection_id,sku_id,handed_over_at,listing_id)
)`;

export const liveExportSnapshotSchemaSql = `${createChannelLiveExportConsumerSql};\n${linksNotedSequence};\n${listingsLinkedAt};\n${linksTriedAt};\n${createRowHandoversSql};`;
export const liveExportSnapshotSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261010_channels_live_export_consumer",
    description: "Create the admitted live-export consumer checkpoint and lease.",
    statements: [createChannelLiveExportConsumerSql],
  },
  {
    migrationId: "20261222_channels_live_export_links_noted",
    description: "Track the newest export whose listed SKUs Inventory has linked, so a missed one is retried.",
    statements: ["SET LOCAL lock_timeout = '5s'", linksNotedSequence],
  },
  {
    migrationId: "20261230_channels_live_export_listings_linked",
    description:
      "Track when a connection's listings were last matched to the seller's existing TCGplayer listings, and which listing gave a row up.",
    statements: ["SET LOCAL lock_timeout = '5s'", listingsLinkedAt, createRowHandoversSql],
  },
  {
    migrationId: "20261231_channels_live_export_links_tried",
    description: "Track when a connection's listed SKUs were last tried, so every connection gets its turn.",
    statements: ["SET LOCAL lock_timeout = '5s'", linksTriedAt],
  },
];
