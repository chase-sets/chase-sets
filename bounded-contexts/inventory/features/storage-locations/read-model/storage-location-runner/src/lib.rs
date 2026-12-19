//! The leased Inventory storage location replay pass, its reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored fact becomes the incumbent
//! `buildStorageLocationProjectionHandlers` write with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-storage-location-projection";
pub const PROJECTION: &str = "inventory-storage-location-projection";
pub const CHECKPOINT: &str = "inventory-storage-location-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-storage-location-projection";
pub const CREATED: &str = "inventory.storage-location.created";
pub const UPDATED: &str = "inventory.storage-location.updated";
pub const ARCHIVED: &str = "inventory.storage-location.archived";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [ARCHIVED, CREATED, UPDATED];
/// The group's `ownedTables`.
pub const OWNED_TABLES: &[&str] = &["inventory_storage_locations"];
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];

/// Inventory's linked read-model reset for this group (`buildInventoryProjectionGroups`
/// and `resetStorageLocationProjection`): lock the four linked tables, refuse
/// while any item exists, then delete every location.
pub const RESET_LOCK: &str = "LOCK TABLE inventory_storage_locations, inventory_items,
          inventory_holds, inventory_restock_decisions IN SHARE ROW EXCLUSIVE MODE";
pub const RESET_CHILDREN: &str = "SELECT item_id FROM inventory_items LIMIT 1";
pub const RESET_DELETE: &str = "DELETE FROM inventory_storage_locations";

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
    rejected: "storage location mutation rejected",
    interrupted: "storage location transaction interrupted",
};

pub const UPSERT: &str = "INSERT INTO inventory_storage_locations (
           storage_location_id,
           account_id,
           name,
           description,
           ship_from_code,
           ship_from_address,
           is_archived,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, false, $7)
         ON CONFLICT (storage_location_id) DO UPDATE
         SET account_id = $2,
             name = $3,
             description = $4,
             ship_from_code = $5,
             ship_from_address = $6,
             is_archived = false,
             updated_at = $7";

pub const UPDATE: &str = "UPDATE inventory_storage_locations
         SET name = $2,
             description = $3,
             ship_from_code = $4,
             ship_from_address = $5,
             updated_at = $6
         WHERE storage_location_id = $1";

pub const ARCHIVE: &str = "UPDATE inventory_storage_locations
         SET is_archived = true,
             updated_at = $2
         WHERE storage_location_id = $1";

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
    plan(&row.kind, &row.payload, &row.recorded_at)
}

/// The incumbent handler for `kind`: its one statement with the payload
/// members and `event.timing.recordedAt` it binds.
pub fn plan(kind: &str, data: &Value, recorded_at: &str) -> Result<Option<Statement>, Refusal> {
    let sql = match kind {
        CREATED => UPSERT,
        UPDATED => UPDATE,
        ARCHIVED => ARCHIVE,
        _ => return Ok(None),
    };
    if !data.is_object() {
        return Err(Refusal::Data);
    }
    let member = |name: &'static str| bind(data.get(name), name);
    // `JSON.stringify(shipFromAddress)`: undefined stays undefined (NULL), any
    // other value becomes its JSON text, arrays included.
    let address = || data.get("shipFromAddress").map(stringify);
    let at = Some(recorded_at.to_owned());
    let values = match kind {
        CREATED => vec![
            member("storageLocationId")?,
            member("accountId")?,
            member("name")?,
            member("description")?,
            member("shipFromCode")?,
            address(),
            at,
        ],
        UPDATED => vec![
            member("storageLocationId")?,
            member("name")?,
            member("description")?,
            member("shipFromCode")?,
            address(),
            at,
        ],
        _ => vec![member("storageLocationId")?, at],
    };
    Ok(Some(Statement { sql, values }))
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
