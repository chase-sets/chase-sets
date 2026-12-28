//! The leased Ordering inventory supply input projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored Inventory item
//! or hold fact becomes the statements of the incumbent
//! `buildOrderingInventorySupplyProjectionHandlers`, in its order and with
//! the values node-postgres would bind. See the README for what it does not
//! cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "ordering.inventory-supply-input-projection";
pub const PROJECTION: &str = "ordering-inventory-supply-input-projection";
pub const CHECKPOINT: &str = "ordering-inventory-supply-input-projection:inventory:v1";
pub const LEASE: &str = "projection-group:ordering.ordering-inventory-supply-input-projection";
pub const ITEM_CREATED: &str = "inventory.item.created";
pub const ITEM_ADJUSTED: &str = "inventory.item.adjusted";
pub const AUTHORITY_CLAIMED: &str = "inventory.item.stock-authority-claimed";
pub const OFFLINE_SALE: &str = "inventory.item.offline-sale-recorded";
pub const HOLD_PLACED: &str = "inventory.hold.placed";
pub const HOLD_CONVERTED: &str = "inventory.hold.converted";
pub const HOLD_EXTENDED: &str = "inventory.hold.extended";
pub const HOLD_RELEASED: &str = "inventory.hold.released";
pub const HOLD_EXPIRED: &str = "inventory.hold.expired";
pub const HOLD_CONSUMED: &str = "inventory.hold.consumed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    ITEM_CREATED,
    ITEM_ADJUSTED,
    AUTHORITY_CLAIMED,
    OFFLINE_SALE,
    HOLD_PLACED,
    HOLD_CONVERTED,
    HOLD_EXTENDED,
    HOLD_RELEASED,
    HOLD_EXPIRED,
    HOLD_CONSUMED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "ordering_inventory_item_inputs",
    "ordering_inventory_hold_inputs",
    "ordering_inventory_pending_hold_claims",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
    target: "ordering",
    version: 1,
    revision: 2,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "ordering inventory supply mutation rejected",
    interrupted: "ordering inventory supply transaction interrupted",
};

// The incumbent's statement templates, verbatim: node-postgres sends the
// template text as written.

/// `markOrderingInventoryHoldTerminal`, for a released, expired or consumed hold.
pub const HOLD_TERMINAL_SQL: &str = r#"UPDATE ordering_inventory_hold_inputs
     SET status = $2,
         released_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE hold_id = $1
       AND last_stream_version < $5"#;

/// `advanceInventoryItemVersion`.
pub const ADVANCE_SQL: &str = r#"UPDATE ordering_inventory_item_inputs
     SET last_stream_version = $2
     WHERE item_id = $1
       AND last_stream_version < $2"#;

/// `inventory.item.created`.
pub const ITEM_CREATED_SQL: &str = r#"INSERT INTO ordering_inventory_item_inputs (
           item_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           total_quantity,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (item_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             total_quantity = EXCLUDED.total_quantity,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE ordering_inventory_item_inputs.last_stream_version < EXCLUDED.last_stream_version"#;

/// `inventory.item.adjusted`.
pub const ITEM_ADJUSTED_SQL: &str = r#"UPDATE ordering_inventory_item_inputs
         SET total_quantity = GREATEST(total_quantity + $2, 0),
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4"#;

/// A hold-placement claim's check for its hold.
pub const HOLD_KNOWN_SQL: &str = r#"SELECT 1 FROM ordering_inventory_hold_inputs
           WHERE hold_id = $1 AND item_id = $2"#;

/// A hold-placement claim whose hold has not arrived yet.
pub const PENDING_CLAIM_SQL: &str = r#"INSERT INTO ordering_inventory_pending_hold_claims (hold_id, item_id, item_stream_version)
             VALUES ($1, $2, $3)
             ON CONFLICT (hold_id) DO UPDATE SET item_stream_version = EXCLUDED.item_stream_version
             WHERE ordering_inventory_pending_hold_claims.item_id = EXCLUDED.item_id
               AND ordering_inventory_pending_hold_claims.item_stream_version < EXCLUDED.item_stream_version"#;

/// `inventory.hold.placed`.
pub const HOLD_PLACED_SQL: &str = r#"INSERT INTO ordering_inventory_hold_inputs (
           hold_id,
           item_id,
           seller_account_id,
           quantity,
           status,
           released_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, 'active', NULL, $5, $6)
         ON CONFLICT (hold_id) DO UPDATE
         SET item_id = EXCLUDED.item_id,
             seller_account_id = EXCLUDED.seller_account_id,
             quantity = EXCLUDED.quantity,
             status = EXCLUDED.status,
             released_at = EXCLUDED.released_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE ordering_inventory_hold_inputs.last_stream_version < EXCLUDED.last_stream_version"#;

/// `inventory.hold.placed`'s second statement: the claim it settles.
pub const CLAIM_RESOLVED_SQL: &str = r#"WITH claim AS (
           DELETE FROM ordering_inventory_pending_hold_claims
           WHERE hold_id = $1 AND item_id = $2
           RETURNING item_id, item_stream_version
         )
         UPDATE ordering_inventory_item_inputs AS item
         SET last_stream_version = claim.item_stream_version
         FROM claim
         WHERE item.item_id = claim.item_id
           AND item.last_stream_version < claim.item_stream_version"#;

/// `inventory.hold.converted` and `.extended` share this text.
pub const HOLD_TOUCHED_SQL: &str = r#"UPDATE ordering_inventory_hold_inputs
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// The incumbent handler's writes for a fact.
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    /// These statements, in order.
    Run(Vec<Statement>),
    /// A hold-placement claim: read whether the hold is known (`known`);
    /// with no row record the pending claim, otherwise advance the item.
    Claim {
        known: Statement,
        pending: Statement,
        advance: Statement,
    },
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls rather than write a
    /// different text.
    Bind(&'static str),
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}

/// The incumbent's writes for a stored fact, or `None` for another type.
/// `recorded_at` is `event.timing.recordedAt`.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |key: &'static str| bind(data, key);
    let recorded = Some(row.recorded_at.clone());
    let version = Some(row.version.to_string());
    let one = |sql, values| Plan::Run(vec![Statement { sql, values }]);
    let advance = |item: Option<String>| Statement {
        sql: ADVANCE_SQL,
        values: vec![item, version.clone()],
    };
    let terminal = |status: &str, at: &'static str| -> Result<Plan, Stop> {
        Ok(one(
            HOLD_TERMINAL_SQL,
            vec![
                member("holdId")?,
                Some(status.to_owned()),
                member(at)?,
                recorded.clone(),
                version.clone(),
            ],
        ))
    };
    Ok(Some(match kind {
        ITEM_CREATED => one(
            ITEM_CREATED_SQL,
            vec![
                member("itemId")?,
                member("accountId")?,
                member("catalogItemId")?,
                member("productId")?,
                member("totalQuantity")?,
                recorded,
                version,
            ],
        ),
        ITEM_ADJUSTED => one(
            ITEM_ADJUSTED_SQL,
            vec![
                member("itemId")?,
                member("quantityDelta")?,
                recorded,
                version,
            ],
        ),
        AUTHORITY_CLAIMED => {
            let item = member("itemId")?;
            // Only the string `hold-placement` (strict equality) checks the hold.
            if data.get("operation").and_then(Value::as_str) == Some("hold-placement") {
                let hold = member("authorityRef")?;
                Plan::Claim {
                    known: Statement {
                        sql: HOLD_KNOWN_SQL,
                        values: vec![hold.clone(), item.clone()],
                    },
                    pending: Statement {
                        sql: PENDING_CLAIM_SQL,
                        values: vec![hold, item.clone(), version.clone()],
                    },
                    advance: advance(item),
                }
            } else {
                Plan::Run(vec![advance(item)])
            }
        }
        OFFLINE_SALE => Plan::Run(vec![advance(member("itemId")?)]),
        HOLD_PLACED => {
            let hold = member("holdId")?;
            let item = member("itemId")?;
            Plan::Run(vec![
                Statement {
                    sql: HOLD_PLACED_SQL,
                    values: vec![
                        hold.clone(),
                        item.clone(),
                        member("accountId")?,
                        member("quantity")?,
                        recorded,
                        version,
                    ],
                },
                Statement {
                    sql: CLAIM_RESOLVED_SQL,
                    values: vec![hold, item],
                },
            ])
        }
        HOLD_CONVERTED | HOLD_EXTENDED => {
            one(HOLD_TOUCHED_SQL, vec![member("holdId")?, recorded, version])
        }
        HOLD_RELEASED => terminal("released", "releasedAt")?,
        HOLD_CONSUMED => terminal("consumed", "consumedAt")?,
        _ => terminal("expired", "expiredAt")?,
    }))
}
