export const trackingWriteBackSchemaStatements = [
  `CREATE TABLE IF NOT EXISTS channel_tracking_writeback_operations (
    operation_id text PRIMARY KEY CHECK (operation_id ~ '^ctw_[a-f0-9]{40}$'),
    connection_id text NOT NULL,
    tenant_id text NOT NULL,
    seller_account_id text NOT NULL,
    package_id text NOT NULL,
    record_id text NOT NULL,
    external_order_reference text NOT NULL,
    operation_kind text NOT NULL CHECK (operation_kind IN ('tcgplayer-tracking-writeback','tcgplayer-ship-without-tracking')),
    payload jsonb NOT NULL,
    payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
    status text NOT NULL CHECK (status IN ('pending','in-flight','succeeded','failed')),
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
    CHECK (status <> 'in-flight' OR (attempt_id IS NOT NULL AND claimant_kind IS NOT NULL AND claim_owner_id IS NOT NULL AND reservation_id IS NOT NULL AND claimed_until IS NOT NULL)),
    CHECK ((status IN ('succeeded','failed')) = (terminal_at IS NOT NULL AND outcome IS NOT NULL))
  )`,
  // Widen a retained table's original single-kind check once; a no-op on fresh boots and later boots.
  `DO $$ BEGIN
     IF EXISTS (
       SELECT 1 FROM pg_constraint
        WHERE conrelid = to_regclass('channel_tracking_writeback_operations')
          AND conname = 'channel_tracking_writeback_operations_operation_kind_check'
          AND pg_get_constraintdef(oid) NOT LIKE '%tcgplayer-ship-without-tracking%'
     ) THEN
       ALTER TABLE channel_tracking_writeback_operations
         DROP CONSTRAINT channel_tracking_writeback_operations_operation_kind_check,
         ADD CONSTRAINT channel_tracking_writeback_operations_operation_kind_check
           CHECK (operation_kind IN ('tcgplayer-tracking-writeback','tcgplayer-ship-without-tracking'));
     END IF;
   END $$`,
  `DROP INDEX IF EXISTS channel_tracking_writeback_one_live_order_uidx`,
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_tracking_writeback_one_inflight_order_uidx
    ON channel_tracking_writeback_operations (connection_id, external_order_reference)
    WHERE status = 'in-flight'`,
  `CREATE INDEX IF NOT EXISTS channel_tracking_writeback_claim_idx
    ON channel_tracking_writeback_operations (connection_id, enqueued_at, operation_id)
    WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS channel_tracking_writeback_reservation_idx
    ON channel_tracking_writeback_operations (reservation_id, operation_id)
    WHERE status = 'in-flight'`,
  `CREATE INDEX IF NOT EXISTS channel_tracking_writeback_expiry_idx
    ON channel_tracking_writeback_operations (claimed_until, operation_id)
    WHERE status = 'in-flight'`,
] as const;
