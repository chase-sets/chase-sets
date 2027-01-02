import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { orderPullProgressSchemaStatements } from "./order-pull-progress-schema";
import { liveExportSchemaStatements } from "./live-export-schema";
import { readyToShipCanarySchema } from "./ready-to-ship-canary-schema";
import { trackingWriteBackSchemaStatements } from "./tracking-writeback-schema";

const createOutboundOperationsTable = `CREATE TABLE IF NOT EXISTS channel_outbound_operations (
  operation_id text PRIMARY KEY,
  connection_id text NOT NULL,
  channel_listing_id text NOT NULL,
  listing_id text NOT NULL,
  operation_kind text NOT NULL CHECK (operation_kind IN ('publish', 'update', 'delist')),
  operation_origin text NOT NULL DEFAULT 'desired-state'
    CHECK (operation_origin IN ('desired-state', 'repush', 'reconciliation-repair')),
  listing_revision bigint NOT NULL CHECK (listing_revision >= 1),
  source_desired_state_sequence bigint NOT NULL CHECK (source_desired_state_sequence >= 1),
  payload jsonb NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('pending', 'in-flight', 'succeeded', 'failed')),
  revision bigint NOT NULL CHECK (revision >= 1),
  attempt_id text NULL,
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  claimant_kind text NULL CHECK (claimant_kind IS NULL OR claimant_kind IN ('inline', 'connector', 'manual')),
  claim_owner_id text NULL,
  reservation_id text NULL,
  claimed_until timestamptz NULL,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NOT NULL,
  last_rejection_code text NULL,
  terminal_reason text NULL,
  link_write_state text NOT NULL DEFAULT 'pending' CHECK (link_write_state IN ('pending', 'applied', 'link-write-refused')),
  source_event_id text NOT NULL,
  source_stream_id text NOT NULL,
  source_stream_version bigint NOT NULL CHECK (source_stream_version >= 1),
  source_global_position bigint NOT NULL CHECK (source_global_position >= 0),
  source_desired_state_hash text NOT NULL CHECK (source_desired_state_hash ~ '^[a-f0-9]{64}$'),
  source_occurred_at timestamptz NOT NULL,
  enqueued_at timestamptz NOT NULL,
  first_claimed_at timestamptz NULL,
  terminal_at timestamptz NULL,
  CHECK (
    (status = 'in-flight' AND attempt_id IS NOT NULL AND claimant_kind IS NOT NULL AND claim_owner_id IS NOT NULL AND claimed_until IS NOT NULL)
    OR status <> 'in-flight'
  ),
  CHECK (
    status <> 'in-flight'
    OR (claimant_kind = 'inline' AND reservation_id IS NULL)
    OR (claimant_kind IN ('connector', 'manual') AND reservation_id IS NOT NULL)
  ),
  CHECK (source_stream_version = source_desired_state_sequence),
  CHECK ((status IN ('succeeded', 'failed') AND terminal_at IS NOT NULL) OR status NOT IN ('succeeded', 'failed'))
)`;

const createProviderRateStateTable = `CREATE TABLE IF NOT EXISTS channel_provider_rate_state (
  provider_key text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  adaptive_divisor integer NOT NULL DEFAULT 1 CHECK (adaptive_divisor BETWEEN 1 AND 64),
  throttled_until timestamptz NULL,
  consecutive_successes integer NOT NULL DEFAULT 0 CHECK (consecutive_successes >= 0),
  last_rate_limit_at timestamptz NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  PRIMARY KEY (provider_key, environment)
)`;

const createReservationSettlementsTable = `CREATE TABLE IF NOT EXISTS channel_outbound_reservation_settlements (
  reservation_id text PRIMARY KEY,
  claimant jsonb NOT NULL,
  outcomes jsonb NOT NULL,
  run_settlement jsonb NULL,
  settled_at timestamptz NOT NULL
)`;

const createOutboundLanesTable = `CREATE TABLE IF NOT EXISTS channel_outbound_lanes (
  connection_id text NOT NULL,
  channel_listing_id text NOT NULL,
  generation bigint NOT NULL DEFAULT 1 CHECK (generation >= 1),
  blocked_operation_id text NULL,
  blocked_reason text NULL,
  blocked_at timestamptz NULL,
  cleared_at timestamptz NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  PRIMARY KEY (connection_id, channel_listing_id),
  CHECK (
    (blocked_operation_id IS NULL AND blocked_reason IS NULL AND blocked_at IS NULL)
    OR (blocked_operation_id IS NOT NULL AND blocked_reason IS NOT NULL AND blocked_at IS NOT NULL)
  )
)`;

const createOutboundIndexes = [
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_outbound_operations_source_event_uidx
  ON channel_outbound_operations (source_event_id) WHERE operation_origin = 'desired-state'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_outbound_operations_one_pending_per_lane_uidx
  ON channel_outbound_operations (connection_id, channel_listing_id)
  WHERE status = 'pending' AND operation_origin = 'desired-state'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_outbound_operations_one_inflight_per_lane_uidx
  ON channel_outbound_operations (connection_id, channel_listing_id)
  WHERE status = 'in-flight'`,
  `CREATE INDEX IF NOT EXISTS channel_outbound_operations_claim_idx
  ON channel_outbound_operations (next_attempt_at, enqueued_at, operation_id)
  WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS channel_outbound_operations_connection_claim_idx
  ON channel_outbound_operations (connection_id, enqueued_at, operation_id)
  WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS channel_outbound_operations_connection_log_idx
  ON channel_outbound_operations (connection_id, enqueued_at DESC, operation_id DESC)`,
  `CREATE INDEX IF NOT EXISTS channel_outbound_operations_expiry_idx
  ON channel_outbound_operations (claimed_until, reservation_id)
  WHERE status = 'in-flight' AND claimant_kind IN ('connector', 'manual')`,
  `CREATE INDEX IF NOT EXISTS channel_outbound_operations_inline_expiry_idx
  ON channel_outbound_operations (claimed_until, operation_id)
  WHERE status = 'in-flight' AND claimant_kind = 'inline'`,
] as const;

const pendingLaneOrderIndexDefinition = `channel_outbound_operations_pending_lane_order_idx
  ON channel_outbound_operations (connection_id, channel_listing_id, enqueued_at,
    (CASE operation_origin WHEN 'reconciliation-repair' THEN 1 ELSE 0 END), operation_id)
  WHERE status = 'pending'`;
const createPendingLaneOrderIndex = `CREATE INDEX IF NOT EXISTS ${pendingLaneOrderIndexDefinition}`;

const blockedLaneIndexDefinition = `channel_outbound_lanes_blocked_idx
  ON channel_outbound_lanes (connection_id, blocked_at) WHERE blocked_operation_id IS NOT NULL`;
const createBlockedLaneIndex = `CREATE INDEX IF NOT EXISTS ${blockedLaneIndexDefinition}`;

const unconfirmedOperationIndexDefinition = `channel_outbound_operations_unconfirmed_idx
  ON channel_outbound_operations (connection_id, channel_listing_id, source_desired_state_sequence)
  WHERE status = 'failed' AND terminal_reason = 'outcome-unknown'`;
const createUnconfirmedOperationIndex = `CREATE INDEX IF NOT EXISTS ${unconfirmedOperationIndexDefinition}`;

const addOperationOriginColumn = `ALTER TABLE channel_outbound_operations
       ADD COLUMN IF NOT EXISTS operation_origin text NOT NULL DEFAULT 'desired-state'`;

// Connection-subject pulls share the reservation, lease, claim generation, settlement receipt and expiry
// engine, but live in their own table so they can never enter listing lanes, supersession or Link writers.
const createOrderPullOperationsTable = `CREATE TABLE IF NOT EXISTS channel_order_pull_operations (
  operation_id text PRIMARY KEY CHECK (operation_id ~ '^cop_[a-f0-9]{40}$'),
  connection_id text NOT NULL,
  operation_kind text NOT NULL CHECK (operation_kind = 'tcgplayer-order-pull'),
  pull_id text NOT NULL UNIQUE CHECK (pull_id ~ '^copl_[a-f0-9]{40}$'),
  schedule_generation bigint NOT NULL CHECK (schedule_generation >= 1),
  payload jsonb NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('pending', 'in-flight', 'succeeded', 'failed')),
  revision bigint NOT NULL CHECK (revision >= 1),
  attempt_id text NULL,
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  claimant_kind text NULL CHECK (claimant_kind IS NULL OR claimant_kind = 'connector'),
  claim_owner_id text NULL,
  reservation_id text NULL,
  claimed_until timestamptz NULL,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  outcome jsonb NULL,
  enqueued_at timestamptz NOT NULL,
  first_claimed_at timestamptz NULL,
  terminal_at timestamptz NULL,
  UNIQUE (connection_id, schedule_generation),
  CHECK (
    status <> 'in-flight'
    OR (attempt_id IS NOT NULL AND claimant_kind IS NOT NULL AND claim_owner_id IS NOT NULL
        AND reservation_id IS NOT NULL AND claimed_until IS NOT NULL)
  ),
  CHECK ((status IN ('succeeded', 'failed')) = (terminal_at IS NOT NULL AND outcome IS NOT NULL))
)`;

const createOrderPullSchedulesTable = `CREATE TABLE IF NOT EXISTS channel_order_pull_schedules (
  connection_id text PRIMARY KEY,
  generation bigint NOT NULL CHECK (generation >= 1),
  next_due_at timestamptz NOT NULL,
  last_scheduled_at timestamptz NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 1),
  updated_at timestamptz NOT NULL,
  CHECK (next_due_at > last_scheduled_at)
)`;

const createOrderPullIndexes = [
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_order_pull_operations_one_live_uidx
  ON channel_order_pull_operations (connection_id) WHERE status IN ('pending', 'in-flight')`,
  `CREATE INDEX IF NOT EXISTS channel_order_pull_operations_reservation_idx
  ON channel_order_pull_operations (reservation_id, operation_id) WHERE status = 'in-flight'`,
  `CREATE INDEX IF NOT EXISTS channel_order_pull_operations_expiry_idx
  ON channel_order_pull_operations (claimed_until, operation_id) WHERE status = 'in-flight'`,
  `CREATE INDEX IF NOT EXISTS channel_order_pull_schedules_due_idx
  ON channel_order_pull_schedules (next_due_at, connection_id)`,
] as const;

const addStagedHoldCount = `ALTER TABLE channel_outbound_operations
  ADD COLUMN IF NOT EXISTS staged_hold_count integer NOT NULL DEFAULT 0`;
// When the current staged hold was reported, and the row revision the report left. Every writer bumps
// the revision, so a hold re-reported by a writer that does not stamp (an older pod during a rolling
// deploy) leaves a stale revision and is treated as unstamped. NULL for holds from before these columns.
const addStagedHoldAt = `ALTER TABLE channel_outbound_operations
  ADD COLUMN IF NOT EXISTS staged_hold_at timestamptz,
  ADD COLUMN IF NOT EXISTS staged_hold_revision bigint`;

// While quantities may not go up on TCGplayer, a connector is sent a change's price at the quantity TCGplayer shows.
// `payload` stays the change wanted; `sent_*` is what this claim generation was sent instead. `shown_*` is what an
// extension read there when its run was refused for a raise. `no_raise_claim_generation` is the claim that was handed
// out while orders on TCGplayer were still to be read: its upload may not raise the quantity, whatever is known by then.
const addSentPayload = `ALTER TABLE channel_outbound_operations
  ADD COLUMN IF NOT EXISTS sent_payload jsonb,
  ADD COLUMN IF NOT EXISTS sent_payload_digest text,
  ADD COLUMN IF NOT EXISTS sent_claim_generation bigint,
  ADD COLUMN IF NOT EXISTS no_raise_claim_generation bigint,
  ADD COLUMN IF NOT EXISTS shown_quantity integer,
  ADD COLUMN IF NOT EXISTS shown_price_amount_minor bigint,
  ADD COLUMN IF NOT EXISTS shown_at timestamptz`;
// A change that needed no upload because TCGplayer already showed it: the Live export that showed it, when that was
// taken and the TCGplayer listing it showed.
const addInPlaceEvidence = `ALTER TABLE channel_outbound_operations
  ADD COLUMN IF NOT EXISTS in_place_snapshot_id text,
  ADD COLUMN IF NOT EXISTS in_place_external_listing_id text,
  ADD COLUMN IF NOT EXISTS in_place_at timestamptz`;
const inPlaceIndexDefinition = `channel_outbound_operations_in_place_idx
  ON channel_outbound_operations (connection_id,channel_listing_id,in_place_at DESC) WHERE in_place_at IS NOT NULL`;

export const outboundSyncSchemaSql = `
${createOutboundOperationsTable};
${addOperationOriginColumn};
${addStagedHoldCount};
${addStagedHoldAt};
${addSentPayload};
${addInPlaceEvidence};
${createReservationSettlementsTable};
${createProviderRateStateTable};
${createOutboundLanesTable};
${createOutboundIndexes.map((statement) => `${statement};`).join("\n")}
${createPendingLaneOrderIndex};
${createBlockedLaneIndex};
${createUnconfirmedOperationIndex};
CREATE INDEX IF NOT EXISTS ${inPlaceIndexDefinition};
${createOrderPullOperationsTable};
${createOrderPullSchedulesTable};
${createOrderPullIndexes.map((statement) => `${statement};`).join("\n")}
${orderPullProgressSchemaStatements.map((statement) => `${statement};`).join("\n")}
${liveExportSchemaStatements.map((statement) => `${statement};`).join("\n")}
${readyToShipCanarySchema.map((statement) => `${statement};`).join("\n")}
${trackingWriteBackSchemaStatements.map((statement) => `${statement};`).join("\n")}
`;

export const outboundSyncSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20260907_channels_outbound_sync",
    description: "Create durable latest-state outbound operations, lane isolation, and provider rate state.",
    statements: [
      createOutboundOperationsTable,
      createProviderRateStateTable,
      createOutboundLanesTable,
      ...createOutboundIndexes,
    ],
  },
  {
    migrationId: "20260910_channels_outbound_reservation_settlements",
    description: "Create durable claimed-reservation settlement receipts.",
    statements: [createReservationSettlementsTable],
  },
  {
    migrationId: "20260912_channels_reconciliation_repair_origin",
    description:
      "Give reconciliation repairs a distinct durable queue identity without weakening desired-event idempotency.",
    statements: [
      "SET LOCAL lock_timeout = '5s'",
      addOperationOriginColumn,
      `DO $migration$
       BEGIN
         IF NOT EXISTS (
           SELECT 1
           FROM pg_constraint
           WHERE conname = 'channel_outbound_operations_operation_origin_check'
             AND conrelid = 'channel_outbound_operations'::regclass
         ) THEN
           ALTER TABLE channel_outbound_operations
             ADD CONSTRAINT channel_outbound_operations_operation_origin_check
             CHECK (operation_origin IN ('desired-state', 'repush', 'reconciliation-repair')) NOT VALID;
         END IF;
       END
       $migration$`,
      `ALTER TABLE channel_outbound_operations
       VALIDATE CONSTRAINT channel_outbound_operations_operation_origin_check`,
      "DROP INDEX CONCURRENTLY IF EXISTS channel_outbound_operations_source_event_uidx",
      "DROP INDEX CONCURRENTLY IF EXISTS channel_outbound_operations_one_pending_per_lane_uidx",
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS channel_outbound_operations_source_event_uidx
       ON channel_outbound_operations (source_event_id) WHERE operation_origin = 'desired-state'`,
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS channel_outbound_operations_one_pending_per_lane_uidx
       ON channel_outbound_operations (connection_id, channel_listing_id)
       WHERE status = 'pending' AND operation_origin = 'desired-state'`,
    ],
  },
  {
    migrationId: "20260912_channels_outbound_pending_lane_order",
    description: "Index pending operations across every origin in their per-lane execution order.",
    statements: [`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${pendingLaneOrderIndexDefinition}`],
  },
  {
    migrationId: "20261008_channels_order_pull_producer",
    description:
      "Create connection-subject TCGplayer order-pull operations and their per-connection due schedule without touching listing operations.",
    statements: [createOrderPullOperationsTable, createOrderPullSchedulesTable, ...createOrderPullIndexes],
  },
  {
    migrationId: "20261009_channels_order_pull_progress",
    description: "Retain bounded discovery checkpoints and atomic successor progress in the existing pull coordinator.",
    statements: orderPullProgressSchemaStatements,
  },
  {
    migrationId: "20261010_channels_live_export_producer",
    description: "Create connection-scoped live-export operations and boundary-anchored schedules.",
    statements: liveExportSchemaStatements,
  },
  {
    migrationId: "20261119_channels_ready_to_ship_canary",
    description: "Retain one-shot sealed-page claim fences and admitted sale membership.",
    statements: readyToShipCanarySchema,
  },
  {
    migrationId: "20261214_channels_staged_hold_count",
    description: "Track consecutive seller connector holds separately from publication attempts.",
    statements: ["SET LOCAL lock_timeout = '5s'", addStagedHoldCount],
  },
  {
    migrationId: "20261216_channels_staged_hold_at",
    description:
      "Record when each seller connector hold was reported and at which row revision, so only newer sign-in evidence releases it.",
    statements: ["SET LOCAL lock_timeout = '5s'", addStagedHoldAt],
  },
  {
    migrationId: "20261217_channels_tracking_writeback_operations",
    description: "Create capability-gated connection-subject tracking write-back operations.",
    statements: trackingWriteBackSchemaStatements,
  },
  {
    migrationId: "20261223_channels_outbound_blocked_lanes",
    description:
      "Index stopped listings and the changes nobody could confirm, which every live-export pass and seller status read looks up.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${blockedLaneIndexDefinition}`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${unconfirmedOperationIndexDefinition}`,
    ],
  },
  {
    migrationId: "20261231_channels_outbound_sent_payload",
    description: "Keep what a connector was sent while a listing's higher quantity waits, and what TCGplayer showed.",
    statements: ["SET LOCAL lock_timeout = '5s'", addSentPayload],
  },
  {
    migrationId: "20270102_channels_outbound_in_place",
    description: "Keep which Live export already showed a change, for a listing that needed no upload.",
    statements: ["SET LOCAL lock_timeout = '5s'", addInPlaceEvidence],
  },
  {
    migrationId: "20270102_channels_outbound_in_place_index",
    description: "Index the listings found in place, which every comparison with TCGplayer reads.",
    statements: [`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${inPlaceIndexDefinition}`],
  },
];
