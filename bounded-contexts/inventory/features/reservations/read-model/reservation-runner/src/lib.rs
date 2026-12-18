//! The leased Inventory reservation replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored fact becomes the incumbent
//! `buildInventoryReservationProjectionHandlers` write with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-reservation-projection";
pub const PROJECTION: &str = "inventory-reservation-projection";
pub const CHECKPOINT: &str = "inventory-reservation-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-reservation-projection";
pub const CONFIRMED: &str = "inventory.reservation.confirmed";
pub const REJECTED: &str = "inventory.reservation.rejected";
pub const RELEASED: &str = "inventory.reservation.released";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [CONFIRMED, REJECTED, RELEASED];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["inventory_reservation_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE inventory_reservation_pages";
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
    target: "inventory",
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
    rejected: "reservation mutation rejected",
    interrupted: "reservation transaction interrupted",
};

pub const CONFIRM: &str = "INSERT INTO inventory_reservation_pages (
           reservation_request_id,
           order_id,
           seller_account_id,
           inventory_item_id,
           quantity,
           hold_id,
           status,
           rejection_reason,
           released_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'confirmed', NULL, NULL, $7)
         ON CONFLICT (reservation_request_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             seller_account_id = EXCLUDED.seller_account_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             quantity = EXCLUDED.quantity,
             hold_id = EXCLUDED.hold_id,
             status = EXCLUDED.status,
             rejection_reason = EXCLUDED.rejection_reason,
             released_at = EXCLUDED.released_at,
             updated_at = EXCLUDED.updated_at";

pub const REJECT: &str = "INSERT INTO inventory_reservation_pages (
           reservation_request_id,
           order_id,
           seller_account_id,
           inventory_item_id,
           quantity,
           hold_id,
           status,
           rejection_reason,
           released_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, NULL, 'rejected', $6, NULL, $7)
         ON CONFLICT (reservation_request_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             seller_account_id = EXCLUDED.seller_account_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             quantity = EXCLUDED.quantity,
             hold_id = EXCLUDED.hold_id,
             status = EXCLUDED.status,
             rejection_reason = EXCLUDED.rejection_reason,
             released_at = EXCLUDED.released_at,
             updated_at = EXCLUDED.updated_at";

pub const RELEASE: &str = "UPDATE inventory_reservation_pages
         SET status = 'released',
             released_at = $2,
             updated_at = $2
         WHERE reservation_request_id = $1";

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

/// The incumbent's write for the stored fact, or `None` for any other type.
pub fn statement(row: &Fact) -> Result<Option<Statement>, Refusal> {
    plan(&row.kind, &row.payload, &row.recorded_at)
}

/// The incumbent handler for `kind`: its one statement with the payload
/// members it binds, and `event.timing.recordedAt` for a confirmation or
/// rejection. A release binds the payload's own `releasedAt`.
pub fn plan(kind: &str, data: &Value, recorded_at: &str) -> Result<Option<Statement>, Refusal> {
    let sql = match kind {
        CONFIRMED => CONFIRM,
        REJECTED => REJECT,
        RELEASED => RELEASE,
        _ => return Ok(None),
    };
    if !data.is_object() {
        return Err(Refusal::Data);
    }
    let member = |name: &'static str| bind(data.get(name), name);
    let values = match kind {
        RELEASED => vec![member("reservationRequestId")?, member("releasedAt")?],
        _ => vec![
            member("reservationRequestId")?,
            member("orderId")?,
            member("sellerAccountId")?,
            member("inventoryItemId")?,
            member("quantity")?,
            member(if kind == CONFIRMED {
                "holdId"
            } else {
                "reason"
            })?,
            Some(recorded_at.to_owned()),
        ],
    };
    Ok(Some(Statement { sql, values }))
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
