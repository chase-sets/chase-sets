//! The incumbent's statements, byte for byte.
/// An order's contribution to the protection reserve, recorded once.
pub const CONTRIBUTION: &str = r#"INSERT INTO settlement_protection_reserve_facts (
         fact_id, fact_kind, order_id, payment_id, payment_stream_version,
         protection_amount, allowance_amount, overage_amount, recorded_at
       ) VALUES ($1, 'contribution', $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT DO NOTHING
       RETURNING fact_id"#;
/// The contribution that kept another one out.
pub const CONTRIBUTED: &str = r#"SELECT fact_id, fact_kind, order_id, payment_id, payment_stream_version,
              protection_amount::text, allowance_amount::text, overage_amount::text, recorded_at
       FROM settlement_protection_reserve_facts
       WHERE fact_id = $1 OR (fact_kind = 'contribution' AND order_id = $2)"#;
/// A refund's share of an order's contribution.
pub const REVERSAL: &str = r#"INSERT INTO settlement_protection_reserve_facts (
         fact_id, fact_kind, order_id, payment_id, payment_stream_version,
         protection_amount, allowance_amount, overage_amount, recorded_at
       ) VALUES ($1, 'reversal', $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (fact_id) DO NOTHING"#;
/// Whether an order counts toward its seller's trust signals.
pub const TRUST: &str = r#"INSERT INTO settlement_order_trust_signal_sources (
         order_id,
         seller_account_id,
         trust_signal_eligible,
         updated_at
       ) VALUES ($1, $2, $3, $4)
       ON CONFLICT (order_id) DO UPDATE SET
         seller_account_id = EXCLUDED.seller_account_id,
         trust_signal_eligible = EXCLUDED.trust_signal_eligible,
         updated_at = EXCLUDED.updated_at"#;
/// A payment, or a newer fact for the same one.
pub const CREATED: &str = r#"INSERT INTO settlement_payment_sources (
           payment_id,
           buyer_account_id,
           order_ids,
           seller_payouts,
           amount,
           balance_credit_amount,
           processor_amount,
           currency_code,
           processor_name,
           processor_payment_reference,
           processor_status,
           status,
           failure_code,
           failure_message,
           created_at,
           updated_at,
           captured_at,
           failed_at,
           cancelled_at,
           refunded_at,
           disputed_at,
           last_stream_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending-confirmation', NULL, NULL, $12, $12, NULL, NULL, NULL, NULL, NULL, $13
         )
         ON CONFLICT (payment_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             order_ids = EXCLUDED.order_ids,
             seller_payouts = EXCLUDED.seller_payouts,
             amount = EXCLUDED.amount,
             balance_credit_amount = EXCLUDED.balance_credit_amount,
             processor_amount = EXCLUDED.processor_amount,
             currency_code = EXCLUDED.currency_code,
             processor_name = EXCLUDED.processor_name,
             processor_payment_reference = EXCLUDED.processor_payment_reference,
             processor_status = EXCLUDED.processor_status,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE settlement_payment_sources.last_stream_version < EXCLUDED.last_stream_version"#;
/// An authorized payment.
pub const AUTHORIZED: &str = r#"UPDATE settlement_payment_sources
         SET processor_status = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE payment_id = $1
           AND last_stream_version < $4"#;
/// A captured payment.
pub const CAPTURED: &str = r#"UPDATE settlement_payment_sources
         SET processor_status = $2,
             status = 'captured',
             failure_code = NULL,
             failure_message = NULL,
             captured_at = $3,
             updated_at = $3,
             last_stream_version = $4
         WHERE payment_id = $1
           AND last_stream_version < $4"#;
/// A failed payment.
pub const FAILED: &str = r#"UPDATE settlement_payment_sources
         SET processor_status = $2,
             status = 'failed',
             failure_code = $3,
             failure_message = $4,
             failed_at = $5,
             updated_at = $5,
             last_stream_version = $6
         WHERE payment_id = $1
           AND last_stream_version < $6"#;
/// Who paid, and the wallet credit the payment reserved.
pub const BUYER: &str = r#"SELECT buyer_account_id, balance_credit_amount::text AS balance_credit_amount
         FROM settlement_payment_sources
         WHERE payment_id = $1"#;
/// A cancelled payment.
pub const CANCELLED: &str = r#"UPDATE settlement_payment_sources
         SET status = 'cancelled',
             cancelled_at = $2,
             updated_at = $2,
             last_stream_version = $3
         WHERE payment_id = $1
           AND last_stream_version < $3"#;
/// A payment's amount and what its sellers were promised.
pub const SOURCE: &str = r#"SELECT amount::text AS amount, seller_payouts
         FROM settlement_payment_sources
         WHERE payment_id = $1"#;
/// A refunded payment.
pub const REFUNDED: &str = r#"UPDATE settlement_payment_sources
         SET processor_status = $2,
             status = $5,
             failure_code = NULL,
             failure_message = NULL,
             refunded_at = $3,
             updated_at = $3,
             last_stream_version = $4
         WHERE payment_id = $1
           AND last_stream_version < $4"#;
/// A disputed payment.
pub const DISPUTED: &str = r#"UPDATE settlement_payment_sources
         SET processor_status = $2,
             status = 'disputed',
             failure_code = $3,
             failure_message = $4,
             disputed_at = $5,
             updated_at = $5,
             last_stream_version = $6
         WHERE payment_id = $1
           AND last_stream_version < $6"#;
/// A requested refund, or a newer fact for the same one.
pub const REFUND_REQUESTED: &str = r#"INSERT INTO settlement_refund_sources (
           refund_id,
           payment_id,
           order_ids,
           amount,
           currency_code,
           reason,
           processor_name,
           processor_status,
           processor_refund_reference,
           status,
           failure_code,
           failure_message,
           requested_at,
           updated_at,
           issued_at,
           failed_at,
           last_stream_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, 'requested', NULL, 'requested', NULL, NULL, $8, $8, NULL, NULL, $9
         )
         ON CONFLICT (refund_id) DO UPDATE
         SET payment_id = EXCLUDED.payment_id,
             order_ids = EXCLUDED.order_ids,
             amount = EXCLUDED.amount,
             currency_code = EXCLUDED.currency_code,
             reason = EXCLUDED.reason,
             processor_name = EXCLUDED.processor_name,
             processor_status = EXCLUDED.processor_status,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE settlement_refund_sources.last_stream_version < EXCLUDED.last_stream_version"#;
/// An issued refund.
pub const REFUND_ISSUED: &str = r#"UPDATE settlement_refund_sources
         SET processor_status = $2,
             processor_refund_reference = $3,
             status = 'issued',
             failure_code = NULL,
             failure_message = NULL,
             issued_at = $4,
             updated_at = $4,
             last_stream_version = $5
         WHERE refund_id = $1
           AND last_stream_version < $5"#;
/// A failed refund.
pub const REFUND_FAILED: &str = r#"UPDATE settlement_refund_sources
         SET processor_status = $2,
             status = 'failed',
             failure_code = $3,
             failure_message = $4,
             failed_at = $5,
             updated_at = $5,
             last_stream_version = $6
         WHERE refund_id = $1
           AND last_stream_version < $6"#;
/// Who funds a refund, as its authorization says.
pub const ALLOCATED: &str = r#"INSERT INTO settlement_refund_liability_allocations (
       refund_id, payment_id, remedy_id, coverage_id, currency_code,
       seller_funded_amount, platform_funded_amount, funding_kind,
       reconciliation_status, authorized_at, updated_at, last_stream_version
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, 'authorized', $9, $9, $10
     )
     ON CONFLICT (refund_id) DO UPDATE
     SET payment_id = COALESCE(EXCLUDED.payment_id, settlement_refund_liability_allocations.payment_id),
         remedy_id = EXCLUDED.remedy_id,
         coverage_id = EXCLUDED.coverage_id,
         currency_code = EXCLUDED.currency_code,
         seller_funded_amount = EXCLUDED.seller_funded_amount,
         platform_funded_amount = EXCLUDED.platform_funded_amount,
         funding_kind = EXCLUDED.funding_kind,
         authorized_at = EXCLUDED.authorized_at,
         updated_at = EXCLUDED.updated_at,
         last_stream_version = EXCLUDED.last_stream_version
     WHERE settlement_refund_liability_allocations.reconciliation_status = 'authorized'
       AND settlement_refund_liability_allocations.last_stream_version < EXCLUDED.last_stream_version"#;
/// The recorded authorization of a refund.
pub const ALLOCATION: &str = r#"SELECT refund_id, remedy_id, coverage_id,
            seller_funded_amount::text AS seller_funded_amount,
            platform_funded_amount::text AS platform_funded_amount,
            currency_code, funding_kind, reconciliation_status,
            completed_refund_amount::text AS completed_refund_amount,
            last_stream_version
     FROM settlement_refund_liability_allocations
     WHERE refund_id = $1"#;
/// A refund whose postings match its authorization.
pub const RECONCILED: &str = r#"INSERT INTO settlement_refund_liability_allocations (
       refund_id, payment_id, remedy_id, coverage_id, currency_code,
       seller_funded_amount, platform_funded_amount, funding_kind,
       completed_refund_amount, seller_posted_amount, platform_settled_amount,
       reconciliation_status, quarantine_reason, quarantine_detail,
       reconciled_at, updated_at, last_stream_version
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'reconciled', NULL, NULL, $12, $12, $13
     )
     ON CONFLICT (refund_id) DO UPDATE
     SET payment_id = COALESCE(EXCLUDED.payment_id, settlement_refund_liability_allocations.payment_id),
         remedy_id = EXCLUDED.remedy_id,
         coverage_id = EXCLUDED.coverage_id,
         currency_code = EXCLUDED.currency_code,
         seller_funded_amount = EXCLUDED.seller_funded_amount,
         platform_funded_amount = EXCLUDED.platform_funded_amount,
         funding_kind = EXCLUDED.funding_kind,
         completed_refund_amount = EXCLUDED.completed_refund_amount,
         seller_posted_amount = EXCLUDED.seller_posted_amount,
         platform_settled_amount = EXCLUDED.platform_settled_amount,
         reconciliation_status = 'reconciled',
         quarantine_reason = NULL,
         quarantine_detail = NULL,
         reconciled_at = EXCLUDED.reconciled_at,
         updated_at = EXCLUDED.updated_at,
         last_stream_version = EXCLUDED.last_stream_version
     WHERE settlement_refund_liability_allocations.reconciliation_status <> 'reconciled'
        OR settlement_refund_liability_allocations.last_stream_version < EXCLUDED.last_stream_version"#;
/// A refund an operator has to look at.
pub const QUARANTINED: &str = r#"INSERT INTO settlement_refund_liability_allocations (
       refund_id, payment_id, remedy_id, coverage_id, currency_code,
       seller_funded_amount, platform_funded_amount, funding_kind,
       completed_refund_amount, reconciliation_status, quarantine_reason, quarantine_detail,
       updated_at, last_stream_version
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, 'quarantined', $10, $11, $12, $13
     )
     ON CONFLICT (refund_id) DO UPDATE
     SET payment_id = COALESCE(EXCLUDED.payment_id, settlement_refund_liability_allocations.payment_id),
         remedy_id = EXCLUDED.remedy_id,
         coverage_id = EXCLUDED.coverage_id,
         currency_code = EXCLUDED.currency_code,
         seller_funded_amount = EXCLUDED.seller_funded_amount,
         platform_funded_amount = EXCLUDED.platform_funded_amount,
         funding_kind = EXCLUDED.funding_kind,
         completed_refund_amount = EXCLUDED.completed_refund_amount,
         reconciliation_status = 'quarantined',
         quarantine_reason = EXCLUDED.quarantine_reason,
         quarantine_detail = EXCLUDED.quarantine_detail,
         updated_at = EXCLUDED.updated_at,
         last_stream_version = EXCLUDED.last_stream_version
     WHERE settlement_refund_liability_allocations.reconciliation_status <> 'reconciled'"#;
/// The reserve's events about one coverage (`readCoverageReservationFromStream`).
pub const COVERAGE_EVENTS: &str = r#"SELECT event_type, payload
     FROM event_store_events
     WHERE stream_id = $1
       AND payload->>'coverageId' = $2
       AND event_type IN (
         'settlement.protection-coverage.reserved.v1',
         'settlement.protection-coverage.rejected.v1',
         'settlement.protection-coverage.settled.v1',
         'settlement.protection-coverage.released.v1',
         'settlement.protection-coverage.expired.v1',
         'settlement.protection-coverage.recovery-posted.v1'
       )
     ORDER BY stream_version"#;
/// The row of the reservation a refund draws on (`getProtectionCoverage`), for one the
/// reserve's events do not tell of.
pub const COVERAGE: &str = r#"SELECT coverage_id, remedy_id, support_request_id, currency_code,
            reserved_amount::text AS reserved_amount,
            consumed_amount::text AS consumed_amount,
            released_amount::text AS released_amount,
            recovered_gross_amount::text AS recovered_gross_amount,
            recovery_cost_amount::text AS recovery_cost_amount,
            recovered_net_amount::text AS recovered_net_amount,
            status, refund_id, policy_version, reason_code,
            reserved_at, terminal_at, updated_at
     FROM settlement_protection_coverage
     WHERE coverage_id = $1"#;
