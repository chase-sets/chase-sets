//! The incumbent's statements in `api/runtime.ts`, byte for byte, with the
//! operation columns of `api/store.ts` written out where it interpolates them.
#![allow(dead_code)]

/// `outboundOperationSqlColumns`.
pub const COLUMNS: &str = r#"operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
  listing_revision, source_desired_state_sequence, payload, payload_digest, status, revision,
  attempt_id, claim_generation, claimant_kind, claim_owner_id, reservation_id, claimed_until,
  attempt_count, next_attempt_at, last_rejection_code, terminal_reason, link_write_state,
  source_event_id, source_stream_id, source_stream_version, source_global_position,
  source_desired_state_hash, source_occurred_at, enqueued_at, first_claimed_at, terminal_at"#;
/// `qualifiedOperationColumns()`.
pub const QUALIFIED: &str = r#"operation.operation_id, operation.connection_id, operation.channel_listing_id, operation.listing_id, operation.operation_kind, operation.operation_origin, operation.listing_revision, operation.source_desired_state_sequence, operation.payload, operation.payload_digest, operation.status, operation.revision, operation.attempt_id, operation.claim_generation, operation.claimant_kind, operation.claim_owner_id, operation.reservation_id, operation.claimed_until, operation.attempt_count, operation.next_attempt_at, operation.last_rejection_code, operation.terminal_reason, operation.link_write_state, operation.source_event_id, operation.source_stream_id, operation.source_stream_version, operation.source_global_position, operation.source_desired_state_hash, operation.source_occurred_at, operation.enqueued_at, operation.first_claimed_at, operation.terminal_at"#;
/// `qualifiedColumns("operation")` of `api/tracking-writeback.ts`.
pub const WRITE_BACK_COLUMNS: &str = "operation.operation_id,operation.connection_id,operation.tenant_id,operation.seller_account_id,operation.package_id,operation.record_id,operation.external_order_reference,operation.operation_kind,operation.payload,operation.payload_digest,operation.status,operation.revision,operation.attempt_id,operation.claim_generation,operation.claimant_kind,operation.claim_owner_id,operation.reservation_id,operation.claimed_until,operation.outcome,operation.enqueued_at";
/// `recoverExpiredOrderPulls`: order pulls whose claim ran out, pending again.
pub const ORDER_PULLS_EXPIRED: &str = r#"UPDATE channel_order_pull_operations AS operation
     SET status = 'pending', revision = operation.revision + 1, attempt_id = NULL, claimant_kind = NULL,
         claim_owner_id = NULL, reservation_id = NULL, claimed_until = NULL
     FROM (
       SELECT operation_id FROM channel_order_pull_operations
       WHERE status = 'in-flight' AND claimed_until <= $1
       ORDER BY claimed_until, operation_id
       LIMIT 100
       FOR UPDATE SKIP LOCKED
     ) AS expired
     WHERE operation.operation_id = expired.operation_id AND operation.status = 'in-flight'"#;
/// `recoverExpiredLiveExports`: Live exports whose claim ran out, pending again.
pub const LIVE_EXPORTS_EXPIRED: &str = r#"UPDATE channel_live_export_operations AS operation
    SET status = 'pending', revision = operation.revision + 1, attempt_id = NULL, claimant_kind = NULL,
        claim_owner_id = NULL, reservation_id = NULL, claimed_until = NULL
    FROM (SELECT operation_id, revision, claim_generation FROM channel_live_export_operations
      WHERE status = 'in-flight' AND claimed_until <= $1 ORDER BY claimed_until, operation_id
      LIMIT 100 FOR UPDATE SKIP LOCKED) AS expired
    WHERE operation.operation_id = expired.operation_id AND operation.status = 'in-flight'
      AND operation.revision = expired.revision AND operation.claim_generation = expired.claim_generation"#;
/// `scheduleDueLiveExports`: the connections whose Live inventory is to be read.
pub const LIVE_EXPORTS_DUE: &str = r#"SELECT connection.connection_id FROM channel_connections AS connection
     JOIN channel_connector_pairings AS pairing ON pairing.connection_id = connection.connection_id AND pairing.state = 'paired'
     LEFT JOIN channel_live_export_schedules AS schedule ON schedule.connection_id = connection.connection_id
     WHERE connection.status = 'active' AND connection.provider_key = 'tcgplayer'
       AND ($3::text IS NULL OR connection.connection_id > $3)
       AND (schedule.connection_id IS NULL OR (schedule.next_due_at <= $1 AND schedule.last_scheduled_at <= $2)
         OR ((EXISTS (SELECT 1 FROM channel_outbound_lanes AS waiting
      WHERE waiting.connection_id = connection.connection_id AND waiting.blocked_operation_id IS NOT NULL
        AND waiting.blocked_reason = 'outcome-unknown'
        AND waiting.blocked_at <= $1::timestamptz - interval '300 seconds'
        AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS newer
          WHERE newer.connection_id = waiting.connection_id AND newer.status <> 'failed'
            AND newer.enqueued_at >= waiting.blocked_at + interval '300 seconds'))
    OR EXISTS (SELECT 1 FROM channel_outbound_operations AS held
      JOIN channel_sync_run_rows AS moved ON moved.channel_listing_id = held.channel_listing_id
        AND moved.member_kind <> 'refused'
      JOIN channel_sync_runs AS run ON run.run_id = moved.run_id AND run.connection_id = held.connection_id
        AND run.move_attempted_at IS NOT NULL
      WHERE held.connection_id = connection.connection_id AND held.status = 'pending'
        AND held.last_rejection_code = 'staged-liveSnapshot'
        AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS newer
          WHERE newer.connection_id = held.connection_id AND newer.status <> 'failed'
            AND newer.enqueued_at >= run.move_attempted_at)))
    AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS recent
      WHERE recent.connection_id = connection.connection_id
        AND recent.enqueued_at > $1::timestamptz - interval '1800 seconds')))
       AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS live
         WHERE live.connection_id = connection.connection_id AND live.status IN ('pending', 'in-flight'))
     ORDER BY connection.connection_id LIMIT $4"#;
/// `scheduleConnection`: the connection, locked against an end.
pub const LIVE_EXPORT_CONNECTION: &str = r#"SELECT connection_id, provider_key, environment, status FROM channel_connections WHERE connection_id = $1 FOR SHARE"#;
/// `scheduleConnection`: the paired extension.
pub const LIVE_EXPORT_PAIRING: &str = r#"SELECT pairing_id FROM channel_connector_pairings
    WHERE connection_id = $1 AND state = 'paired' FOR SHARE"#;
/// `scheduleConnection`: the connection's schedule, locked.
pub const LIVE_EXPORT_SCHEDULE: &str = r#"SELECT generation, next_due_at, last_scheduled_at, revision
    FROM channel_live_export_schedules WHERE connection_id = $1 FOR UPDATE"#;
/// `liveExportWantedSql` of one connection.
pub const LIVE_EXPORT_WANTED: &str = r#"SELECT ((EXISTS (SELECT 1 FROM channel_outbound_lanes AS waiting
      WHERE waiting.connection_id = $1::text AND waiting.blocked_operation_id IS NOT NULL
        AND waiting.blocked_reason = 'outcome-unknown'
        AND waiting.blocked_at <= $2::timestamptz - interval '300 seconds'
        AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS newer
          WHERE newer.connection_id = waiting.connection_id AND newer.status <> 'failed'
            AND newer.enqueued_at >= waiting.blocked_at + interval '300 seconds'))
    OR EXISTS (SELECT 1 FROM channel_outbound_operations AS held
      JOIN channel_sync_run_rows AS moved ON moved.channel_listing_id = held.channel_listing_id
        AND moved.member_kind <> 'refused'
      JOIN channel_sync_runs AS run ON run.run_id = moved.run_id AND run.connection_id = held.connection_id
        AND run.move_attempted_at IS NOT NULL
      WHERE held.connection_id = $1::text AND held.status = 'pending'
        AND held.last_rejection_code = 'staged-liveSnapshot'
        AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS newer
          WHERE newer.connection_id = held.connection_id AND newer.status <> 'failed'
            AND newer.enqueued_at >= run.move_attempted_at)))
    AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS recent
      WHERE recent.connection_id = $1::text
        AND recent.enqueued_at > $2::timestamptz - interval '1800 seconds')) AS wanted"#;
/// `scheduleConnection`: an export already asked for.
pub const LIVE_EXPORT_LIVE: &str = r#"SELECT operation_id FROM channel_live_export_operations
    WHERE connection_id = $1 AND status IN ('pending', 'in-flight') FOR UPDATE"#;
/// `scheduleConnection`: the schedule's next time.
pub const LIVE_EXPORT_ADVANCE: &str = r#"UPDATE channel_live_export_schedules
        SET generation = $2, next_due_at = $3, last_scheduled_at = $4, revision = revision + 1, updated_at = $5
        WHERE connection_id = $1 AND revision = $6 AND generation = $7 RETURNING connection_id"#;
/// `scheduleConnection`: a connection's first schedule.
pub const LIVE_EXPORT_ENROL: &str = r#"INSERT INTO channel_live_export_schedules
        (connection_id, generation, next_due_at, last_scheduled_at, revision, updated_at)
        VALUES ($1, $2, $3, $4, 1, $5) ON CONFLICT (connection_id) DO NOTHING RETURNING connection_id"#;
/// `scheduleConnection`: the export, for the extension to take.
pub const LIVE_EXPORT_INSERT: &str = r#"INSERT INTO channel_live_export_operations
    (operation_id, connection_id, operation_kind, export_id, schedule_generation, payload, payload_digest, status, revision, enqueued_at)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'pending', 1, $8)"#;
/// `recoverExpiredTrackingWriteBacks`: write-backs whose claim ran out, which end unknown.
pub const WRITE_BACKS_EXPIRED: &str = r#"UPDATE channel_tracking_writeback_operations AS operation
       SET status='failed',revision=operation.revision+1,claimant_kind=NULL,
           claim_owner_id=NULL,reservation_id=NULL,claimed_until=NULL,
           outcome='{"kind":"outcome-unknown","reason":"lease-expired"}'::jsonb,terminal_at=$1
     FROM (SELECT operation_id,revision,claim_generation FROM channel_tracking_writeback_operations
            WHERE status='in-flight' AND claimed_until <= $1 ORDER BY claimed_until,operation_id LIMIT 100 FOR UPDATE SKIP LOCKED) expired
     WHERE operation.operation_id=expired.operation_id AND operation.status='in-flight'
       AND operation.revision=expired.revision AND operation.claim_generation=expired.claim_generation
     RETURNING operation.operation_id,operation.connection_id,operation.tenant_id,operation.seller_account_id,operation.package_id,operation.record_id,operation.external_order_reference,operation.operation_kind,operation.payload,operation.payload_digest,operation.status,operation.revision,operation.attempt_id,operation.claim_generation,operation.claimant_kind,operation.claim_owner_id,operation.reservation_id,operation.claimed_until,operation.outcome,operation.enqueued_at"#;
/// `endWorkOfDisconnectedConnections`: listing work no connection can claim any more.
pub const DISCONNECTED_LISTINGS: &str = r#"UPDATE channel_outbound_operations AS operation
         SET status='failed',revision=operation.revision+1,terminal_reason='connection-disconnected',terminal_at=$1
       FROM (SELECT waiting.operation_id FROM channel_outbound_operations waiting
              JOIN channel_connections connection ON connection.connection_id=waiting.connection_id
                AND connection.status='disconnected'
              WHERE waiting.status='pending'
              ORDER BY waiting.enqueued_at,waiting.operation_id LIMIT 1000 FOR UPDATE OF waiting SKIP LOCKED) ended
       WHERE operation.operation_id=ended.operation_id"#;
/// `endPendingTrackingWriteBacks`: write-backs nobody was handed, of connections that ended.
pub const DISCONNECTED_WRITE_BACKS: &str = r#"UPDATE channel_tracking_writeback_operations AS operation
       SET status='failed',revision=operation.revision+1,
           outcome='{"kind":"rejected","reason":"not-connected"}'::jsonb,terminal_at=$1
     FROM (SELECT waiting.operation_id FROM channel_tracking_writeback_operations waiting
            JOIN channel_connections connection ON connection.connection_id=waiting.connection_id
              AND connection.status='disconnected'
            WHERE waiting.status='pending'
            ORDER BY waiting.enqueued_at,waiting.operation_id LIMIT 100 FOR UPDATE OF waiting SKIP LOCKED) ended
     WHERE operation.operation_id=ended.operation_id
     RETURNING operation.operation_id,operation.connection_id,operation.tenant_id,operation.seller_account_id,operation.package_id,operation.record_id,operation.external_order_reference,operation.operation_kind,operation.payload,operation.payload_digest,operation.status,operation.revision,operation.attempt_id,operation.claim_generation,operation.claimant_kind,operation.claim_owner_id,operation.reservation_id,operation.claimed_until,operation.outcome,operation.enqueued_at"#;
/// `expireReadyToShipCanaries`.
pub const CANARIES_EXPIRED: &str = r#"UPDATE channel_ready_to_ship_canaries SET state='expired', handoff=NULL WHERE page_claim IN (
       SELECT page_claim FROM channel_ready_to_ship_canaries
       WHERE state IN ('armed','claimed') AND expires_at <= $1
       ORDER BY expires_at,page_claim LIMIT 100 FOR UPDATE SKIP LOCKED
     )"#;
/// `recoverExpiredInlineAttempts`: the next inline claim whose time ran out, but for those that
/// failed in this pass. It ends as `outcome-unknown`.
pub const INLINE_EXPIRED: &str = r#"SELECT operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
  listing_revision, source_desired_state_sequence, payload, payload_digest, status, revision,
  attempt_id, claim_generation, claimant_kind, claim_owner_id, reservation_id, claimed_until,
  attempt_count, next_attempt_at, last_rejection_code, terminal_reason, link_write_state,
  source_event_id, source_stream_id, source_stream_version, source_global_position,
  source_desired_state_hash, source_occurred_at, enqueued_at, first_claimed_at, terminal_at
           FROM channel_outbound_operations
           WHERE status = 'in-flight' AND claimant_kind = 'inline' AND claimed_until <= $1
             AND operation_id <> ALL($2::text[])
           ORDER BY claimed_until, operation_id
           LIMIT 1
           FOR UPDATE SKIP LOCKED"#;
/// `recoverExpiredReservationsWithBoundRuns`: the expired connector and manual claims.
pub const BOUND_CANDIDATES: &str = r#"SELECT reservation_id
       FROM channel_outbound_operations
       WHERE status = 'in-flight' AND claimant_kind IN ('connector', 'manual')
         AND claimed_until <= $1 AND reservation_id IS NOT NULL
       ORDER BY claimed_until, operation_id
       LIMIT 100
       FOR UPDATE SKIP LOCKED"#;
/// The in-flight members of one reservation, locked in id order.
pub const RESERVATION_MEMBERS: &str = r#"SELECT operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
  listing_revision, source_desired_state_sequence, payload, payload_digest, status, revision,
  attempt_id, claim_generation, claimant_kind, claim_owner_id, reservation_id, claimed_until,
  attempt_count, next_attempt_at, last_rejection_code, terminal_reason, link_write_state,
  source_event_id, source_stream_id, source_stream_version, source_global_position,
  source_desired_state_hash, source_occurred_at, enqueued_at, first_claimed_at, terminal_at
         FROM channel_outbound_operations
         WHERE reservation_id = $1 AND status = 'in-flight'
         ORDER BY operation_id
         FOR UPDATE"#;
/// What `mapRun` reads that an expiry needs of the reservation's run, locked.
pub const BOUND_RUN: &str = "SELECT run_id,revision,reservation_id,claimant_kind,claimant_id,lease_expires_at,state,basis_kind,
       upload_attempted_at,move_attempted_at,live_readback,member_count,member_digest
     FROM channel_sync_runs WHERE reservation_id=$1 FOR UPDATE";
/// The same before anything is locked, whose members never change.
pub const RUN_TO_END: &str = "SELECT run_id,revision,reservation_id,claimant_kind,claimant_id,lease_expires_at,state,basis_kind,
       upload_attempted_at,move_attempted_at,live_readback,member_count,member_digest
     FROM channel_sync_runs WHERE reservation_id=$1";
/// `reportClaimedOperationOutcomes`: how the reservation ended, if it has.
pub const SETTLED: &str = r#"SELECT claimant,outcomes,run_settlement FROM channel_outbound_reservation_settlements
           WHERE reservation_id=$1 FOR UPDATE"#;
/// `reportClaimedOperationOutcomes`: the in-flight members, and which of them went out below
/// the quantity that is wanted.
pub const REPORTED_MEMBERS: &str = r#"SELECT operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
  listing_revision, source_desired_state_sequence, payload, payload_digest, status, revision,
  attempt_id, claim_generation, claimant_kind, claim_owner_id, reservation_id, claimed_until,
  attempt_count, next_attempt_at, last_rejection_code, terminal_reason, link_write_state,
  source_event_id, source_stream_id, source_stream_version, source_global_position,
  source_desired_state_hash, source_occurred_at, enqueued_at, first_claimed_at, terminal_at, staged_hold_count,
             COALESCE(sent_claim_generation = claim_generation, false) AS raise_waits
           FROM channel_outbound_operations
           WHERE reservation_id = $1 AND status = 'in-flight'
           ORDER BY operation_id
           FOR UPDATE"#;
/// Whether the reservation holds work that no run is made of.
pub const REPORTED_OTHERS: &str = "SELECT EXISTS (SELECT 1 FROM channel_order_pull_operations WHERE reservation_id=$1 AND status='in-flight')
       OR EXISTS (SELECT 1 FROM channel_live_export_operations WHERE reservation_id=$1 AND status='in-flight')
       OR EXISTS (SELECT 1 FROM channel_tracking_writeback_operations WHERE reservation_id=$1 AND status='in-flight') AS held";
/// `keepWaitingRaise`: the price is out, and the higher quantity still waits.
pub const RAISE_WAITS: &str = r#"UPDATE channel_outbound_operations AS operation
     SET status='pending',revision=revision+1,attempt_id=NULL,claimant_kind=NULL,claim_owner_id=NULL,
         reservation_id=NULL,claimed_until=NULL,next_attempt_at=$5,last_rejection_code=$6,staged_hold_count=0,
         shown_quantity=(sent_payload#>>'{draft,quantity}')::integer,
         shown_price_amount_minor=(sent_payload#>>'{draft,price,amountMinor}')::bigint,shown_at=$5
     WHERE operation_id=$1 AND status='in-flight' AND revision=$2 AND attempt_id=$3 AND claim_generation=$4
       AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations AS newer
         WHERE newer.connection_id=operation.connection_id AND newer.channel_listing_id=operation.channel_listing_id
           AND newer.status='pending')"#;
/// `readRunOriginContext`: who began the run.
pub const RUN_ORIGIN: &str = r#"SELECT event.tenant_id,event.performed_by_user_id,event.for_account_id,
            event.trace_id,event.span_id,event.parent_span_id,event.trace_state
     FROM event_store_events AS event
     WHERE event.stream_id=$1
       AND event.event_type IN ('channels.tcgplayer-sync-run.composed','channels.tcgplayer-sync-run.connector-bound')
     ORDER BY event.stream_version
     LIMIT 1"#;
/// `recoverUnboundExpiredMember`: a newer pending desire of the same listing.
pub const UNBOUND_NEWER: &str = r#"SELECT operation_id FROM channel_outbound_operations
     WHERE connection_id = $1 AND channel_listing_id = $2 AND status = 'pending'
       AND source_desired_state_sequence > $3
     LIMIT 1 FOR UPDATE"#;
/// `recoverUnboundExpiredMember`: an expired member a newer desire replaces.
pub const UNBOUND_DELETE: &str = r#"DELETE FROM channel_outbound_operations
         WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2
           AND attempt_id = $3 AND claim_generation = $4 AND reservation_id = $5
           AND source_desired_state_sequence = $6"#;
/// `recoverUnboundExpiredMember`: an expired member pending again at once.
pub const UNBOUND_PENDING: &str = r#"UPDATE channel_outbound_operations
         SET status = 'pending', revision = revision + 1, attempt_id = NULL,
             claimant_kind = NULL, claim_owner_id = NULL, reservation_id = NULL,
             claimed_until = NULL, next_attempt_at = $7
         WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2
           AND attempt_id = $3 AND claim_generation = $4 AND reservation_id = $5
           AND source_desired_state_sequence = $6"#;
/// `claimNextInlineBatch`: each active connection's due listings, least loaded first.
pub const CANDIDATES: &str = r#"WITH connection_load AS MATERIALIZED (
         SELECT active.connection_id, count(*)::integer AS active_claims
         FROM channel_outbound_operations AS active
         WHERE active.status = 'in-flight'
         GROUP BY active.connection_id
       ), candidate_ids AS MATERIALIZED (
         SELECT candidate.operation_id, COALESCE(connection_load.active_claims, 0) AS active_claims,
                candidate.enqueued_at
         FROM channel_connections AS eligible
         LEFT JOIN connection_load ON connection_load.connection_id = eligible.connection_id
         CROSS JOIN LATERAL (
           SELECT pending.operation_id, pending.enqueued_at
           FROM channel_outbound_operations AS pending
           JOIN channel_outbound_lanes AS pending_lane
             ON pending_lane.connection_id = pending.connection_id
            AND pending_lane.channel_listing_id = pending.channel_listing_id
           WHERE pending.connection_id = eligible.connection_id
             AND pending.status = 'pending' AND pending.next_attempt_at <= $1
             AND pending_lane.blocked_operation_id IS NULL
             AND pending.operation_id = (
               SELECT earliest.operation_id FROM channel_outbound_operations AS earliest
               WHERE earliest.connection_id=pending.connection_id
                 AND earliest.channel_listing_id=pending.channel_listing_id
                 AND earliest.status='pending'
               ORDER BY earliest.enqueued_at,
                        CASE earliest.operation_origin WHEN 'reconciliation-repair' THEN 1 ELSE 0 END,
                        earliest.operation_id
               LIMIT 1
             )
             AND NOT EXISTS (
               SELECT 1 FROM channel_outbound_operations AS sibling
               WHERE sibling.connection_id = pending.connection_id
                 AND sibling.channel_listing_id = pending.channel_listing_id
                 AND sibling.status = 'in-flight'
             )
           ORDER BY pending.enqueued_at, pending.operation_id
           LIMIT 64
         ) AS candidate
         WHERE eligible.status = 'active'
         ORDER BY active_claims, candidate.enqueued_at, candidate.operation_id
         LIMIT 4096
       )
       SELECT operation.operation_id, operation.connection_id, operation.channel_listing_id, operation.listing_id, operation.operation_kind, operation.operation_origin, operation.listing_revision, operation.source_desired_state_sequence, operation.payload, operation.payload_digest, operation.status, operation.revision, operation.attempt_id, operation.claim_generation, operation.claimant_kind, operation.claim_owner_id, operation.reservation_id, operation.claimed_until, operation.attempt_count, operation.next_attempt_at, operation.last_rejection_code, operation.terminal_reason, operation.link_write_state, operation.source_event_id, operation.source_stream_id, operation.source_stream_version, operation.source_global_position, operation.source_desired_state_hash, operation.source_occurred_at, operation.enqueued_at, operation.first_claimed_at, operation.terminal_at, connection.provider_key, connection.environment,
              connection.status AS connection_status
       FROM candidate_ids AS candidate
       JOIN channel_outbound_operations AS operation ON operation.operation_id = candidate.operation_id
       JOIN channel_connections AS connection ON connection.connection_id = operation.connection_id
       JOIN channel_outbound_lanes AS lane
         ON lane.connection_id = operation.connection_id
        AND lane.channel_listing_id = operation.channel_listing_id
       WHERE operation.status = 'pending' AND operation.next_attempt_at <= $1
         AND connection.status = 'active' AND lane.blocked_operation_id IS NULL
       ORDER BY candidate.active_claims, candidate.enqueued_at, operation.operation_id
       FOR UPDATE OF operation SKIP LOCKED"#;
/// A connection's inline claims in flight.
pub const ACTIVE_INLINE: &str = r#"SELECT count(*)::integer AS active FROM channel_outbound_operations
           WHERE connection_id = $1 AND status = 'in-flight' AND claimant_kind = 'inline'"#;
/// One operation claimed for an inline attempt.
pub const CLAIM: &str = r#"UPDATE channel_outbound_operations
         SET status = 'in-flight', revision = revision + 1, attempt_id = $2,
             claim_generation = claim_generation + 1, claimant_kind = 'inline',
             claim_owner_id = $3, claimed_until = $4, attempt_count = attempt_count + 1,
             first_claimed_at = COALESCE(first_claimed_at, $5)
         WHERE operation_id = $1 AND status = 'pending' AND revision = $6
         RETURNING operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
  listing_revision, source_desired_state_sequence, payload, payload_digest, status, revision,
  attempt_id, claim_generation, claimant_kind, claim_owner_id, reservation_id, claimed_until,
  attempt_count, next_attempt_at, last_rejection_code, terminal_reason, link_write_state,
  source_event_id, source_stream_id, source_stream_version, source_global_position,
  source_desired_state_hash, source_occurred_at, enqueued_at, first_claimed_at, terminal_at"#;
/// The requests a claim spent of the provider's window.
pub const RATE_REQUESTS: &str = r#"UPDATE channel_provider_rate_state
         SET request_count = request_count + $4, revision = revision + 1
         WHERE provider_key = $1 AND environment = $2 AND revision = $3"#;
/// `lockRateState`: the provider's row, made once.
pub const RATE_ENROL: &str = r#"INSERT INTO channel_provider_rate_state (provider_key, environment, window_started_at)
     VALUES ($1, $2, $3) ON CONFLICT (provider_key, environment) DO NOTHING"#;
/// `lockRateState`: the provider's row, locked.
pub const RATE_LOCK: &str = r#"SELECT provider_key, environment, window_started_at, request_count, adaptive_divisor,
            throttled_until, consecutive_successes, last_rate_limit_at, revision
     FROM channel_provider_rate_state
     WHERE provider_key = $1 AND environment = $2 FOR UPDATE"#;
/// `lockRateState`: a new window once the last one has passed.
pub const RATE_WINDOW: &str = r#"UPDATE channel_provider_rate_state
       SET window_started_at = $3, request_count = 0, throttled_until = NULL, revision = revision + 1
       WHERE provider_key = $1 AND environment = $2 AND revision = $4
       RETURNING provider_key, environment, window_started_at, request_count, adaptive_divisor,
                 throttled_until, consecutive_successes, last_rate_limit_at, revision"#;
/// `settleInlineOperationBatch`: a refusal tried again after its backoff.
pub const RETRY: &str = r#"UPDATE channel_outbound_operations
           SET status = 'pending', revision = revision + 1, attempt_id = NULL, claimant_kind = NULL,
               claim_owner_id = NULL, claimed_until = NULL, reservation_id = NULL,
               next_attempt_at = $6, last_rejection_code = $5
           WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2
             AND attempt_id = $3 AND claim_generation = $4"#;
/// `endReplacedAttempt`: a refused attempt ends where a newer change to its listing waits.
pub const REPLACED: &str = r#"UPDATE channel_outbound_operations AS operation
     SET status = 'failed', revision = operation.revision + 1, claimed_until = NULL,
         terminal_reason = 'superseded-by-newer-desired-state', last_rejection_code = $5, terminal_at = $6
     WHERE operation.operation_id = $1 AND operation.status = 'in-flight' AND operation.revision = $2
       AND operation.attempt_id = $3 AND operation.claim_generation = $4
       AND EXISTS (
         SELECT 1 FROM channel_outbound_operations AS newer
         WHERE newer.connection_id = operation.connection_id
           AND newer.channel_listing_id = operation.channel_listing_id
           AND newer.status = 'pending'
           AND newer.source_desired_state_sequence > operation.source_desired_state_sequence
       )"#;
/// `settleClaimedMember`: a newer pending desire of an abandoned member's listing.
pub const ABANDONED_NEWER: &str = r#"SELECT operation_id FROM channel_outbound_operations
       WHERE connection_id = $1 AND channel_listing_id = $2 AND status = 'pending'
         AND source_desired_state_sequence > $3
       LIMIT 1 FOR UPDATE"#;
/// `settleClaimedMember`: an abandoned member a newer desire replaces.
pub const ABANDONED_DELETE: &str = r#"DELETE FROM channel_outbound_operations
         WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2
           AND attempt_id = $3 AND claim_generation = $4 AND source_desired_state_sequence = $5"#;
/// `settleClaimedMember`: an abandoned member pending again.
pub const ABANDONED_PENDING: &str = r#"UPDATE channel_outbound_operations
       SET status = 'pending', revision = revision + 1, attempt_id = NULL, claimant_kind = NULL,
           claim_owner_id = NULL, reservation_id = NULL, claimed_until = NULL,
           next_attempt_at = CASE WHEN $9::text IS NULL THEN $6::timestamptz ELSE GREATEST(next_attempt_at, $6::timestamptz) END,
           terminal_reason = NULL, last_rejection_code = COALESCE($7, $9::text),
           staged_hold_count = CASE WHEN $9::text IS NULL THEN $8 ELSE staged_hold_count END
       WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2
         AND attempt_id = $3 AND claim_generation = $4 AND source_desired_state_sequence = $5"#;
/// `readInPlaceEvidence`: the identity of a listing on its channel.
pub const IDENTITY: &str = r#"SELECT external_listing_id FROM channels_channel_listing_links
     WHERE connection_id=$1 AND channel_listing_id=$2"#;
/// `readInPlaceEvidence`: the listing in the newest Live export, where that is recent, its time is known and no run
/// has put, or may have put, something on TCGplayer for the listing since.
pub const IN_PLACE: &str = r#"SELECT live.snapshot_id,live.captured_at,shown.total_quantity,shown.pending_quantity_delta,
       shown.price_amount_minor,shown.currency
     FROM (SELECT snapshot_id,captured_at,captured_at_source FROM channel_inventory_snapshots
           WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='live'
           ORDER BY snapshot_generation DESC LIMIT 1) AS live
     JOIN channel_inventory_snapshot_rows AS shown ON shown.snapshot_id=live.snapshot_id
       AND shown.external_key=$3 AND shown.condition_identity=$4
     WHERE live.captured_at_source IN ('connector-captured','operator-declared')
       AND live.captured_at BETWEEN $5::timestamptz-make_interval(secs=>$6) AND $5::timestamptz+make_interval(secs=>$7)
       AND NOT EXISTS (SELECT 1 FROM channel_sync_run_rows AS member
         JOIN channel_sync_runs AS run ON run.run_id=member.run_id
         WHERE member.channel_listing_id=$2 AND member.member_kind<>'refused' AND run.connection_id=$1
           AND GREATEST(run.upload_attempted_at,run.move_attempted_at)>=live.captured_at-make_interval(secs=>$7))"#;
/// `recordInPlaceEvidence`: the export that showed an ended change in place.
pub const FOUND_IN_PLACE: &str = r#"UPDATE channel_outbound_operations
     SET in_place_snapshot_id=$2,in_place_external_listing_id=$3,in_place_at=$4
     WHERE operation_id=$1"#;
/// `lockOperationAttempts`: the attempts a settlement fences on.
pub const LOCK_ATTEMPTS: &str = r#"SELECT operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
  listing_revision, source_desired_state_sequence, payload, payload_digest, status, revision,
  attempt_id, claim_generation, claimant_kind, claim_owner_id, reservation_id, claimed_until,
  attempt_count, next_attempt_at, last_rejection_code, terminal_reason, link_write_state,
  source_event_id, source_stream_id, source_stream_version, source_global_position,
  source_desired_state_hash, source_occurred_at, enqueued_at, first_claimed_at, terminal_at FROM channel_outbound_operations
     WHERE operation_id = ANY($1::text[]) FOR UPDATE"#;
/// `terminalize`: an attempt's end.
pub const TERMINALIZE: &str = r#"UPDATE channel_outbound_operations
     SET status = $5, revision = revision + 1, terminal_reason = $6,
         last_rejection_code = $7, link_write_state = $8, terminal_at = $9, claimed_until = NULL
     WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2
       AND attempt_id = $3 AND claim_generation = $4"#;
/// `terminalConfigurationBlock`: a pending operation no claim can serve.
pub const CONFIGURATION_BLOCK: &str = r#"UPDATE channel_outbound_operations
     SET status = 'failed', revision = revision + 1, terminal_reason = $3,
         terminal_at = $4, link_write_state = 'pending'
     WHERE operation_id = $1 AND status = 'pending' AND revision = $2"#;
/// `blockLane`: the listing's lane stops at the operation.
pub const BLOCK_LANE: &str = r#"UPDATE channel_outbound_lanes
     SET blocked_operation_id = $3, blocked_reason = $4, blocked_at = $5,
         cleared_at = NULL, revision = revision + 1
     WHERE connection_id = $1 AND channel_listing_id = $2
       AND (blocked_operation_id IS NULL OR blocked_operation_id = $3)"#;
/// `recordRateResult`: the provider said to slow down.
pub const RATE_LIMITED: &str = r#"UPDATE channel_provider_rate_state
       SET adaptive_divisor = LEAST(64, adaptive_divisor * 2), throttled_until = $3,
           consecutive_successes = 0, last_rate_limit_at = $4, revision = revision + 1
       WHERE provider_key = $1 AND environment = $2"#;
/// `recordRateResult`: one success.
pub const RATE_SUCCEEDED: &str = r#"UPDATE channel_provider_rate_state
       SET adaptive_divisor = CASE WHEN consecutive_successes + 1 >= $3 THEN GREATEST(1, adaptive_divisor / 2) ELSE adaptive_divisor END,
           consecutive_successes = CASE WHEN consecutive_successes + 1 >= $3 THEN 0 ELSE consecutive_successes + 1 END,
           revision = revision + 1
       WHERE provider_key = $1 AND environment = $2"#;
/// `writeSettlementReceipt`.
pub const SETTLEMENT_RECEIPT: &str = r#"INSERT INTO channel_outbound_reservation_settlements
       (reservation_id,claimant,outcomes,run_settlement,settled_at)
     VALUES ($1,$2::jsonb,$3::jsonb,$4::jsonb,$5)"#;
/// `lockReservedLiveExports`: the exports of a reservation that are still asked for.
pub const RESERVED_EXPORTS: &str = r#"SELECT operation_id, connection_id, operation_kind, export_id, schedule_generation, payload,
  payload_digest, status, revision, attempt_id, claim_generation, claimant_kind, claim_owner_id,
  reservation_id, claimed_until, outcome, enqueued_at FROM channel_live_export_operations
    WHERE reservation_id = $1 AND status = 'in-flight' ORDER BY operation_id FOR UPDATE"#;
/// `settleLiveExportMember`: every answer ends it.
pub const EXPORT_ENDED: &str = r#"UPDATE channel_live_export_operations
    SET status = $6, revision = revision + 1, outcome = $7::jsonb, terminal_at = $8, claimed_until = NULL
    WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2 AND attempt_id = $3
      AND claim_generation = $4 AND reservation_id = $5"#;
/// `lockReservedTrackingWriteBacks`: its write-backs that are still under way.
pub const RESERVED_WRITE_BACKS: &str = r#"SELECT operation_id,connection_id,tenant_id,seller_account_id,package_id,record_id,external_order_reference,operation_kind,payload,payload_digest,status,
  revision,attempt_id,claim_generation,claimant_kind,claim_owner_id,reservation_id,claimed_until,outcome,enqueued_at FROM channel_tracking_writeback_operations
     WHERE reservation_id=$1 AND status='in-flight' ORDER BY operation_id FOR UPDATE"#;
/// `settleTrackingWriteBack` of one that was not tried: it waits again, behind the others.
pub const WRITE_BACK_RELEASED: &str = r#"UPDATE channel_tracking_writeback_operations
          SET status='pending',revision=revision+1,attempt_id=NULL,claimant_kind=NULL,
              claim_owner_id=NULL,reservation_id=NULL,claimed_until=NULL,outcome=NULL,terminal_at=NULL,
              enqueued_at=GREATEST(enqueued_at,$6::timestamptz)
        WHERE operation_id=$1 AND status='in-flight' AND revision=$2 AND attempt_id=$3
          AND claim_generation=$4 AND reservation_id=$5"#;
/// `settleTrackingWriteBack` of any other.
pub const WRITE_BACK_ENDED: &str = r#"UPDATE channel_tracking_writeback_operations
       SET status=$6,revision=revision+1,outcome=$7::jsonb,terminal_at=$8,claimed_until=NULL
     WHERE operation_id=$1 AND status='in-flight' AND revision=$2 AND attempt_id=$3
       AND claim_generation=$4 AND reservation_id=$5"#;
/// Whether the reservation has an order pull or a run, which no report here ends.
pub const RESERVED_ELSEWHERE: &str = "SELECT EXISTS (SELECT 1 FROM channel_order_pull_operations WHERE reservation_id=$1 AND status='in-flight')
       OR EXISTS (SELECT 1 FROM channel_sync_runs WHERE reservation_id=$1) AS held";
/// `sessionRecoveredDuring`: the extension's sign-in came back while it held the reservation.
pub const SESSION_RECOVERED: &str = r#"SELECT 1 FROM channel_connector_pairings
     WHERE connection_id=$1 AND state='paired' AND $2 = ANY(session_recovered_reservations)"#;
/// When a hold was told of, at the revision it left.
pub const HOLD_STAMPED: &str = "UPDATE channel_outbound_operations SET staged_hold_at = $2, staged_hold_revision = revision WHERE operation_id = $1";
/// Whether the operation may block its lane: nothing else does.
pub const LANE_TAKES: &str = "SELECT 1 FROM channel_outbound_lanes
     WHERE connection_id = $1 AND channel_listing_id = $2
       AND (blocked_operation_id IS NULL OR blocked_operation_id = $3)";
