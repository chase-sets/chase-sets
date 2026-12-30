//! The leased Marketplace inventory supply pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, wake or readiness. Each
//! stored Inventory fact becomes the statement of the incumbent
//! `buildMarketplaceInventoryProjectionHandlers` with the values node-postgres
//! would bind. A fact that can change what an item has to sell then reconciles
//! the item's listings as `reconcileInventoryCapacity` does: listings pause
//! until their caps fit, and those it paused are published again once they fit.
//! See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod launch;
pub mod listing;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod readiness;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.inventory-supply-projection";
pub const PROJECTION: &str = "marketplace-inventory-supply-projection";
pub const CHECKPOINT: &str = "marketplace-inventory-supply-projection:inventory:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-inventory-supply-projection";
/// The subscription's manifest event types, in its order.
pub const EVENT_TYPES: [&str; 11] = [
    "inventory.storage-location.created",
    "inventory.storage-location.updated",
    "inventory.storage-location.archived",
    "inventory.item.created",
    "inventory.item.adjusted",
    "inventory.hold.placed",
    "inventory.hold.converted",
    "inventory.hold.extended",
    "inventory.hold.released",
    "inventory.hold.expired",
    "inventory.hold.consumed",
];
/// The group's `ownedTables`. Its reset is `replay-only`: no table is cleared.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_supply_locations",
    "marketplace_supply_items",
    "marketplace_supply_holds",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
    target: "marketplace",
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
    rejected: "marketplace inventory supply mutation rejected",
    interrupted: "marketplace inventory supply transaction interrupted",
};

/// A location row without a version is from a release that wrote none. Its own time then says which facts it holds.
pub const LOCATION_CREATED: &str = "INSERT INTO marketplace_supply_locations (
           storage_location_id,
           account_id,
           name,
           ship_from_code,
           ship_from_address,
           is_archived,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, false, $6, $7)
         ON CONFLICT (storage_location_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           name = EXCLUDED.name,
           ship_from_code = EXCLUDED.ship_from_code,
           ship_from_address = EXCLUDED.ship_from_address,
           is_archived = false,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE marketplace_supply_locations.last_stream_version < EXCLUDED.last_stream_version
           OR (marketplace_supply_locations.last_stream_version IS NULL
             AND marketplace_supply_locations.updated_at <= EXCLUDED.updated_at)";

pub const LOCATION_UPDATED: &str = "UPDATE marketplace_supply_locations
         SET name = $2,
             ship_from_code = $3,
             ship_from_address = $4,
             updated_at = $5,
             last_stream_version = $6
         WHERE storage_location_id = $1
           AND (last_stream_version < $6 OR (last_stream_version IS NULL AND updated_at <= $5))";

pub const LOCATION_ARCHIVED: &str = "UPDATE marketplace_supply_locations
         SET is_archived = true,
             updated_at = $2,
             last_stream_version = $3
         WHERE storage_location_id = $1
           AND (last_stream_version < $3 OR (last_stream_version IS NULL AND updated_at <= $2))";

pub const ITEM_CREATED: &str = "INSERT INTO marketplace_supply_items (
           item_id,
           account_id,
           catalog_catalog_item_id,
           product_id,
           selected_options,
           graded_card,
           storage_location_id,
           total_quantity,
           acquisition_cost_amount,
           acquisition_cost_currency_code,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (item_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
           product_id = EXCLUDED.product_id,
           selected_options = EXCLUDED.selected_options,
           graded_card = EXCLUDED.graded_card,
           storage_location_id = EXCLUDED.storage_location_id,
           total_quantity = EXCLUDED.total_quantity,
           acquisition_cost_amount = EXCLUDED.acquisition_cost_amount,
           acquisition_cost_currency_code = EXCLUDED.acquisition_cost_currency_code,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE marketplace_supply_items.last_stream_version < EXCLUDED.last_stream_version";

pub const ITEM_ADJUSTED: &str = "UPDATE marketplace_supply_items
         SET total_quantity = total_quantity + $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4";

pub const HOLD_PLACED: &str = "INSERT INTO marketplace_supply_holds (
           hold_id,
           account_id,
           item_id,
           quantity,
           purpose,
           source_ref,
           expires_at,
           status,
           released_at,
           release_reason,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', NULL, NULL, $8, $9)
         ON CONFLICT (hold_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           item_id = EXCLUDED.item_id,
           quantity = EXCLUDED.quantity,
           purpose = EXCLUDED.purpose,
           source_ref = EXCLUDED.source_ref,
           expires_at = EXCLUDED.expires_at,
           status = EXCLUDED.status,
           released_at = EXCLUDED.released_at,
           release_reason = EXCLUDED.release_reason,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE marketplace_supply_holds.last_stream_version < EXCLUDED.last_stream_version";

pub const HOLD_CONVERTED: &str = "UPDATE marketplace_supply_holds
         SET purpose = $2,
             source_ref = $3,
             expires_at = $4,
             updated_at = $5,
             last_stream_version = $6
         WHERE hold_id = $1
           AND last_stream_version < $6";

pub const HOLD_EXTENDED: &str = "UPDATE marketplace_supply_holds
         SET expires_at = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE hold_id = $1
           AND last_stream_version < $4";

/// `markMarketplaceSupplyHoldTerminal`, for a released, expired or consumed hold.
pub const HOLD_TERMINAL: &str = "UPDATE marketplace_supply_holds
     SET status = $2,
         released_at = $3,
         release_reason = $4,
         updated_at = $5,
         last_stream_version = $6
     WHERE hold_id = $1
       AND last_stream_version < $6
     RETURNING item_id";

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler, reader or command throws, which quarantines the
    /// stream.
    Poison,
    /// The incumbent stalls here itself, or reads a value no command writes in
    /// a way this port does not repeat. The group stalls until an operator
    /// hands it back.
    Stall,
}

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What follows the statement.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Reconcile the item the payload names, whether or not a row changed.
    Reconcile(Option<String>),
    /// Reconcile the item the terminal update returned, when it returned one
    /// that is not empty.
    ReconcileReturned,
}

#[derive(Debug, PartialEq)]
pub struct Plan {
    pub first: Statement,
    pub then: Then,
}

/// The incumbent's write for the stored fact, or `None` for any other type.
pub fn statement(row: &Fact) -> Result<Option<Plan>, Stop> {
    plan(&row.kind, &row.payload, row.version, &row.recorded_at)
}

/// The incumbent handlers. `recorded_at` is `event.timing.recordedAt`.
pub fn plan(
    kind: &str,
    data: &Value,
    stream_version: i64,
    recorded_at: &str,
) -> Result<Option<Plan>, Stop> {
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    // The incumbent's page read refuses a payload that is not an object before
    // any handler runs, so its group stalls on it.
    if !data.is_object() {
        return Err(Stop::Stall);
    }
    let member = |name: &str| bind(data.get(name));
    let recorded = Some(recorded_at.to_owned());
    let version = Some(stream_version.to_string());
    // `JSON.stringify(undefined)` is undefined, which binds NULL.
    let address = || data.get("shipFromAddress").map(js::stringify);
    let source = || {
        data.get("sourceRef")
            .filter(|v| truthy(v))
            .map(js::stringify)
    };
    let (sql, values, then) = match kind {
        "inventory.storage-location.created" => (
            LOCATION_CREATED,
            vec![
                member("storageLocationId")?,
                member("accountId")?,
                member("name")?,
                member("shipFromCode")?,
                address(),
                version,
                recorded,
            ],
            Then::Nothing,
        ),
        "inventory.storage-location.updated" => (
            LOCATION_UPDATED,
            vec![
                member("storageLocationId")?,
                member("name")?,
                member("shipFromCode")?,
                address(),
                recorded,
                version,
            ],
            Then::Nothing,
        ),
        "inventory.storage-location.archived" => (
            LOCATION_ARCHIVED,
            vec![member("storageLocationId")?, recorded, version],
            Then::Nothing,
        ),
        "inventory.item.created" => {
            let item = item(data)?;
            let options = match data.get("selectedOptions") {
                Some(list @ Value::Array(_)) => js::stringify(list),
                _ => "[]".to_owned(),
            };
            // A null or non-object graded card binds NULL; an array is an object.
            let graded = data
                .get("gradedCard")
                .filter(|card| card.is_object() || card.is_array())
                .map(js::stringify);
            (
                ITEM_CREATED,
                vec![
                    item.clone(),
                    member("accountId")?,
                    member("catalogItemId")?,
                    member("productId")?,
                    Some(options),
                    graded,
                    member("storageLocationId")?,
                    member("totalQuantity")?,
                    member("acquisitionCostAmount")?,
                    member("acquisitionCostCurrencyCode")?,
                    version,
                    recorded,
                ],
                Then::Reconcile(item),
            )
        }
        "inventory.item.adjusted" => {
            let item = item(data)?;
            (
                ITEM_ADJUSTED,
                vec![item.clone(), member("quantityDelta")?, recorded, version],
                // Shipped units leave the total here and their hold in the
                // paired `inventory.hold.consumed`, which reconciles.
                match data.get("reasonCode").and_then(Value::as_str) {
                    Some("sale-consumed") => Then::Nothing,
                    _ => Then::Reconcile(item),
                },
            )
        }
        "inventory.hold.placed" => {
            let item = item(data)?;
            // `holdAnatomyFromPlacedPayload`: a hold placed before purposes
            // existed has one derived from its reason, and nothing else.
            let purpose = data.get("purpose").filter(|v| truthy(v));
            let (purpose, source, expires) = match purpose {
                Some(purpose) => (bind(Some(purpose))?, source(), member("expiresAt")?),
                None => {
                    let ordering = data.get("reason").and_then(Value::as_str);
                    let purpose = match ordering {
                        Some("Ordering commitment") => "order",
                        _ => "manual",
                    };
                    (Some(purpose.to_owned()), None, None)
                }
            };
            (
                HOLD_PLACED,
                vec![
                    member("holdId")?,
                    member("accountId")?,
                    item.clone(),
                    member("quantity")?,
                    purpose,
                    source,
                    expires,
                    version,
                    recorded,
                ],
                Then::Reconcile(item),
            )
        }
        "inventory.hold.converted" => (
            HOLD_CONVERTED,
            vec![
                member("holdId")?,
                member("purpose")?,
                source(),
                member("expiresAt")?,
                recorded,
                version,
            ],
            Then::Nothing,
        ),
        "inventory.hold.extended" => (
            HOLD_EXTENDED,
            vec![member("holdId")?, member("expiresAt")?, recorded, version],
            Then::Nothing,
        ),
        "inventory.hold.released" => (
            HOLD_TERMINAL,
            vec![
                member("holdId")?,
                Some("released".to_owned()),
                member("releasedAt")?,
                member("releaseReason")?,
                recorded,
                version,
            ],
            Then::ReconcileReturned,
        ),
        "inventory.hold.consumed" => (
            HOLD_TERMINAL,
            vec![
                member("holdId")?,
                Some("consumed".to_owned()),
                member("consumedAt")?,
                None,
                recorded,
                version,
            ],
            Then::ReconcileReturned,
        ),
        _ => (
            HOLD_TERMINAL,
            vec![
                member("holdId")?,
                Some("expired".to_owned()),
                member("expiredAt")?,
                Some("checkout-expired".to_owned()),
                recorded,
                version,
            ],
            Then::ReconcileReturned,
        ),
    };
    Ok(Some(Plan {
        first: Statement { sql, values },
        then,
    }))
}

/// The item a payload names. The incumbent binds a number or boolean and then
/// throws on it while it reconciles.
fn item(data: &Value) -> Result<Option<String>, Stop> {
    match data.get("itemId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(item)) => Ok(Some(item.clone())),
        Some(_) => Err(Stop::Stall),
    }
}

/// JavaScript's truthiness of a parsed value.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array would be sent as a PostgreSQL array literal and an object as JSON in
/// its stored key order; no command writes either here, and this port builds
/// neither.
fn bind(value: Option<&Value>) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(scalar @ (Value::Bool(_) | Value::Number(_))) => Some(js::stringify(scalar)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall),
    })
}
