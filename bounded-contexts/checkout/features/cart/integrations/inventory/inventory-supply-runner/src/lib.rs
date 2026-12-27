//! The leased Checkout inventory supply replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake or readiness.
//! Each stored Inventory fact becomes the statements of the incumbent
//! `buildCheckoutInventorySupplyProjectionHandlers` with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "checkout.inventory-supply-projection";
pub const PROJECTION: &str = "checkout-inventory-supply-projection";
pub const CHECKPOINT: &str = "checkout-inventory-supply-projection:inventory:v1";
pub const LEASE: &str = "projection-group:checkout.checkout-inventory-supply-projection";
/// The subscription's manifest event types, in its order.
pub const EVENT_TYPES: [&str; 11] = [
    "inventory.item.created",
    "inventory.item.adjusted",
    "inventory.hold.placed",
    "inventory.hold.converted",
    "inventory.hold.extended",
    "inventory.hold.released",
    "inventory.hold.expired",
    "inventory.hold.consumed",
    "inventory.storage-location.created",
    "inventory.storage-location.updated",
    "inventory.storage-location.archived",
];
/// The group's `ownedTables`. Its reset is `replay-only`: no table is cleared.
pub const OWNED_TABLES: &[&str] = &[
    "checkout_supply_items",
    "checkout_supply_locations",
    "checkout_supply_holds",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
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
    rejected: "inventory supply mutation rejected",
    interrupted: "inventory supply transaction interrupted",
};

pub const LOCATION_CREATED: &str = "INSERT INTO checkout_supply_locations (
           storage_location_id,
           account_id,
           name,
           ship_from_code,
           ship_from_address,
           is_archived,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, false, $6)
         ON CONFLICT (storage_location_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           name = EXCLUDED.name,
           ship_from_code = EXCLUDED.ship_from_code,
           ship_from_address = EXCLUDED.ship_from_address,
           is_archived = false,
           updated_at = EXCLUDED.updated_at";

pub const LOCATION_UPDATED: &str = "UPDATE checkout_supply_locations
         SET name = $2,
             ship_from_code = $3,
             ship_from_address = $4,
             updated_at = $5
         WHERE storage_location_id = $1";

pub const LOCATION_ARCHIVED: &str = "UPDATE checkout_supply_locations
         SET is_archived = true,
             updated_at = $2
         WHERE storage_location_id = $1";

pub const ITEM_CREATED: &str = "INSERT INTO checkout_supply_items (
           item_id,
           account_id,
           catalog_catalog_item_id,
           product_id,
           selected_options,
           graded_card,
           storage_location_id,
           total_quantity,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (item_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
           product_id = EXCLUDED.product_id,
           selected_options = EXCLUDED.selected_options,
           graded_card = EXCLUDED.graded_card,
           storage_location_id = EXCLUDED.storage_location_id,
           total_quantity = EXCLUDED.total_quantity,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE checkout_supply_items.last_stream_version < EXCLUDED.last_stream_version";

pub const ITEM_ADJUSTED: &str = "UPDATE checkout_supply_items
         SET total_quantity = total_quantity + $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4";

pub const HOLD_PLACED: &str = "INSERT INTO checkout_supply_holds (
           hold_id,
           item_id,
           quantity,
           status,
           released_at,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, 'active', NULL, $4, $5)
         ON CONFLICT (hold_id) DO UPDATE SET
           item_id = EXCLUDED.item_id,
           quantity = EXCLUDED.quantity,
           status = EXCLUDED.status,
           released_at = EXCLUDED.released_at,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE checkout_supply_holds.last_stream_version < EXCLUDED.last_stream_version";

/// `inventory.hold.converted` and `.extended` share this text.
pub const HOLD_TOUCHED: &str = "UPDATE checkout_supply_holds
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3";

/// `markCheckoutSupplyHoldTerminal`, for a released, expired or consumed hold.
pub const HOLD_TERMINAL: &str = "UPDATE checkout_supply_holds
     SET status = $2,
         released_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE hold_id = $1
       AND last_stream_version < $5
     RETURNING item_id";

/// `recomputeCheckoutSellerOptionSupply`: the seller option rows' counters
/// for one item. It writes `checkout_marketplace_seller_options`, a table the
/// marketplace listing options group owns, as the incumbent does.
pub const RECOMPUTE: &str = "UPDATE checkout_marketplace_seller_options AS o
     SET supply_total_quantity = supply.total_quantity,
         active_held_quantity = COALESCE(holds.held_quantity, 0)
     FROM checkout_supply_items AS supply
     LEFT JOIN (
       SELECT item_id, SUM(quantity)::integer AS held_quantity
       FROM checkout_supply_holds
       WHERE status = 'active'
       GROUP BY item_id
     ) AS holds
       ON holds.item_id = supply.item_id
     WHERE supply.item_id = $1
       AND o.inventory_item_id = supply.item_id";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What follows the first statement.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Recompute the item the payload names, bound as the incumbent binds it.
    Recompute(Option<String>),
    /// Recompute the item the terminal update returned, when it returned one
    /// that is not empty (the incumbent's `if (itemId)`).
    RecomputeReturned,
}

#[derive(Debug, PartialEq)]
pub struct Plan {
    pub first: Statement,
    pub then: Then,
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
    /// A payload object bound directly into a text column. The incumbent
    /// sends `JSON.stringify` of the object in the key order its jsonb payload
    /// parsed to; this port's map orders keys lexically, so it would write
    /// different text. The group stalls until an operator hands it back to
    /// the incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's writes for the stored fact, or `None` for any other type.
pub fn statement(row: &Fact) -> Result<Option<Plan>, Refusal> {
    plan(&row.kind, &row.payload, row.version, &row.recorded_at)
}

/// The incumbent handlers. `recorded_at` is `event.timing.recordedAt`.
pub fn plan(
    kind: &str,
    data: &Value,
    stream_version: i64,
    recorded_at: &str,
) -> Result<Option<Plan>, Refusal> {
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    if !data.is_object() {
        return Err(Refusal::Data);
    }
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = Some(recorded_at.to_owned());
    let version = Some(stream_version.to_string());
    let (sql, values, then) = match kind {
        "inventory.storage-location.created" => (
            LOCATION_CREATED,
            vec![
                member("storageLocationId")?,
                member("accountId")?,
                member("name")?,
                member("shipFromCode")?,
                Some(address(data)),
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
                Some(address(data)),
                recorded,
            ],
            Then::Nothing,
        ),
        "inventory.storage-location.archived" => (
            LOCATION_ARCHIVED,
            vec![member("storageLocationId")?, recorded],
            Then::Nothing,
        ),
        "inventory.item.created" => {
            let item = member("itemId")?;
            // JSON.stringify(Array.isArray(selectedOptions) ? selectedOptions : []).
            let options = match data.get("selectedOptions") {
                Some(list @ Value::Array(_)) => stringify(list),
                _ => "[]".to_owned(),
            };
            // A null or non-object graded card binds NULL; an array is an object.
            let graded = match data.get("gradedCard") {
                Some(card @ (Value::Object(_) | Value::Array(_))) => Some(stringify(card)),
                _ => None,
            };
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
                    version,
                    recorded,
                ],
                Then::Recompute(item),
            )
        }
        "inventory.item.adjusted" => {
            let item = member("itemId")?;
            (
                ITEM_ADJUSTED,
                vec![item.clone(), member("quantityDelta")?, recorded, version],
                Then::Recompute(item),
            )
        }
        "inventory.hold.placed" => {
            let hold = member("holdId")?;
            let item = member("itemId")?;
            (
                HOLD_PLACED,
                vec![hold, item.clone(), member("quantity")?, version, recorded],
                Then::Recompute(item),
            )
        }
        "inventory.hold.converted" | "inventory.hold.extended" => (
            HOLD_TOUCHED,
            vec![member("holdId")?, recorded, version],
            Then::Nothing,
        ),
        "inventory.hold.released" => (
            HOLD_TERMINAL,
            vec![
                member("holdId")?,
                Some("released".to_owned()),
                member("releasedAt")?,
                recorded,
                version,
            ],
            Then::RecomputeReturned,
        ),
        "inventory.hold.consumed" => (
            HOLD_TERMINAL,
            vec![
                member("holdId")?,
                Some("consumed".to_owned()),
                member("consumedAt")?,
                recorded,
                version,
            ],
            Then::RecomputeReturned,
        ),
        _ => (
            HOLD_TERMINAL,
            vec![
                member("holdId")?,
                Some("expired".to_owned()),
                member("expiredAt")?,
                recorded,
                version,
            ],
            Then::RecomputeReturned,
        ),
    };
    Ok(Some(Plan {
        first: Statement { sql, values },
        then,
    }))
}

/// The recompute for an item, bound as given.
pub fn recompute(item: Option<String>) -> Statement {
    Statement {
        sql: RECOMPUTE,
        values: vec![item],
    }
}

/// `JSON.stringify(data.shipFromAddress ?? {})`.
fn address(data: &Value) -> String {
    match data.get("shipFromAddress") {
        None | Some(Value::Null) => "{}".to_owned(),
        Some(value) => stringify(value),
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. No
/// member binds into a jsonb column, so an array or object is refused (see
/// `Refusal`).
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

/// `JSON.stringify` of a value parsed from stored JSON. Numbers take
/// JavaScript's form (`1.0` becomes `1`, integers past 2^53 round, and a
/// non-finite number is `null`). Member order can differ from the
/// incumbent's; the jsonb columns do not keep it.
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
