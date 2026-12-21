//! The leased Settlement payout page replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored payout fact
//! becomes the write of the incumbent `buildPayoutProjectionHandlers` with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.settlement-payout-projection";
pub const PROJECTION: &str = "settlement-payout-projection";
pub const CHECKPOINT: &str = "settlement-payout-projection:settlement:v1";
pub const LEASE: &str = "projection-group:settlement.settlement-payout-projection";
pub const REQUESTED: &str = "settlement.payout.requested";
pub const PROVIDER_REFERENCES_RECORDED: &str = "settlement.payout.provider-references-recorded";
pub const IN_TRANSIT_RECORDED: &str = "settlement.payout.in-transit-recorded";
pub const COMPLETED: &str = "settlement.payout.completed";
pub const FAILED: &str = "settlement.payout.failed";
/// The worker graph's order (the handler keys sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [
    COMPLETED,
    FAILED,
    IN_TRANSIT_RECORDED,
    PROVIDER_REFERENCES_RECORDED,
    REQUESTED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["settlement."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["settlement_payout_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE settlement_payout_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "settlement",
    target: "settlement",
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
    rejected: "payout mutation rejected",
    interrupted: "payout transaction interrupted",
};

pub const REQUESTED_SQL: &str = r#"INSERT INTO settlement_payout_pages (
             payout_id,
             account_id,
             amount,
             requested_amount,
             fee_amount,
             net_amount,
             currency_code,
             destination_reference,
             note,
             display_reference,
             status,
             provider_transfer_reference,
             provider_payout_reference,
             provider_status,
             provider_failure_code,
             provider_failure_message,
             requested_at,
             updated_at,
             sent_at,
             completed_at,
             failed_at,
             failure_reason,
             last_provider_event_at,
             last_reconciled_at,
             retry_count,
             next_retry_at,
             retry_reason,
             last_stream_version
           ) VALUES (
             $1, $2, $3, $3, $4, $5, $6, $7, $8, $9, 'requested', NULL, NULL, NULL, NULL, NULL, $10, $10, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, $11
           )
           ON CONFLICT (payout_id) DO UPDATE
           SET account_id = EXCLUDED.account_id,
               amount = EXCLUDED.amount,
               requested_amount = EXCLUDED.requested_amount,
               fee_amount = EXCLUDED.fee_amount,
               net_amount = EXCLUDED.net_amount,
               currency_code = EXCLUDED.currency_code,
               destination_reference = EXCLUDED.destination_reference,
               note = EXCLUDED.note,
               display_reference = EXCLUDED.display_reference,
               status = EXCLUDED.status,
               requested_at = EXCLUDED.requested_at,
               updated_at = EXCLUDED.updated_at,
               last_stream_version = EXCLUDED.last_stream_version
           WHERE settlement_payout_pages.last_stream_version < EXCLUDED.last_stream_version"#;

pub const PROVIDER_REFERENCES_SQL: &str = r#"UPDATE settlement_payout_pages
         SET provider_transfer_reference = COALESCE($2, provider_transfer_reference),
             provider_payout_reference = COALESCE($3, provider_payout_reference),
             provider_status = COALESCE($4, provider_status),
             provider_failure_code = NULL,
             provider_failure_message = NULL,
             updated_at = $5,
             last_provider_event_at = $5,
             retry_reason = NULL,
             next_retry_at = NULL,
             last_stream_version = $6
         WHERE payout_id = $1
           AND last_stream_version < $6"#;

pub const IN_TRANSIT_SQL: &str = r#"UPDATE settlement_payout_pages
         SET status = 'in-transit',
             provider_transfer_reference = COALESCE($2, provider_transfer_reference),
             provider_payout_reference = COALESCE($3, provider_payout_reference),
             provider_status = COALESCE($4, provider_status),
             provider_failure_code = NULL,
             provider_failure_message = NULL,
             sent_at = $5,
             updated_at = $5,
             last_provider_event_at = $5,
             retry_reason = NULL,
             next_retry_at = NULL,
             last_stream_version = $6
         WHERE payout_id = $1
           AND last_stream_version < $6"#;

pub const COMPLETED_SQL: &str = r#"UPDATE settlement_payout_pages
         SET status = 'completed',
             provider_status = COALESCE($2, provider_status),
             provider_failure_code = NULL,
             provider_failure_message = NULL,
             completed_at = $3,
             updated_at = $3,
             failed_at = NULL,
             failure_reason = NULL,
             last_provider_event_at = $3,
             last_reconciled_at = $3,
             retry_reason = NULL,
             next_retry_at = NULL,
             last_stream_version = $4
         WHERE payout_id = $1
           AND last_stream_version < $4"#;

pub const FAILED_SQL: &str = r#"UPDATE settlement_payout_pages
         SET status = 'failed',
             provider_status = COALESCE($2, provider_status),
             provider_failure_code = $3,
             provider_failure_message = $4,
             failed_at = $5,
             failure_reason = $6,
             updated_at = $5,
             last_provider_event_at = $5,
             last_reconciled_at = $5,
             retry_count = retry_count + 1,
             next_retry_at = $5::timestamptz + INTERVAL '15 minutes',
             retry_reason = COALESCE($4, $6),
             last_stream_version = $7
         WHERE payout_id = $1
           AND last_stream_version < $7"#;

/// The typed-id prefixes `deriveDisplayReference` accepts and their display form.
pub const DISPLAY_PREFIXES: [(&str, &str); 5] = [
    ("ord", "ORD"),
    ("shp", "SHP"),
    ("pyo", "PYO"),
    ("sup", "SUP"),
    ("wad", "WAD"),
];
/// The suffix the incumbent tries first. A collision on it raises 23505 inside
/// the projection transaction, so the incumbent's retries with ten and twelve
/// characters run in an aborted transaction and fail (25P02): both sides
/// quarantine the stream, and this port never retries.
pub const DISPLAY_SUFFIX: usize = 8;

/// `deriveDisplayReferenceOrRaw(id, { suffixLength: 8 })`: the display prefix
/// and the last eight characters of the upper-cased ULID, or the id itself
/// where it is not a typed ULID with a display prefix.
pub fn display_reference(id: &str) -> String {
    let parts: Vec<&str> = id.split('_').collect();
    let [prefix, ulid] = parts.as_slice() else {
        return id.to_owned();
    };
    let Some((_, display)) = DISPLAY_PREFIXES.iter().find(|(p, _)| p == prefix) else {
        return id.to_owned();
    };
    // `String.prototype.toUpperCase`, whose full mapping Rust shares.
    let upper = ulid.to_uppercase();
    let crockford = |b: u8| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b));
    if upper.len() != 26 || !upper.bytes().all(crockford) {
        return id.to_owned();
    }
    format!("{display}-{}", &upper[26 - DISPLAY_SUFFIX..])
}

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent's handlers reach no throw of
/// their own, so every one of these stalls the group rather than quarantining
/// a stream; PostgreSQL's rejections still quarantine on both sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stall {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stall> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stall::Data)?;
    plan_data(&row.kind, data, row.version)
}

/// The write for a payload object of type `kind`; `stream_version` is
/// `event.streamVersion`.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream_version: i64,
) -> Result<Option<Statement>, Stall> {
    let member = |name: &'static str| bind(data.get(name), name);
    // `data[name] ?? data[fallback]`.
    let or_member = |name: &'static str, fallback: &'static str| match data.get(name) {
        None | Some(Value::Null) => member(fallback),
        value => bind(value, name),
    };
    // `data[name] ?? fallback`.
    let or_text = |name: &'static str, fallback: &str| match data.get(name) {
        None | Some(Value::Null) => Ok(Some(fallback.to_owned())),
        value => bind(value, name),
    };
    let version = Some(stream_version.to_string());
    let (sql, values) = match kind {
        REQUESTED => (
            REQUESTED_SQL,
            vec![
                member("payoutId")?,
                member("accountId")?,
                or_member("requestedAmount", "amount")?,
                or_text("feeAmount", "0.00")?,
                or_member("netAmount", "amount")?,
                member("currencyCode")?,
                member("destinationReference")?,
                member("note")?,
                display(data.get("payoutId"))?,
                member("requestedAt")?,
                version,
            ],
        ),
        PROVIDER_REFERENCES_RECORDED => (
            PROVIDER_REFERENCES_SQL,
            vec![
                member("payoutId")?,
                member("providerTransferReference")?,
                member("providerPayoutReference")?,
                member("providerStatus")?,
                member("recordedAt")?,
                version,
            ],
        ),
        IN_TRANSIT_RECORDED => (
            IN_TRANSIT_SQL,
            vec![
                member("payoutId")?,
                member("providerTransferReference")?,
                member("providerPayoutReference")?,
                member("providerStatus")?,
                member("sentAt")?,
                version,
            ],
        ),
        COMPLETED => (
            COMPLETED_SQL,
            vec![
                member("payoutId")?,
                member("providerStatus")?,
                member("completedAt")?,
                version,
            ],
        ),
        FAILED => (
            FAILED_SQL,
            vec![
                member("payoutId")?,
                member("providerStatus")?,
                member("providerFailureCode")?,
                member("providerFailureMessage")?,
                member("failedAt")?,
                member("failureReason")?,
                version,
            ],
        ),
        _ => return Ok(None),
    };
    Ok(Some(Statement { sql, values }))
}

/// The display reference bind for `payoutId`. A string derives its reference;
/// any other value makes the incumbent's `id.split` throw, which its
/// `deriveDisplayReferenceOrRaw` catches to return the value itself.
fn display(payout_id: Option<&Value>) -> Result<Option<String>, Stall> {
    match payout_id {
        Some(Value::String(id)) => Ok(Some(display_reference(id))),
        other => bind(other, "payoutId"),
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stall`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stall> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stall::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stall::ObjectBind(name)),
    })
}
