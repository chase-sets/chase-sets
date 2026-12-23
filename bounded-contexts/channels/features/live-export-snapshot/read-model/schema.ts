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

/** When the seller's listings were last matched to the TCGplayer listings they already have. */
const listingsLinkedAt =
  "ALTER TABLE channel_live_export_consumer ADD COLUMN IF NOT EXISTS listings_linked_at timestamptz NULL";

export const liveExportSnapshotSchemaSql = `${createChannelLiveExportConsumerSql};\n${linksNotedSequence};\n${listingsLinkedAt};`;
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
    description: "Track when a connection's listings were last matched to the seller's existing TCGplayer listings.",
    statements: ["SET LOCAL lock_timeout = '5s'", listingsLinkedAt],
  },
];
