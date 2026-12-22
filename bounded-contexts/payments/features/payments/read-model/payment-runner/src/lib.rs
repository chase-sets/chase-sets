//! The leased Payments payment projection replay pass, its truncating recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored payment fact becomes the statement of the
//! incumbent `buildPaymentProjectionHandlers` with node-postgres's binds over
//! the passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "payments.payments-payment-projection";
pub const PROJECTION: &str = "payments-payment-projection";
pub const CHECKPOINT: &str = "payments-payment-projection:payments:v1";
pub const LEASE: &str = "projection-group:payments.payments-payment-projection";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 10] = [
    "payments.payment-authorized",
    "payments.payment-cancelled",
    "payments.payment-captured",
    "payments.payment-created",
    "payments.payment-disputed",
    "payments.payment-failed",
    "payments.payment-liability-shift-recorded",
    "payments.payment-refunded",
    "payments.payment.creation-recorded.v1",
    "payments.payment.provider-rejected.v1",
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["payments."];
/// The group's `ownedTables`, which its reset truncates together.
pub const OWNED_TABLES: &[&str] = &["payments_payment_orders", "payments_payment_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE payments_payment_orders, payments_payment_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
    target: "payments",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "payments payment mutation rejected",
    interrupted: "payments payment transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// A payment as created or recorded before its provider attempt, with its orders.
/// Another payment from the same source keeps the page it already has.
pub const CREATED_SQL: &str = r#"WITH source_conflict AS (
         SELECT payment_id
         FROM payments_payment_pages
         WHERE $26::text IS NOT NULL
           AND $27::text IS NOT NULL
           AND source_context = $26
           AND source_reference_id = $27
           AND payment_id <> $1
         ORDER BY created_at ASC, payment_id ASC
         LIMIT 1
       ),
       upserted_payment AS (
         INSERT INTO payments_payment_pages (
           payment_id,
           buyer_account_id,
           order_ids,
           order_refund_caps,
           amount,
           balance_credit_amount,
           processor_amount,
           marketplace_sales_fee_amount,
           marketplace_checkout_fee_amount,
           marketplace_checkout_fee_policy_version,
           marketplace_checkout_fee_quote_fingerprint,
           payment_method_category,
           saved_checkout_instrument_id,
           seller_net_amount,
           seller_payout_amount,
           seller_payouts,
           currency_code,
           processor_name,
           processor_payment_kind,
           processor_payment_reference,
           processor_client_secret,
           processor_redirect_url,
           processor_status,
           three_d_secure_request,
           three_d_secure_reason_codes,
           source_context,
           source_reference_id,
           status,
           failure_code,
           failure_message,
           created_at,
           updated_at,
           captured_at,
           failed_at,
           cancelled_at,
           refunded_at,
           refunded_amount,
           order_refunded_amounts,
           disputed_at,
           last_stream_version
         )
         SELECT
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $30, NULL, NULL, $28, $28, NULL, NULL, NULL, NULL, 0, '[]'::jsonb, NULL, $29
         WHERE NOT EXISTS (SELECT 1 FROM source_conflict)
         ON CONFLICT (payment_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             order_ids = EXCLUDED.order_ids,
             order_refund_caps = EXCLUDED.order_refund_caps,
             amount = EXCLUDED.amount,
             balance_credit_amount = EXCLUDED.balance_credit_amount,
             processor_amount = EXCLUDED.processor_amount,
             marketplace_sales_fee_amount = EXCLUDED.marketplace_sales_fee_amount,
             marketplace_checkout_fee_amount = EXCLUDED.marketplace_checkout_fee_amount,
             marketplace_checkout_fee_policy_version = EXCLUDED.marketplace_checkout_fee_policy_version,
             marketplace_checkout_fee_quote_fingerprint = EXCLUDED.marketplace_checkout_fee_quote_fingerprint,
             payment_method_category = EXCLUDED.payment_method_category,
             saved_checkout_instrument_id = EXCLUDED.saved_checkout_instrument_id,
             seller_net_amount = EXCLUDED.seller_net_amount,
             seller_payout_amount = EXCLUDED.seller_payout_amount,
             seller_payouts = EXCLUDED.seller_payouts,
             currency_code = EXCLUDED.currency_code,
             processor_name = EXCLUDED.processor_name,
             processor_payment_kind = EXCLUDED.processor_payment_kind,
             processor_payment_reference = EXCLUDED.processor_payment_reference,
             processor_client_secret = EXCLUDED.processor_client_secret,
             processor_redirect_url = EXCLUDED.processor_redirect_url,
             processor_status = EXCLUDED.processor_status,
             three_d_secure_request = EXCLUDED.three_d_secure_request,
             three_d_secure_reason_codes = EXCLUDED.three_d_secure_reason_codes,
             source_context = EXCLUDED.source_context,
             source_reference_id = EXCLUDED.source_reference_id,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE payments_payment_pages.last_stream_version < EXCLUDED.last_stream_version
         RETURNING payment_id
       ),
       deleted_payment_orders AS (
         DELETE FROM payments_payment_orders
         WHERE payment_id IN (SELECT payment_id FROM upserted_payment)
         RETURNING payment_id
       )
       INSERT INTO payments_payment_orders (payment_id, order_id)
       SELECT upserted_payment.payment_id, payment_order_ids.order_id
       FROM upserted_payment
       CROSS JOIN (SELECT COUNT(*) FROM deleted_payment_orders) AS deleted_order_count
       CROSS JOIN LATERAL jsonb_array_elements_text($3::jsonb) AS payment_order_ids(order_id)
       ON CONFLICT (payment_id, order_id) DO NOTHING"#;
/// A creation the provider refused.
pub const REJECTED_SQL: &str = r#"UPDATE payments_payment_pages
         SET status = 'failed', processor_status = 'creation-rejected', failure_code = 'payment_creation_rejected',
             failed_at = $2, updated_at = $2, last_stream_version = $3,
             processor_payment_reference = $4,
             processor_payment_kind = CASE WHEN $4::text IS NULL THEN NULL ELSE 'payment-intent' END
         WHERE payment_id = $1 AND last_stream_version < $3"#;
/// An authorization.
pub const AUTHORIZED_SQL: &str = r#"UPDATE payments_payment_pages
         SET processor_status = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE payment_id = $1
           AND last_stream_version < $4"#;
/// A capture.
pub const CAPTURED_SQL: &str = r#"UPDATE payments_payment_pages
         SET processor_status = $2,
             status = 'captured',
             failure_code = NULL,
             failure_message = NULL,
             captured_at = $3,
             updated_at = $3,
             last_stream_version = $4
         WHERE payment_id = $1
           AND last_stream_version < $4"#;
/// A failure.
pub const FAILED_SQL: &str = r#"UPDATE payments_payment_pages
         SET processor_status = $2,
             status = 'failed',
             failure_code = $3,
             failure_message = $4,
             failed_at = $5,
             updated_at = $5,
             last_stream_version = $6
         WHERE payment_id = $1
           AND last_stream_version < $6"#;
/// A cancellation.
pub const CANCELLED_SQL: &str = r#"UPDATE payments_payment_pages
         SET status = 'cancelled',
             cancelled_at = $2,
             updated_at = $2,
             last_stream_version = $3
         WHERE payment_id = $1
           AND last_stream_version < $3"#;
/// A cumulative refund.
pub const REFUNDED_SQL: &str = r#"UPDATE payments_payment_pages
         SET processor_status = $2,
             status = CASE WHEN amount = $4::numeric THEN 'refunded' ELSE 'partially-refunded' END,
             failure_code = NULL,
             failure_message = NULL,
             refunded_at = $3,
             refunded_amount = $4,
             order_refunded_amounts = $5,
             updated_at = $3,
             last_stream_version = $6
         WHERE payment_id = $1
           AND last_stream_version < $6"#;
/// A dispute.
pub const DISPUTED_SQL: &str = r#"UPDATE payments_payment_pages
         SET processor_status = $2,
             status = 'disputed',
             failure_code = $3,
             failure_message = $4,
             disputed_at = $5,
             updated_at = $5,
             last_stream_version = $6
         WHERE payment_id = $1
           AND last_stream_version < $6"#;
/// A liability-shift outcome.
pub const LIABILITY_SQL: &str = r#"UPDATE payments_payment_pages
         SET liability_shift_status = $2,
             liability_shift_authentication_result = $3,
             liability_shift_radar_risk_level = $4,
             liability_shift_recorded_at = $5,
             updated_at = $5,
             last_stream_version = $6
         WHERE payment_id = $1
           AND last_stream_version < $6"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent handler itself never throws
/// over a parsed object payload; only PostgreSQL rejects its statements, which
/// quarantines the stream on both sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// An array or object where the incumbent binds a scalar. This port does
    /// not build node-postgres's text for one; the group stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(data: &Map<String, Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(name) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// `JSON.stringify(Array.isArray(x) ? x : [])`.
fn list(data: &Map<String, Value>, name: &str) -> Option<String> {
    Some(match data.get(name) {
        Some(entries @ Value::Array(_)) => js::stringify(entries),
        _ => "[]".to_owned(),
    })
}

fn some(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// The incumbent's statement for a handled fact, `None` for another type.
/// The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let version = Some(row.version.to_string());
    let get = |name| bind(data, name);
    let (sql, values) = match kind {
        "payments.payment-created" => (CREATED_SQL, creation(data, version, false)?),
        "payments.payment.creation-recorded.v1" => (CREATED_SQL, creation(data, version, true)?),
        "payments.payment.provider-rejected.v1" => (
            REJECTED_SQL,
            vec![
                get("paymentId")?,
                get("rejectedAt")?,
                version,
                get("processorPaymentReference")?,
            ],
        ),
        "payments.payment-authorized" => (
            AUTHORIZED_SQL,
            vec![
                get("paymentId")?,
                get("processorStatus")?,
                get("authorizedAt")?,
                version,
            ],
        ),
        "payments.payment-captured" => (
            CAPTURED_SQL,
            vec![
                get("paymentId")?,
                get("processorStatus")?,
                get("capturedAt")?,
                version,
            ],
        ),
        "payments.payment-failed" => (
            FAILED_SQL,
            vec![
                get("paymentId")?,
                get("processorStatus")?,
                get("failureCode")?,
                get("failureMessage")?,
                get("failedAt")?,
                version,
            ],
        ),
        "payments.payment-cancelled" => (
            CANCELLED_SQL,
            vec![get("paymentId")?, get("cancelledAt")?, version],
        ),
        "payments.payment-refunded" => (
            REFUNDED_SQL,
            vec![
                get("paymentId")?,
                get("processorStatus")?,
                get("refundedAt")?,
                // A refund recorded before cumulative tracking has only `amount`.
                match get("refundedAmount")? {
                    None => get("amount")?,
                    cumulative => cumulative,
                },
                list(data, "refundedOrderAmounts"),
                version,
            ],
        ),
        "payments.payment-disputed" => (
            DISPUTED_SQL,
            vec![
                get("paymentId")?,
                get("processorStatus")?,
                get("disputeStatus")?,
                get("disputeMessage")?,
                get("disputedAt")?,
                version,
            ],
        ),
        _ => (
            LIABILITY_SQL,
            vec![
                get("paymentId")?,
                get("status")?,
                get("authenticationResult")?,
                get("radarRiskLevel")?,
                get("recordedAt")?,
                version,
            ],
        ),
    };
    Ok(Some(Statement { sql, values }))
}

/// `projectCreation`'s binds. A creation recorded before its provider attempt
/// is `pending`: it has no processor facts to read.
fn creation(
    data: &Map<String, Value>,
    version: Option<String>,
    pending: bool,
) -> Result<Vec<Option<String>>, Stop> {
    let get = |name| bind(data, name);
    let provided = |name| if pending { Ok(None) } else { bind(data, name) };
    let seller_net = get("sellerNetAmount")?;
    Ok(vec![
        get("paymentId")?,
        get("buyerAccountId")?,
        // `JSON.stringify(undefined)` is undefined, bound as NULL.
        data.get("orderIds").map(js::stringify),
        list(data, "orderRefundCaps"),
        get("amount")?,
        get("balanceCreditAmount")?,
        get("processorAmount")?,
        get("marketplaceSalesFeeAmount")?,
        get("marketplaceCheckoutFeeAmount")?,
        get("marketplaceCheckoutFeePolicyVersion")?,
        get("marketplaceCheckoutFeeQuoteFingerprint")?,
        get("paymentMethodCategory")?,
        get("savedCheckoutInstrumentId")?,
        seller_net.clone(),
        get("sellerPayoutAmount")?.or(seller_net),
        list(data, "sellerPayouts"),
        get("currencyCode")?,
        get("processorName")?,
        if pending {
            None
        } else {
            get("processorPaymentKind")?.or(some("payment-intent"))
        },
        provided("processorPaymentReference")?,
        provided("processorClientSecret")?,
        provided("processorRedirectUrl")?,
        if pending {
            some("provider-pending")
        } else {
            get("processorStatus")?
        },
        get("threeDSecureRequest")?,
        list(data, "threeDSecureReasonCodes"),
        get("sourceContext")?,
        get("sourceReferenceId")?,
        get("createdAt")?,
        version,
        some(if pending {
            "provider-pending"
        } else {
            "pending-confirmation"
        }),
    ])
}
