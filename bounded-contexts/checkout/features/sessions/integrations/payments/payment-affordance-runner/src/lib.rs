//! The leased Checkout payment affordance replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Payments fact becomes the
//! incumbent `buildCheckoutPaymentAffordanceProjectionHandlers` writes with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "checkout.checkout.payment-affordance-projection";
pub const PROJECTION: &str = "checkout.payment-affordance-projection";
pub const CHECKPOINT: &str = "checkout.payment-affordance-projection:payments:v1";
pub const LEASE: &str = "projection-group:checkout.checkout.payment-affordance-projection";
pub const PUBLISHED: &str = "payments.checkout-affordances-published";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [PUBLISHED];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "checkout_payment_affordance_account_snapshots",
    "checkout_payment_affordance_pages",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE checkout_payment_affordance_account_snapshots, checkout_payment_affordance_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
    target: "checkout",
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
    rejected: "payment affordance mutation rejected",
    interrupted: "payment affordance transaction interrupted",
};

/// The account snapshot. The incumbent stops when it updates no row.
pub const ACCOUNT: &str = "INSERT INTO checkout_payment_affordance_account_snapshots (
           account_id,
           published_at,
           last_stream_version
         ) VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE
         SET published_at = EXCLUDED.published_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE checkout_payment_affordance_account_snapshots.last_stream_version < EXCLUDED.last_stream_version";

pub const CLEAR: &str = "DELETE FROM checkout_payment_affordance_pages
          WHERE account_id = $1";

pub const INSTRUMENT: &str = "INSERT INTO checkout_payment_affordance_pages (
             account_id,
             instrument_id,
             payment_method_category,
             display_label,
             confirmation_experience,
             readiness,
             checkout_eligible,
             is_default,
             removed_at,
             created_at,
             updated_at,
             published_at,
             last_stream_version
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (account_id, instrument_id) DO UPDATE
           SET payment_method_category = EXCLUDED.payment_method_category,
               display_label = EXCLUDED.display_label,
               confirmation_experience = EXCLUDED.confirmation_experience,
               readiness = EXCLUDED.readiness,
               checkout_eligible = EXCLUDED.checkout_eligible,
               is_default = EXCLUDED.is_default,
               removed_at = EXCLUDED.removed_at,
               created_at = EXCLUDED.created_at,
               updated_at = EXCLUDED.updated_at,
               published_at = EXCLUDED.published_at,
               last_stream_version = EXCLUDED.last_stream_version
           WHERE checkout_payment_affordance_pages.last_stream_version < EXCLUDED.last_stream_version";

/// The instrument members the incumbent binds, in placeholder order after
/// the account id.
pub const INSTRUMENT_MEMBERS: [&str; 10] = [
    "instrumentId",
    "paymentMethodCategory",
    "displayLabel",
    "confirmationExperience",
    "readiness",
    "checkoutEligible",
    "isDefault",
    "removedAt",
    "createdAt",
    "updatedAt",
];

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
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

/// The incumbent's `for...of` over `savedCheckoutInstruments` throws: the
/// value is not iterable (absent, null, a number, boolean or object), or an
/// element is null. Its strict-per-stream policy quarantines the stream, and
/// so does this port.
#[derive(Debug, PartialEq, Eq)]
pub struct Poison;

/// The account snapshot upsert, or `None` for another type.
pub fn account(row: &Fact) -> Result<Option<Statement>, Refusal> {
    if row.kind != PUBLISHED {
        return Ok(None);
    }
    let data = object(&row.payload)?;
    Ok(Some(Statement {
        sql: ACCOUNT,
        values: vec![
            bind(data.get("accountId"), "accountId")?,
            bind(data.get("publishedAt"), "publishedAt")?,
            Some(row.version.to_string()),
        ],
    }))
}

/// The clear of the account's instruments, once the snapshot advanced.
pub fn clear(row: &Fact) -> Result<Statement, Refusal> {
    let data = object(&row.payload)?;
    Ok(Statement {
        sql: CLEAR,
        values: vec![bind(data.get("accountId"), "accountId")?],
    })
}

/// The elements the incumbent's loop visits, or the throw it reaches. A
/// string iterates its code points; each is a primitive with none of the
/// instrument members.
pub fn instruments(row: &Fact) -> Result<Vec<Value>, Poison> {
    let items = match row.payload.get("savedCheckoutInstruments") {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::String(s)) => s.chars().map(|c| Value::String(c.to_string())).collect(),
        _ => return Err(Poison),
    };
    if items.iter().any(Value::is_null) {
        return Err(Poison);
    }
    Ok(items)
}

/// One instrument's upsert. A member of a non-object element is undefined.
pub fn instrument(row: &Fact, item: &Value) -> Result<Statement, Refusal> {
    let data = object(&row.payload)?;
    let mut values = vec![bind(data.get("accountId"), "accountId")?];
    for name in INSTRUMENT_MEMBERS {
        values.push(bind(item.as_object().and_then(|i| i.get(name)), name)?);
    }
    values.push(bind(data.get("publishedAt"), "publishedAt")?);
    values.push(Some(row.version.to_string()));
    Ok(Statement {
        sql: INSTRUMENT,
        values,
    })
}

fn object(payload: &Value) -> Result<&serde_json::Map<String, Value>, Refusal> {
    payload.as_object().ok_or(Refusal::Data)
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind(name)),
    })
}

/// JavaScript's `String(n)`.
fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
