//! What this job asks its database. A statement the incumbent has too is its own, but for
//! the casts that carry a time or JSON as text.

/// What the wallet holds for a payout and has not back (`payoutWalletHolding`).
macro_rules! holding {
    () => {
        "(
      SELECT COALESCE(SUM(CASE entry.direction WHEN 'debit' THEN entry.amount ELSE -entry.amount END), 0)
      FROM settlement_ledger_entry_pages entry
      WHERE entry.payout_id = settlement_payout_pages.payout_id
    )"
    };
}

/// Whether a transfer on record was not returned (`payoutTransferNotReturned`).
macro_rules! transfer_out {
    () => {
        "(
      (
        provider_transfer_reference IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM settlement_provider_operations transfer
          WHERE transfer.payout_id = settlement_payout_pages.payout_id
            AND transfer.operation_kind = 'platform-transfer-create'
            AND transfer.provider_object_reference IS NOT NULL
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM settlement_provider_operations reversal
        WHERE reversal.payout_id = settlement_payout_pages.payout_id
          AND reversal.operation_kind = 'platform-transfer-reversal'
          AND reversal.status = 'succeeded'
      )
    )"
    };
}

/// The failed payouts whose money is not settled (`unsettledFailedPayout`).
macro_rules! unsettled_failure {
    () => {
        concat!(
            "(status = 'failed' AND (0 < ",
            holding!(),
            " OR ",
            transfer_out!(),
            "))"
        )
    };
}

/// Whether a person was asked this about a payout (`payoutReviewedFor`).
macro_rules! reviewed_for {
    ($reason:literal) => {
        concat!(
            "EXISTS (
        SELECT 1
        FROM settlement_provider_operations review
        WHERE review.payout_id = settlement_payout_pages.payout_id
          AND review.operation_kind = 'payout-review-required'
          AND review.request_json->>'reason' = '",
            $reason,
            "'
      )"
        )
    };
}

/// The failed payouts that a pass can still do something for
/// (`failedPayoutAPassCanSettle`). The two reasons are `UNMATCHED` and `STILL_OUT`.
macro_rules! open_failure {
    () => {
        concat!(
            "(status = 'failed' AND ((0 < ",
            holding!(),
            " AND NOT ",
            reviewed_for!(
                "A failed payout still holds wallet money that could not be matched to its debit."
            ),
            ") OR (",
            transfer_out!(),
            " AND NOT ",
            reviewed_for!("A closed payout still has a transfer that was not returned."),
            ")))"
        )
    };
}

/// When a pass last got to a payout, if one did (`lastReachedByAPass`). A claim without
/// attempts was taken by one of the incumbent's that ended before it.
macro_rules! reached {
    () => {
        "(
         SELECT taken.updated_at
         FROM settlement_work_claims taken
         WHERE taken.work_kind = 'payout-reconciliation'
           AND taken.entity_id = settlement_payout_pages.payout_id
           AND taken.attempts > 0
       )"
    };
}

/// The payouts to check: those that can still move, the failed ones that a pass can settle,
/// and once a day for ten days the paid ones, because a bank can return them.
macro_rules! due {
    () => {
        concat!(
            "(
           status = 'in-transit'
           OR ",
            open_failure!(),
            "
           OR (
             status = 'requested'
             AND updated_at < NOW() - INTERVAL '15 minutes'
           )
           OR (
             status = 'completed'
             AND provider_payout_reference IS NOT NULL
             AND completed_at > now() - INTERVAL '10 days'
             AND COALESCE(",
            reached!(),
            " < now() - INTERVAL '1 day', true)
           )
         )"
        )
    };
}

/// At most `$1` payouts to check that nobody else is checking, in the order to check them:
/// `listPayoutsNeedingReconciliation` for a pass, which takes none of them yet. The one that
/// a pass got to longest ago is first. `$2` places are kept for payouts whose money is
/// neither with the seller nor on its way, which take turns with the others.
macro_rules! in_turn {
    ($and:literal, $of:literal) => {
        concat!(
            "SELECT payout_id",
            $and,
            "
     FROM (
       SELECT payout_id, provider_payout_reference, reserved, row_number() OVER (
         PARTITION BY reserved
         ORDER BY reached_at ASC NULLS FIRST, updated_at ASC, payout_id ASC
       ) AS place
       FROM (
         SELECT payout_id, provider_payout_reference, updated_at, reached_at, unaccounted AND row_number() OVER (
           PARTITION BY unaccounted
           ORDER BY reached_at ASC NULLS FIRST, updated_at ASC, payout_id ASC
         ) <= $2 AS reserved
         FROM (
           SELECT payout_id, provider_payout_reference, updated_at, status IN ('failed', 'requested') AS unaccounted, ",
            reached!(),
            " AS reached_at
           FROM settlement_payout_pages
           WHERE ",
            due!(),
            "
           AND NOT EXISTS (
             SELECT 1
             FROM settlement_work_claims held
             WHERE held.work_kind = 'payout-reconciliation'
               AND held.entity_id = settlement_payout_pages.payout_id
               AND held.claim_expires_at > now()
           )",
            $of,
            "
         ) due
       ) ranked
       ORDER BY reserved DESC, place ASC
       LIMIT $1
     ) taken
     ORDER BY place ASC, reserved DESC"
        )
    };
}

/// For a pass, every seller's.
pub(crate) const DUE: &str = in_turn!("", "");

/// For a job that has no list of its own yet, those of the seller `$3`, and what Stripe
/// calls each.
pub(crate) const DUE_FOR: &str = in_turn!(
    ", provider_payout_reference",
    "
           AND account_id = $3"
);

/// The payout that names this one of Stripe's (`getPayoutByProviderPayoutReference`), and
/// where to ask about it.
pub(crate) const BY_REFERENCE: &str = "SELECT page.payout_id, readiness.provider_reference
     FROM settlement_payout_pages AS page
     LEFT JOIN settlement_payout_readiness_pages AS readiness ON readiness.account_id = page.account_id
     WHERE page.provider_payout_reference = $1";

/// How many units a job has and how many of them ended, how many of those moved a payout
/// on, left it as it was or asked nothing, and what the failed ones say
/// (`payoutReconciliationParentUpdateFromWorkUnits`).
pub(crate) const UNITS: &str = "SELECT COUNT(*),
       COUNT(*) FILTER (WHERE ended),
       COUNT(*) FILTER (WHERE ended AND result->>'status' = 'reconciled')::integer,
       COUNT(*) FILTER (WHERE ended AND result->>'status' = 'ignored')::integer,
       COUNT(*) FILTER (WHERE ended AND result->>'status' = 'skipped')::integer,
       COALESCE(
         jsonb_agg(result ORDER BY created_at, unit_id)
           FILTER (WHERE ended AND result->>'status' = 'failed'),
         '[]'::jsonb
       )
     FROM settlement_payout_reconciliation_work_units,
       LATERAL (SELECT state IN ('completed', 'failed', 'skipped')) AS unit(ended)
     WHERE job_id = $1";

/// Takes one payout for longer than a pass lasts, if it is still to be checked and nobody
/// else has it, and reads where to ask about it. This is its turn.
pub(crate) const CLAIM: &str = concat!(
    "WITH claimed AS (
       INSERT INTO settlement_work_claims (
         work_kind,
         entity_id,
         owner_id,
         claim_expires_at,
         attempts,
         updated_at
       )
       SELECT 'payout-reconciliation', payout_id, $2::text, now() + INTERVAL '2 minutes', 1, now()
       FROM settlement_payout_pages
       WHERE payout_id = $1 AND ",
    due!(),
    "
       ON CONFLICT (work_kind, entity_id)
       DO UPDATE SET
         owner_id = EXCLUDED.owner_id,
         claim_expires_at = EXCLUDED.claim_expires_at,
         attempts = settlement_work_claims.attempts + 1,
         updated_at = EXCLUDED.updated_at
       WHERE settlement_work_claims.claim_expires_at <= now()
       RETURNING entity_id
     )
     SELECT page.provider_payout_reference, readiness.provider_reference
     FROM claimed
     JOIN settlement_payout_pages AS page ON page.payout_id = claimed.entity_id
     LEFT JOIN settlement_payout_readiness_pages AS readiness ON readiness.account_id = page.account_id"
);

/// `claimPayoutProviderAttempt`: nobody else sends anything for the payout, or returns its
/// money, until this runs out.
pub(crate) const HOLD: &str = "INSERT INTO settlement_work_claims (
       work_kind,
       entity_id,
       owner_id,
       claim_expires_at,
       attempts,
       updated_at
     ) VALUES (
       'payout-provider-attempt',
       $1,
       $2,
       now() + INTERVAL '2 minutes',
       1,
       now()
     )
     ON CONFLICT (work_kind, entity_id)
     DO UPDATE SET
       owner_id = EXCLUDED.owner_id,
       claim_expires_at = EXCLUDED.claim_expires_at,
       attempts = settlement_work_claims.attempts + 1,
       updated_at = EXCLUDED.updated_at
     WHERE settlement_work_claims.claim_expires_at <= now()";

/// `renewPayoutProviderAttempt`.
pub(crate) const RENEW: &str = "UPDATE settlement_work_claims
     SET claim_expires_at = now() + INTERVAL '2 minutes',
         updated_at = now()
     WHERE work_kind = 'payout-provider-attempt'
       AND entity_id = $1
       AND owner_id = $2
       AND claim_expires_at > now()";

/// `releasePayoutProviderAttempt`.
pub(crate) const RELEASE: &str = "UPDATE settlement_work_claims
     SET claim_expires_at = now(),
         updated_at = now()
     WHERE work_kind = 'payout-provider-attempt'
       AND entity_id = $1
       AND owner_id = $2
       AND claim_expires_at > now()";

/// `isPayoutProviderAttemptHeldByAnother`.
pub(crate) const HELD: &str = "SELECT 1
     FROM settlement_work_claims
     WHERE work_kind = 'payout-provider-attempt'
       AND entity_id = $1
       AND claim_expires_at > now()
       AND ($2::text IS NULL OR owner_id <> $2)";

/// What the payouts are worth that a person is still asked about, each until it is settled
/// and for a week after it was last asked about. One that failed here and was paid at Stripe
/// may be settled by its page.
pub(crate) const UNDER_REVIEW: &str = concat!(
    "SELECT COALESCE(SUM(net_amount), 0.00)::text
     FROM settlement_payout_pages
     JOIN (
       SELECT payout_id AS asked_about, max(updated_at) AS asked_at
       FROM settlement_provider_operations
       WHERE operation_kind = 'payout-review-required' AND status = 'pending'
       GROUP BY payout_id
     ) AS review ON review.asked_about = settlement_payout_pages.payout_id
     WHERE review.asked_at > now() - INTERVAL '7 days'
       OR status IN ('requested', 'in-transit')
       OR ",
    unsettled_failure!(),
);

/// Keeps others from appending to a stream until the transaction ends.
pub(crate) const LOCK: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";

/// `listSettlementProviderOperationsForPayout`, of what this job reads, and whether each was
/// changed so lately that Stripe may still get it (`UNANSWERED_TRANSFER_SETTLES_AFTER_MS`).
pub(crate) const OPERATIONS: &str = "SELECT
       operation_key,
       operation_kind,
       idempotency_key,
       request_json,
       status,
       provider_object_reference,
       updated_at >= now() - INTERVAL '15 minutes'
     FROM settlement_provider_operations
     WHERE payout_id = $1
     ORDER BY created_at ASC, operation_key ASC";

/// `recordSettlementProviderOperationPending`.
pub(crate) const PENDING: &str = "INSERT INTO settlement_provider_operations (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payout_id,
       idempotency_key,
       request_json,
       status,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, 'pending', $8::text::timestamptz, $8::text::timestamptz)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         payout_id = EXCLUDED.payout_id,
         idempotency_key = EXCLUDED.idempotency_key,
         request_json = CASE
           WHEN COALESCE(settlement_provider_operations.request_json->>'providerReference', '') <> ''
             THEN settlement_provider_operations.request_json
           ELSE EXCLUDED.request_json
         END,
         updated_at = EXCLUDED.updated_at";

/// `recordSettlementProviderOperationSucceeded`.
pub(crate) const SUCCEEDED: &str = "UPDATE settlement_provider_operations
     SET status = 'succeeded',
         provider_object_reference = $2,
         error_message = NULL,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1";

/// `recordSettlementProviderOperationFailed`.
pub(crate) const FAILED: &str = "UPDATE settlement_provider_operations
     SET status = 'failed',
         error_message = $2,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1
       AND status = 'pending'";

/// Keeps what a person is asked about a payout: one row for each reason, under the key that
/// the incumbent looks for before it reports the reason again (`recordOperation`). One that
/// was answered is asked again (`reopenSettlementProviderOperation`).
pub(crate) const REVIEW: &str = "INSERT INTO settlement_provider_operations (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payout_id,
       idempotency_key,
       request_json,
       status,
       created_at,
       updated_at
     )
     SELECT review.key, $1::text, 'payout-review-required', $2::text, $3::text, review.key,
       jsonb_build_object('reason', $4::text), 'pending', $5::text::timestamptz, $5::text::timestamptz
     FROM (
       SELECT 'payout:' || $3::text || ':review:'
         || left(encode(sha256(convert_to($4::text, 'UTF8')), 'hex'), 16) AS key
     ) AS review
     ON CONFLICT (operation_key) DO UPDATE
     SET status = 'pending',
         provider_object_reference = NULL,
         completed_at = NULL,
         updated_at = EXCLUDED.updated_at
     WHERE settlement_provider_operations.status = 'succeeded'";

/// Closes what a person was asked about a payout for one of these reasons, or for one that
/// starts like `$5` (`closeAnsweredReviews`).
pub(crate) const ANSWERED: &str = "UPDATE settlement_provider_operations
     SET status = 'succeeded',
         provider_object_reference = $2,
         error_message = NULL,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE payout_id = $1
       AND operation_kind = 'payout-review-required'
       AND status = 'pending'
       AND (
         request_json->>'reason' = ANY($4::text[])
         OR starts_with(request_json->>'reason', $5::text)
       )";

/// `recordSettlementProviderIdempotencyKey`.
pub(crate) const KEY: &str = "INSERT INTO settlement_provider_idempotency_keys (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payout_id,
       provider_object_reference,
       idempotency_key,
       created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::timestamptz)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         payout_id = EXCLUDED.payout_id,
         provider_object_reference = EXCLUDED.provider_object_reference,
         idempotency_key = EXCLUDED.idempotency_key";

/// `listActivePayoutIdsInUtcMonth`.
pub(crate) const BASELINE: &str = "SELECT requested.payload ->> 'payoutId' AS payout_id
     FROM event_store_events requested
     WHERE requested.event_type = 'settlement.payout.requested'
       AND requested.payload ->> 'accountId' = $1
       AND (requested.payload ->> 'requestedAt')::timestamptz >= $2::text::timestamptz
       AND (requested.payload ->> 'requestedAt')::timestamptz < $3::text::timestamptz
       AND requested.payload ->> 'payoutId' IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM event_store_events failed
         WHERE failed.stream_id = requested.stream_id
           AND failed.event_type = 'settlement.payout.failed'
       )
     ORDER BY payout_id ASC";

/// `recordSettlementReconciliationRun`.
pub(crate) const RUN: &str = "INSERT INTO settlement_reconciliation_runs (
       reconciliation_run_id,
       kind,
       checked_count,
       reconciled_count,
       ignored_count,
       skipped_count,
       error_count,
       status,
       summary,
       started_at,
       completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10::text::timestamptz, $11::text::timestamptz)
     ON CONFLICT (reconciliation_run_id) DO NOTHING";
