import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

const createChannelExportSchemaPinsSql = `CREATE TABLE IF NOT EXISTS channel_export_schema_pins (
  connection_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  surface text NOT NULL CHECK (surface IN ('live', 'staged')),
  header jsonb NOT NULL CHECK (jsonb_typeof(header) = 'array' AND jsonb_array_length(header) > 0),
  condition_column text NOT NULL CHECK (condition_column IN ('present', 'absent')),
  pinned_from_snapshot_id text NOT NULL,
  pinned_at timestamptz NOT NULL,
  PRIMARY KEY (connection_id, provider_key, surface)
)`;

const createChannelInventorySnapshotsSql = `CREATE TABLE IF NOT EXISTS channel_inventory_snapshots (
  snapshot_id text PRIMARY KEY,
  snapshot_generation bigint NOT NULL CHECK (snapshot_generation > 0),
  connection_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  surface text NOT NULL CHECK (surface IN ('live', 'staged')),
  parsed_row_count integer NOT NULL CHECK (parsed_row_count > 0 AND parsed_row_count <= 1000000),
  completeness text NOT NULL CHECK (completeness = 'unverified'),
  ingested_at timestamptz NOT NULL,
  captured_at timestamptz NOT NULL,
  captured_at_source text NOT NULL CHECK (captured_at_source IN ('operator-declared', 'ingest', 'connector-captured')),
  UNIQUE (connection_id, surface, snapshot_generation),
  UNIQUE (snapshot_id, connection_id, surface, snapshot_generation)
)`;

const createChannelInventorySnapshotRowsSql = `CREATE TABLE IF NOT EXISTS channel_inventory_snapshot_rows (
  snapshot_id text NOT NULL,
  snapshot_generation bigint NOT NULL CHECK (snapshot_generation > 0),
  connection_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  surface text NOT NULL CHECK (surface IN ('live', 'staged')),
  external_key text NOT NULL,
  condition_text text NULL,
  condition_identity text GENERATED ALWAYS AS (coalesce(condition_text, '')) STORED,
  total_quantity integer NOT NULL CHECK (total_quantity BETWEEN 0 AND 1000000),
  pending_quantity_delta integer NOT NULL CHECK (pending_quantity_delta BETWEEN -1000000 AND 1000000),
  price_amount_text text NOT NULL,
  price_amount_minor bigint NULL CHECK (price_amount_minor IS NULL OR price_amount_minor BETWEEN 0 AND 9007199254740991),
  currency text NOT NULL CHECK (currency = 'USD'),
  reference_columns jsonb NOT NULL CHECK (jsonb_typeof(reference_columns) = 'object'),
  row_number integer NOT NULL CHECK (row_number >= 2),
  ingested_at timestamptz NOT NULL,
  captured_at timestamptz NOT NULL,
  captured_at_source text NOT NULL CHECK (captured_at_source IN ('operator-declared', 'ingest', 'connector-captured')),
  PRIMARY KEY (snapshot_id, external_key, condition_identity),
  FOREIGN KEY (snapshot_id, connection_id, surface, snapshot_generation)
    REFERENCES channel_inventory_snapshots (snapshot_id, connection_id, surface, snapshot_generation) ON DELETE RESTRICT
)`;

const createChannelSyncRunsSql = `CREATE TABLE IF NOT EXISTS channel_sync_runs (
  run_id text PRIMARY KEY,
  revision bigint NOT NULL CHECK (revision >= 0),
  sequence bigint NOT NULL CHECK (sequence > 0),
  connection_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  reservation_id text NOT NULL UNIQUE,
  claimant_kind text NOT NULL CHECK (claimant_kind IN ('connector', 'manual')),
  claimant_id text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  manual_claim_lease_policy_snapshot jsonb NULL,
  state text NOT NULL CHECK (state IN ('composed','claimed','awaiting-verification','applied','validation-rejected','application-unknown','superseded','stale-basis','abandoned')),
  basis_snapshot_id text NOT NULL,
  basis_snapshot_generation bigint NOT NULL CHECK (basis_snapshot_generation > 0),
  verification_snapshot_id text NULL,
  verification_snapshot_generation bigint NULL,
  upload_attempted_at timestamptz NULL,
  upload_file_name text NULL,
  import_summary jsonb NULL,
  csv_header jsonb NOT NULL CHECK (jsonb_typeof(csv_header) = 'array'),
  member_count integer NOT NULL CHECK (member_count > 0 AND member_count <= 1000000),
  member_digest text NOT NULL CHECK (member_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  last_stream_version bigint NOT NULL CHECK (last_stream_version > 0),
  CHECK ((claimant_kind = 'manual') = (manual_claim_lease_policy_snapshot IS NOT NULL)),
  CHECK ((verification_snapshot_id IS NULL) = (verification_snapshot_generation IS NULL)),
  CHECK ((upload_attempted_at IS NULL) = (upload_file_name IS NULL)),
  CHECK (import_summary IS NULL OR state IN ('applied','application-unknown')),
  CHECK ((state = 'awaiting-verification' OR state = 'applied' OR state = 'application-unknown') OR upload_attempted_at IS NULL)
)`;

const createChannelSyncRunRowsSql = `CREATE TABLE IF NOT EXISTS channel_sync_run_rows (
  run_id text NOT NULL REFERENCES channel_sync_runs (run_id) ON DELETE RESTRICT,
  operation_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  reservation_id text NOT NULL,
  attempt_id text NOT NULL,
  claim_generation bigint NOT NULL CHECK (claim_generation > 0),
  channel_listing_id text NOT NULL,
  listing_id text NOT NULL,
  desired_state_sequence bigint NOT NULL CHECK (desired_state_sequence >= 0),
  listing_revision bigint NOT NULL CHECK (listing_revision >= 0),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  member_kind text NOT NULL CHECK (member_kind IN ('composed','already-satisfied','refused')),
  external_key text NULL,
  condition_text text NULL,
  basis_snapshot_id text NULL,
  basis_snapshot_generation bigint NULL,
  basis_total_quantity integer NULL,
  basis_price_amount_minor bigint NULL,
  target_quantity integer NULL,
  target_price_amount_minor bigint NULL,
  csv_row_json jsonb NULL,
  refusal_reason text NULL,
  mapping_dimension text NULL CHECK (mapping_dimension IS NULL OR mapping_dimension IN ('category','condition','attribute')),
  mapping_source_key text NULL,
  provider_action text NULL CHECK (provider_action IS NULL OR provider_action = 'not-attempted-already-satisfied'),
  PRIMARY KEY (run_id, operation_id),
  UNIQUE (run_id, ordinal),
  CHECK ((mapping_dimension IS NULL) = (mapping_source_key IS NULL)),
  CHECK (
    (member_kind = 'composed' AND external_key IS NOT NULL AND basis_snapshot_id IS NOT NULL AND basis_snapshot_generation IS NOT NULL
      AND basis_total_quantity IS NOT NULL AND basis_price_amount_minor IS NOT NULL AND target_quantity IS NOT NULL
      AND target_price_amount_minor IS NOT NULL AND csv_row_json IS NOT NULL AND refusal_reason IS NULL AND provider_action IS NULL)
    OR
    (member_kind = 'already-satisfied' AND external_key IS NOT NULL AND basis_snapshot_id IS NOT NULL AND basis_snapshot_generation IS NOT NULL
      AND basis_total_quantity = target_quantity AND basis_price_amount_minor = target_price_amount_minor
      AND csv_row_json IS NULL AND refusal_reason IS NULL AND provider_action = 'not-attempted-already-satisfied')
    OR
    (member_kind = 'refused' AND csv_row_json IS NULL AND refusal_reason IS NOT NULL AND provider_action IS NULL)
  )
)`;

// Inline CHECK names are generated by PostgreSQL, so the upgrade reads them from the catalog instead of assuming them.
const capturedAtSourceChecksSql = `SELECT relation.relname AS table_name, check_constraint.conname AS constraint_name
    FROM pg_constraint AS check_constraint
    JOIN pg_class AS relation ON relation.oid = check_constraint.conrelid
    JOIN pg_attribute AS attribute ON attribute.attrelid = relation.oid AND attribute.attname = 'captured_at_source'
    WHERE relation.oid IN ('channel_inventory_snapshots'::regclass, 'channel_inventory_snapshot_rows'::regclass)
      AND check_constraint.contype = 'c'
      AND check_constraint.conkey = ARRAY[attribute.attnum]`;

const widenCapturedAtSourceChecksSql = `DO $migration$
DECLARE target record;
BEGIN
  SET LOCAL lock_timeout = '5s';
  IF (SELECT count(*) FROM (${capturedAtSourceChecksSql}) AS checks) <> 2 THEN
    RAISE EXCEPTION 'captured_at_source CHECK constraints are not uniquely identifiable';
  END IF;
  FOR target IN ${capturedAtSourceChecksSql} LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', target.table_name, target.constraint_name);
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I CHECK (captured_at_source IN (%L, %L, %L)) NOT VALID',
      target.table_name, target.constraint_name, 'operator-declared', 'ingest', 'connector-captured'
    );
  END LOOP;
END $migration$`;

const validateCapturedAtSourceChecksSql = `DO $migration$
DECLARE target record;
BEGIN
  FOR target IN ${capturedAtSourceChecksSql} AND NOT check_constraint.convalidated LOOP
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', target.table_name, target.constraint_name);
  END LOOP;
END $migration$`;

// Connector-readback runs: composed by the seller's extension from its own Staged read and bound before
// the first write, so they name no snapshot. Issue: https://github.com/chase-sets/chase-sets/issues/12623
const memberProofChecksSql = `SELECT check_constraint.conname AS constraint_name
    FROM pg_constraint AS check_constraint
    WHERE check_constraint.conrelid = 'channel_sync_run_rows'::regclass
      AND check_constraint.contype = 'c'
      AND check_constraint.conname <> 'channel_sync_run_rows_member_proof_check'
      AND pg_get_constraintdef(check_constraint.oid) LIKE '%csv_row_json%'
      AND pg_get_constraintdef(check_constraint.oid) LIKE '%refusal_reason%'
      AND pg_get_constraintdef(check_constraint.oid) LIKE '%basis_snapshot_id%'`;

const connectorReadbackRunChecks = [
  "channel_sync_runs_basis_check",
  "channel_sync_runs_staged_readback_check",
  "channel_sync_run_rows_member_proof_check",
] as const;

// Each migration statement commits on its own. The column changes are metadata-only (a constant
// default) under the schema bootstrap session's lock timeout. The checks are added NOT VALID under
// their own lock timeout, then validated in a later transaction under SHARE UPDATE EXCLUSIVE, so
// existing rows are scanned without blocking writes. Boot SQL runs as one implicit transaction ahead
// of the migrations, so it never validates.
const connectorReadbackRunColumnStatements = [
  "ALTER TABLE channel_sync_runs ADD COLUMN IF NOT EXISTS basis_kind text NOT NULL DEFAULT 'snapshot'",
  "ALTER TABLE channel_sync_runs ADD COLUMN IF NOT EXISTS basis_digest text NULL",
  "ALTER TABLE channel_sync_runs ADD COLUMN IF NOT EXISTS staged_readback jsonb NULL",
  "ALTER TABLE channel_sync_runs ALTER COLUMN basis_snapshot_id DROP NOT NULL, ALTER COLUMN basis_snapshot_generation DROP NOT NULL",
] as const;

const addConnectorReadbackRunChecksSql = `DO $migration$
DECLARE target record;
BEGIN
  SET LOCAL lock_timeout = '5s';
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'channel_sync_runs_basis_check'
      AND conrelid = 'channel_sync_runs'::regclass) THEN
    ALTER TABLE channel_sync_runs ADD CONSTRAINT channel_sync_runs_basis_check CHECK (
      (basis_kind = 'snapshot' AND basis_snapshot_id IS NOT NULL AND basis_snapshot_generation IS NOT NULL
        AND basis_digest IS NULL)
      OR
      (basis_kind = 'connector-readback' AND basis_snapshot_id IS NULL AND basis_snapshot_generation IS NULL
        AND basis_digest ~ '^[0-9a-f]{64}$' AND claimant_kind = 'connector' AND upload_attempted_at IS NOT NULL)
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'channel_sync_runs_staged_readback_check'
      AND conrelid = 'channel_sync_runs'::regclass) THEN
    ALTER TABLE channel_sync_runs ADD CONSTRAINT channel_sync_runs_staged_readback_check CHECK (
      staged_readback IS NULL OR (jsonb_typeof(staged_readback) = 'object' AND claimant_kind = 'connector'
        AND upload_attempted_at IS NOT NULL AND state IN ('applied', 'application-unknown'))
    ) NOT VALID;
  END IF;
  IF (SELECT count(*) FROM (${memberProofChecksSql}) AS checks) > 1 THEN
    RAISE EXCEPTION 'channel_sync_run_rows member proof CHECK is not uniquely identifiable';
  END IF;
  FOR target IN ${memberProofChecksSql} LOOP
    EXECUTE format('ALTER TABLE channel_sync_run_rows DROP CONSTRAINT %I', target.constraint_name);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'channel_sync_run_rows_member_proof_check'
      AND conrelid = 'channel_sync_run_rows'::regclass) THEN
    ALTER TABLE channel_sync_run_rows ADD CONSTRAINT channel_sync_run_rows_member_proof_check CHECK (
      (member_kind = 'composed' AND external_key IS NOT NULL
        AND (basis_snapshot_id IS NULL) = (basis_snapshot_generation IS NULL)
        AND basis_total_quantity IS NOT NULL AND basis_price_amount_minor IS NOT NULL AND target_quantity IS NOT NULL
        AND target_price_amount_minor IS NOT NULL AND csv_row_json IS NOT NULL AND refusal_reason IS NULL
        AND provider_action IS NULL)
      OR
      (member_kind = 'already-satisfied' AND external_key IS NOT NULL
        AND (basis_snapshot_id IS NULL) = (basis_snapshot_generation IS NULL)
        AND basis_total_quantity = target_quantity AND basis_price_amount_minor = target_price_amount_minor
        AND csv_row_json IS NULL AND refusal_reason IS NULL AND provider_action = 'not-attempted-already-satisfied')
      OR
      (member_kind = 'refused' AND csv_row_json IS NULL AND refusal_reason IS NOT NULL AND provider_action IS NULL)
    ) NOT VALID;
  END IF;
END $migration$`;

const validateConnectorReadbackRunChecksSql = `DO $migration$
DECLARE target record;
BEGIN
  FOR target IN SELECT relation.relname AS table_name, check_constraint.conname AS constraint_name
      FROM pg_constraint AS check_constraint
      JOIN pg_class AS relation ON relation.oid = check_constraint.conrelid
      WHERE relation.oid IN ('channel_sync_runs'::regclass, 'channel_sync_run_rows'::regclass)
        AND check_constraint.contype = 'c'
        AND check_constraint.conname IN (${connectorReadbackRunChecks.map((name) => `'${name}'`).join(", ")})
        AND NOT check_constraint.convalidated LOOP
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', target.table_name, target.constraint_name);
  END LOOP;
END $migration$`;

const reconciliationIndexes = [
  "CREATE INDEX IF NOT EXISTS channel_sync_runs_applied_idx ON channel_sync_runs (connection_id,sequence DESC,run_id) WHERE state='applied'",
  "CREATE INDEX IF NOT EXISTS channel_sync_run_listing_idx ON channel_sync_run_rows (channel_listing_id,run_id) WHERE member_kind<>'refused'",
] as const;

export const tcgplayerCsvSchemaSql = `
${createChannelExportSchemaPinsSql};
${createChannelInventorySnapshotsSql};
${createChannelInventorySnapshotRowsSql};
${createChannelSyncRunsSql};
${createChannelSyncRunRowsSql};
${connectorReadbackRunColumnStatements.join(";\n")};
${addConnectorReadbackRunChecksSql};
${reconciliationIndexes.join(";\n")};

CREATE INDEX IF NOT EXISTS channel_inventory_snapshot_rows_latest_idx
  ON channel_inventory_snapshot_rows (connection_id, surface, snapshot_generation DESC, snapshot_id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS channel_sync_runs_one_non_terminal_per_connection_idx
  ON channel_sync_runs (connection_id)
  WHERE state IN ('composed','claimed','awaiting-verification');
`;

export const tcgplayerCsvSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20260909_channels_tcgplayer_csv",
    description: "Create TCGplayer schema pins, inventory snapshots, Channel Sync Runs, and immutable run members.",
    statements: [
      createChannelExportSchemaPinsSql,
      createChannelInventorySnapshotsSql,
      createChannelInventorySnapshotRowsSql,
      createChannelSyncRunsSql,
      createChannelSyncRunRowsSql,
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_inventory_snapshot_rows_latest_idx ON channel_inventory_snapshot_rows (connection_id, surface, snapshot_generation DESC, snapshot_id DESC);",
      "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS channel_sync_runs_one_non_terminal_per_connection_idx ON channel_sync_runs (connection_id) WHERE state IN ('composed','claimed','awaiting-verification');",
    ],
  },
  {
    migrationId: "20261010_channels_live_export_snapshot",
    description: "Admit connector-captured capture instants without rewriting existing snapshots.",
    statements: [widenCapturedAtSourceChecksSql, validateCapturedAtSourceChecksSql],
  },
  {
    migrationId: "20261012_channels_claimed_reconciliation_membership",
    description: "Bound applied listing membership reads for persisted reconciliation.",
    statements: reconciliationIndexes.map((sql) => sql.replace("CREATE INDEX ", "CREATE INDEX CONCURRENTLY ")),
  },
  {
    migrationId: "20261215_channels_connector_readback_runs",
    description:
      "Admit connector-readback Channel Sync Runs bound before their first write, and persist their Staged readback verdict.",
    statements: [
      ...connectorReadbackRunColumnStatements,
      addConnectorReadbackRunChecksSql,
      validateConnectorReadbackRunChecksSql,
    ],
  },
];
