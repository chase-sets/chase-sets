//! The leased Inventory hold replay pass, its reset-and-replay recovery and
//! the operator's blocked-stream retry. No bootstrap, wake or readiness. Each
//! stored fact becomes the incumbent `buildInventoryHoldProjectionHandlers`
//! write with the values node-postgres would bind. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-hold-projection";
pub const PROJECTION: &str = "inventory-hold-projection";
pub const CHECKPOINT: &str = "inventory-hold-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-hold-projection";
pub const PLACED: &str = "inventory.hold.placed";
pub const RELEASED: &str = "inventory.hold.released";
pub const CONSUMED: &str = "inventory.hold.consumed";
pub const CONVERTED: &str = "inventory.hold.converted";
pub const EXPIRED: &str = "inventory.hold.expired";
pub const EXTENDED: &str = "inventory.hold.extended";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [CONSUMED, CONVERTED, EXPIRED, EXTENDED, PLACED, RELEASED];
/// The group's `ownedTables`.
pub const OWNED_TABLES: &[&str] = &["inventory_holds"];
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];

/// Inventory's linked read-model reset for this group (`buildInventoryProjectionGroups`
/// and `resetInventoryHoldProjection`): lock the four linked tables, refuse
/// while a stored placement names an item the item projection lacks, then
/// delete every hold.
pub const RESET_LOCK: &str = "LOCK TABLE inventory_storage_locations, inventory_items,
          inventory_holds, inventory_restock_decisions IN SHARE ROW EXCLUSIVE MODE";
pub const RESET_MISSING: &str = "SELECT event.payload->>'itemId' AS parent_id FROM event_store_events event
     WHERE event.event_type = 'inventory.hold.placed'
       AND NOT EXISTS (SELECT 1 FROM inventory_items item WHERE item.item_id = event.payload->>'itemId')
     ORDER BY event.global_position LIMIT 1";
pub const RESET_DELETE: &str = "DELETE FROM inventory_holds";

/// The placement's item foreign key. The incumbent rethrows its violation as
/// a transient error, so the fact waits for the item projection.
pub const MISSING_ITEM: (&str, &str) = ("23503", "inventory_holds_item_id_fkey");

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
    rejected: "hold mutation rejected",
    interrupted: "hold transaction interrupted",
};

pub const PLACE: &str = "INSERT INTO inventory_holds (
           hold_id,
           account_id,
           item_id,
           quantity,
           reason,
           notes,
           purpose,
           source_ref,
           expires_at,
           status,
           created_at,
           updated_at,
           released_at,
           release_reason,
           consumed_at,
           expired_at,
           extension_count,
           last_stream_version
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $10, NULL, NULL, NULL, NULL, 0, $11)
         ON CONFLICT (hold_id) DO UPDATE
         SET account_id = $2,
             item_id = $3,
             quantity = $4,
             reason = $5,
             notes = $6,
             purpose = $7,
             source_ref = $8,
             expires_at = $9,
             status = 'active',
             updated_at = $10,
             released_at = NULL,
             release_reason = NULL,
             consumed_at = NULL,
             expired_at = NULL,
             extension_count = 0,
             last_stream_version = $11
         WHERE inventory_holds.last_stream_version < $11";

pub const RELEASE: &str = "UPDATE inventory_holds
         SET status = 'released',
             updated_at = $2,
             released_at = $3,
             release_reason = $4,
             last_stream_version = $5
         WHERE hold_id = $1
           AND last_stream_version < $5";

pub const CONSUME: &str = "UPDATE inventory_holds
         SET status = 'consumed',
             updated_at = $2,
             consumed_at = $3,
             last_stream_version = $4
         WHERE hold_id = $1
           AND last_stream_version < $4";

pub const CONVERT: &str = "UPDATE inventory_holds
         SET purpose = $2,
             source_ref = $3,
             expires_at = $4,
             updated_at = $5,
             last_stream_version = $6
         WHERE hold_id = $1
           AND status = 'active'
           AND last_stream_version < $6";

pub const EXPIRE: &str = "UPDATE inventory_holds
         SET status = 'expired',
             updated_at = $2,
             released_at = $3,
             release_reason = 'checkout-expired',
             expired_at = $3,
             last_stream_version = $4
         WHERE hold_id = $1
           AND last_stream_version < $4";

pub const EXTEND: &str = "UPDATE inventory_holds
         SET expires_at = $2,
             extension_count = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE hold_id = $1
           AND status = 'active'
           AND last_stream_version < $5";

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value. `retry` names the one
/// rejection the incumbent handler makes transient.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
    pub retry: Option<(&'static str, &'static str)>,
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
    /// A payload object bound directly to a text or timestamp parameter,
    /// which node-postgres sends as its `JSON.stringify` text in the member
    /// order JavaScript gives the parsed jsonb. This port does not rebuild
    /// that order; the group stalls until an operator hands it back.
    ObjectBind(&'static str),
}

/// The incumbent's write for the stored fact, or `None` for any other type.
pub fn statement(row: &Fact) -> Result<Option<Statement>, Refusal> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data);
    };
    let member = |name: &'static str| bind(data.get(name), name);
    let at = || Some(row.recorded_at.clone());
    let version = || Some(row.version.to_string());
    let (sql, values) = match row.kind.as_str() {
        PLACED => {
            let (purpose, source_ref, expires_at, notes) = anatomy(data)?;
            let values = vec![
                member("holdId")?,
                member("accountId")?,
                member("itemId")?,
                member("quantity")?,
                member("reason")?,
                notes,
                purpose,
                source_ref,
                expires_at,
                at(),
                version(),
            ];
            return Ok(Some(Statement {
                sql: PLACE,
                values,
                retry: Some(MISSING_ITEM),
            }));
        }
        RELEASED => (
            RELEASE,
            vec![
                member("holdId")?,
                at(),
                member("releasedAt")?,
                member("releaseReason")?,
                version(),
            ],
        ),
        CONSUMED => (
            CONSUME,
            vec![member("holdId")?, at(), member("consumedAt")?, version()],
        ),
        CONVERTED => (
            CONVERT,
            vec![
                member("holdId")?,
                member("purpose")?,
                json(data.get("sourceRef")),
                member("expiresAt")?,
                at(),
                version(),
            ],
        ),
        EXPIRED => (
            EXPIRE,
            vec![member("holdId")?, at(), member("expiredAt")?, version()],
        ),
        EXTENDED => (
            EXTEND,
            vec![
                member("holdId")?,
                member("expiresAt")?,
                member("extensionCount")?,
                at(),
                version(),
            ],
        ),
        _ => return Ok(None),
    };
    Ok(Some(Statement {
        sql,
        values,
        retry: None,
    }))
}

type Anatomy = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// `holdAnatomyFromPlacedPayload`: purpose, source reference, expiry and
/// notes, each bound as node-postgres would.
fn anatomy(data: &Map<String, Value>) -> Result<Anatomy, Refusal> {
    let purpose = data.get("purpose");
    if purpose.is_some_and(truthy) {
        return Ok((
            bind(purpose, "purpose")?,
            json(data.get("sourceRef")),
            bind(data.get("expiresAt"), "expiresAt")?,
            bind(data.get("notes"), "notes")?,
        ));
    }
    if data.get("reason").and_then(Value::as_str) == Some("Ordering commitment") {
        return Ok((
            Some("order".into()),
            None,
            None,
            bind(data.get("notes"), "notes")?,
        ));
    }
    // `data.notes ?? data.reason`
    let notes = match data.get("notes") {
        None | Some(Value::Null) => data.get("reason"),
        notes => notes,
    };
    Ok((Some("manual".into()), None, None, bind(notes, "notes")?))
}

/// `sourceRef ? JSON.stringify(sourceRef) : null` into a jsonb parameter,
/// which keeps neither member order nor number spelling.
fn json(value: Option<&Value>) -> Option<String> {
    value.filter(|v| truthy(v)).map(js::stringify)
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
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
