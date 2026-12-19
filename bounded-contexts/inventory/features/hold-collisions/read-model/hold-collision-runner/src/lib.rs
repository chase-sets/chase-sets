//! The leased Inventory hold collision replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored fact becomes the incumbent
//! `buildInventoryHoldCollisionProjectionHandlers` upsert with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-hold-collision-projection";
pub const PROJECTION: &str = "inventory-hold-collision-projection";
pub const CHECKPOINT: &str = "inventory-hold-collision-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-hold-collision-projection";
pub const EVENT_TYPE: &str = "inventory.hold-collision-recorded";
pub const EVENT_TYPES: [&str; 1] = [EVENT_TYPE];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["inventory_hold_collisions"];
pub const TRUNCATE: &str = "TRUNCATE TABLE inventory_hold_collisions";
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
    rejected: "hold collision mutation rejected",
    interrupted: "hold collision transaction interrupted",
};

pub const UPSERT: &str = "INSERT INTO inventory_hold_collisions (
           collision_id,
           account_id,
           item_id,
           storage_location_id,
           mode,
           reason,
           requested_quantity,
           applied_quantity,
           refused_quantity,
           held_quantity,
           available_quantity,
           released_hold_quantity,
           affected_orders,
           recorded_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (collision_id) DO UPDATE
         SET account_id = EXCLUDED.account_id,
             item_id = EXCLUDED.item_id,
             storage_location_id = EXCLUDED.storage_location_id,
             mode = EXCLUDED.mode,
             reason = EXCLUDED.reason,
             requested_quantity = EXCLUDED.requested_quantity,
             applied_quantity = EXCLUDED.applied_quantity,
             refused_quantity = EXCLUDED.refused_quantity,
             held_quantity = EXCLUDED.held_quantity,
             available_quantity = EXCLUDED.available_quantity,
             released_hold_quantity = EXCLUDED.released_hold_quantity,
             affected_orders = EXCLUDED.affected_orders,
             recorded_at = EXCLUDED.recorded_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE inventory_hold_collisions.last_stream_version < EXCLUDED.last_stream_version";

/// The members the incumbent binds, in placeholder order, before
/// `affectedOrders`, the payload's `recordedAt` and the stream version.
const MEMBERS: [&str; 12] = [
    "collisionId",
    "accountId",
    "itemId",
    "storageLocationId",
    "mode",
    "reason",
    "requestedQuantity",
    "appliedQuantity",
    "refusedQuantity",
    "heldQuantity",
    "availableQuantity",
    "releasedHoldQuantity",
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
    /// A payload object bound directly to a text parameter whose
    /// `JSON.stringify` text depends on member order (an object with more
    /// than one member, at any depth). JavaScript orders the parsed jsonb's
    /// members differently from this port, so the group stalls until an
    /// operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's write for the stored fact, or `None` for any other type.
pub fn statement(row: &Fact) -> Result<Option<Statement>, Refusal> {
    plan(&row.kind, &row.payload, row.version)
}

/// The incumbent handler: its one upsert with the payload members,
/// `JSON.stringify(affectedOrders)`, the payload's `recordedAt` and
/// `event.streamVersion`.
pub fn plan(kind: &str, data: &Value, stream_version: i64) -> Result<Option<Statement>, Refusal> {
    if kind != EVENT_TYPE {
        return Ok(None);
    }
    if !data.is_object() {
        return Err(Refusal::Data);
    }
    let mut values = Vec::with_capacity(15);
    for name in MEMBERS {
        values.push(bind(data.get(name), name)?);
    }
    // `JSON.stringify(undefined)` is undefined, which binds NULL.
    values.push(data.get("affectedOrders").map(stringify));
    values.push(bind(data.get("recordedAt"), "recordedAt")?);
    values.push(Some(stream_version.to_string()));
    Ok(Some(Statement {
        sql: UPSERT,
        values,
    }))
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`, an
/// object through `JSON.stringify` when its text is order-free.
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind(name)),
        Some(object @ Value::Object(_)) if order_free(object) => Some(stringify(object)),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind(name)),
    })
}

/// Whether `JSON.stringify` text of the value is the same in any member
/// order: no object in it has more than one member.
fn order_free(value: &Value) -> bool {
    match value {
        Value::Object(members) => members.len() <= 1 && members.values().all(order_free),
        Value::Array(items) => items.iter().all(order_free),
        _ => true,
    }
}

/// JavaScript's `String(n)`.
fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}

/// `JSON.stringify` of a value parsed from stored JSON. Numbers take
/// JavaScript's form (`1.0` becomes `1`, integers past 2^53 round, and a
/// non-finite number is `null`). Member order can differ from the
/// incumbent's; the jsonb column does not keep it.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64().filter(|n| n.is_finite()) {
            Some(n) => out.push_str(&number(n)),
            None => out.push_str("null"),
        },
        Value::String(s) => out.push_str(&Value::String(s.clone()).to_string()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(members) => {
            out.push('{');
            for (i, (key, item)) in members.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write(item, out);
            }
            out.push('}');
        }
    }
}
