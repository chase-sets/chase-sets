//! The statements that the creation of a payment is claimed, tried and ended with, whoever has Stripe create it: the
//! request that recorded it, or the job that finds out what became of it.

/// `lockPaymentCreationClaim`.
pub const HOLD: &str =
    "SELECT operation.provider_name, operation.operation_kind, operation.idempotency_key,
       floor(extract(epoch FROM operation.creation_replay_blocked_at) * 1000)::bigint,
       floor(extract(epoch FROM claim.claim_expires_at) * 1000)::bigint,
       operation.inline_dispatched_at IS NOT NULL
     FROM payments_provider_operations AS operation
     JOIN payments_work_claims AS claim ON claim.entity_id = operation.operation_key
       AND claim.work_kind = 'payment-creation'
     WHERE operation.operation_key = $1 AND operation.payment_id = $2 AND claim.owner_id = $3
       AND claim.claim_expires_at > clock_timestamp()
       AND operation.creation_protocol = 'record-before-send' AND operation.status = 'pending'
     FOR UPDATE OF claim";
/// The saved payment method is still what it was when the payment was asked for, and may
/// still be used (`dispatch`).
pub const USABLE: &str = "SELECT EXISTS (
       SELECT FROM payments_saved_checkout_instruments
       WHERE account_id = $1 AND instrument_id = $2 AND removed_at IS NULL AND readiness = 'ready'
         AND consent_id IS NOT DISTINCT FROM $3 AND agent_grant_id IS NOT DISTINCT FROM $4)
     AND NOT EXISTS (
       SELECT FROM payments_revoked_agent_grants WHERE account_id = $1 AND agent_grant_id = $4)";
/// `blockPaymentCreationReplay`.
pub const BLOCK: &str = "UPDATE payments_provider_operations SET creation_replay_blocked_at = clock_timestamp()
     WHERE operation_key = $1 AND payment_id = $2 AND idempotency_key = $3
       AND creation_protocol = 'record-before-send' AND status = 'pending' AND creation_replay_blocked_at IS NULL";
/// The two statements of `finishPaymentCreationRun`.
pub const FINISH: &str = "UPDATE payments_provider_operations SET
       status = CASE WHEN $2 = 'retry' THEN status ELSE $2 END,
       provider_object_reference = $3,
       creation_failures = CASE WHEN $2 = 'retry' THEN LEAST(3, creation_failures + 1) ELSE creation_failures END,
       completed_at = CASE WHEN $2 = 'retry' THEN NULL ELSE clock_timestamp() END,
       updated_at = clock_timestamp()
     WHERE operation_key = $1 AND status = 'pending' RETURNING creation_failures";
pub const LET_GO: &str = "UPDATE payments_work_claims SET claim_expires_at = clock_timestamp()
     WHERE work_kind = 'payment-creation' AND entity_id = $1";
