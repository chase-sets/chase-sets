//! The leased Inventory item replay pass, its reset-and-replay recovery and
//! the operator's blocked-stream retry. No bootstrap, wake or readiness. Each
//! stored fact becomes the incumbent `buildInventoryItemProjectionHandlers`
//! write with the values node-postgres would bind. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-item-projection";
pub const PROJECTION: &str = "inventory-item-projection";
pub const CHECKPOINT: &str = "inventory-item-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-item-projection";
pub const ADJUSTED: &str = "inventory.item.adjusted";
pub const CREATED: &str = "inventory.item.created";
pub const CLAIMED: &str = "inventory.item.stock-authority-claimed";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [ADJUSTED, CREATED, CLAIMED];
/// The group's `ownedTables`.
pub const OWNED_TABLES: &[&str] = &["inventory_items"];
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];

/// Inventory's linked read-model reset for this group (`buildInventoryProjectionGroups`
/// and `resetInventoryItemProjection`): lock the four linked tables, refuse
/// while any hold or restock decision exists, refuse while a stored creation
/// names a storage location the location projection lacks, then delete every
/// item.
pub const RESET_LOCK: &str = "LOCK TABLE inventory_storage_locations, inventory_items,
          inventory_holds, inventory_restock_decisions IN SHARE ROW EXCLUSIVE MODE";
pub const RESET_CHILDREN: &str = "SELECT item_id FROM inventory_holds UNION ALL SELECT item_id FROM inventory_restock_decisions LIMIT 1";
pub const RESET_MISSING: &str =
    "SELECT event.payload->>'storageLocationId' AS parent_id FROM event_store_events event
     WHERE event.event_type = 'inventory.item.created'
       AND NOT EXISTS (SELECT 1 FROM inventory_storage_locations location
                       WHERE location.storage_location_id = event.payload->>'storageLocationId')
     ORDER BY event.global_position LIMIT 1";
pub const RESET_DELETE: &str = "DELETE FROM inventory_items";

/// The creation's storage location foreign key. The incumbent rethrows its
/// violation as a transient error, so the fact waits for the location projection.
pub const MISSING_LOCATION: (&str, &str) = ("23503", "inventory_items_storage_location_id_fkey");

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
    rejected: "item mutation rejected",
    interrupted: "item transaction interrupted",
};

pub const CREATE: &str = "INSERT INTO inventory_items (
           item_id,
           account_id,
           catalog_catalog_item_id,
           product_id,
           selected_options,
           graded_card,
           storage_location_id,
           total_quantity,
           last_stream_version,
           acquisition_cost_amount,
           acquisition_cost_currency_code,
           created_at,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
         ON CONFLICT (item_id) DO UPDATE
         SET account_id = $2,
             catalog_catalog_item_id = $3,
             product_id = $4,
             selected_options = $5,
             graded_card = $6,
             storage_location_id = $7,
             total_quantity = $8,
             last_stream_version = $9,
             acquisition_cost_amount = $10,
             acquisition_cost_currency_code = $11,
             updated_at = $12
         WHERE inventory_items.last_stream_version < $9";

pub const ADJUST: &str = "UPDATE inventory_items
         SET total_quantity = total_quantity + $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4";

pub const CLAIM: &str = "UPDATE inventory_items
         SET last_stream_version = $2,
             updated_at = $3
         WHERE item_id = $1
           AND last_stream_version < $2";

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
    /// A payload object bound directly to a text, numeric or timestamp
    /// parameter, which node-postgres sends as its `JSON.stringify` text in
    /// the member order JavaScript gives the parsed jsonb. This port does not
    /// rebuild that order; the group stalls until an operator hands it back.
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
    Ok(Some(match row.kind.as_str() {
        CREATED => Statement {
            sql: CREATE,
            values: vec![
                member("itemId")?,
                member("accountId")?,
                member("catalogItemId")?,
                member("productId")?,
                // `JSON.stringify(Array.isArray(selectedOptions) ? selectedOptions : [])`
                Some(match data.get("selectedOptions") {
                    Some(options @ Value::Array(_)) => js::stringify(options),
                    _ => "[]".into(),
                }),
                // `gradedCard === null || typeof gradedCard !== "object" ? null : JSON.stringify(gradedCard)`:
                // an array is an object here.
                data.get("gradedCard")
                    .filter(|card| matches!(card, Value::Object(_) | Value::Array(_)))
                    .map(js::stringify),
                member("storageLocationId")?,
                member("totalQuantity")?,
                version(),
                member("acquisitionCostAmount")?,
                member("acquisitionCostCurrencyCode")?,
                at(),
            ],
            retry: Some(MISSING_LOCATION),
        },
        ADJUSTED => Statement {
            sql: ADJUST,
            values: vec![member("itemId")?, member("quantityDelta")?, at(), version()],
            retry: None,
        },
        CLAIMED => Statement {
            sql: CLAIM,
            values: vec![member("itemId")?, version(), at()],
            retry: None,
        },
        _ => return Ok(None),
    }))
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
