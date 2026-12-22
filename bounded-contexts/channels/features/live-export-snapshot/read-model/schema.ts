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

export const liveExportSnapshotSchemaSql = `${createChannelLiveExportConsumerSql};\n${linksNotedSequence};`;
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
];
