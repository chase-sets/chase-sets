//! The leased group that keeps the units each Marketplace listing offers, and
//! gives back an order's claim on them once Marketplace has counted the order or
//! the order is cancelled: Marketplace's listing facts and Ordering's own
//! cancellations, both subscriptions under the group's one lease, with its
//! replay-only recovery and the operator's blocked-stream retry of either member.
//! It is a reaction that appends nothing. Each stored fact becomes the statements
//! of `buildOrderingListingQuantityReactionHandlers` with node-postgres's binds.
//! See the README for what this does not cover.
use chase_sets_ordering_order_page_runner::bind;
pub use chase_sets_ordering_order_page_runner::{Statement, Stop};
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "ordering-listing-quantity-reaction";
pub const LEASE: &str = "projection-group:ordering.ordering-listing-quantity-reaction";
pub const MARKETPLACE_KEY: &str = "ordering-listing-quantity-reaction:marketplace:v1";
pub const ORDERING_KEY: &str = "ordering-listing-quantity-reaction:ordering:v1";
/// Each subscription's manifest `order`: Marketplace, then Ordering.
pub const MARKETPLACE_ORDER: u32 = 52;
pub const ORDERING_ORDER: u32 = 53;

pub const CREATED: &str = "marketplace.listing.created";
pub const QUANTITY_CAP_UPDATED: &str = "marketplace.listing.quantity-cap-updated";
pub const PAUSED: &str = "marketplace.listing.paused";
pub const CANCELLED: &str = "ordering.order.cancelled";
/// Each subscription's manifest event types, in its order.
pub const MARKETPLACE_EVENT_TYPES: [&str; 3] = [CREATED, QUANTITY_CAP_UPDATED, PAUSED];
pub const ORDERING_EVENT_TYPES: [&str; 1] = [CANCELLED];
/// The group's `ownedTables`. Its reset is replay-only, so all three are kept.
pub const OWNED_TABLES: &[&str] = &[
    "ordering_listing_quantities",
    "ordering_listing_quantity_claims",
    "ordering_listing_quantity_start",
];
const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "ordering",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        // A reaction applies one event to a transaction.
        checkpoint_stride: NonZeroUsize::new(1).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "ordering listing quantity reaction rejected",
        interrupted: "ordering listing quantity transaction interrupted",
    }
}

pub const SUBSCRIPTION: &str = "ordering.listing-quantity-reaction";
pub const MARKETPLACE: Replay = replay("marketplace", MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);
pub const ORDERING: Replay = replay("ordering", ORDERING_KEY, &ORDERING_EVENT_TYPES);

// The incumbent's statements, byte for byte.
/// What a listing offers, over an older version of its row.
pub const QUANTITY_SQL: &str = r#"INSERT INTO ordering_listing_quantities AS listing (listing_id, quantity, follows_stock, stream_version)
         VALUES ($1, $2, COALESCE($3::boolean, false), $4)
         ON CONFLICT (listing_id) DO UPDATE
         SET quantity = EXCLUDED.quantity,
             follows_stock = COALESCE($3::boolean, listing.follows_stock),
             stream_version = EXCLUDED.stream_version
         WHERE listing.stream_version < EXCLUDED.stream_version"#;
/// The claim of an order Marketplace has counted.
pub const COUNTED_SQL: &str =
    "DELETE FROM ordering_listing_quantity_claims WHERE claim_id = $1 AND listing_id = $2";
/// The first fact recorded after the quantities were first kept: the older
/// listings have been read in.
pub const READY_SQL: &str = r#"UPDATE ordering_listing_quantity_start
       SET ready_at = now()
       WHERE ready_at IS NULL
         AND started_at < $1::timestamptz"#;
/// Every claim of a cancelled order.
pub const CANCELLED_SQL: &str = "DELETE FROM ordering_listing_quantity_claims WHERE claim_id = $1";

/// A member as JavaScript's `if` reads it, bound as node-postgres binds it.
fn truthy(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    match value {
        Some(Value::Bool(false)) => Ok(None),
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => Ok(None),
        Some(Value::String(text)) if text.is_empty() => Ok(None),
        value => bind(value, name),
    }
}

/// The order a fact says Marketplace has counted: `quantityUse?.change === "sold"
/// ? quantityUse.orderId : null`, where there is one.
fn sold(data: &Value) -> Result<Option<String>, Stop> {
    let Some(used) = data.get("quantityUse") else {
        return Ok(None);
    };
    if used.get("change").and_then(Value::as_str) != Some("sold") {
        return Ok(None);
    }
    truthy(used.get("orderId"), "orderId")
}

/// The statements a fact runs, in order. None for a type outside the group's
/// subscriptions.
pub fn plan(row: &Fact) -> Result<Vec<Statement>, Stop> {
    let data = &row.payload;
    if !data.is_object() {
        return Err(Stop::Data);
    }
    let cap = || {
        // `quantity !== null`: a fact without its cap binds one, which the row refuses.
        Ok::<_, Stop>(match data.get("quantityCap") {
            Some(Value::Null) => None,
            cap => Some(bind(cap, "quantityCap")?),
        })
    };
    let follows = || bind(data.get("followsStock"), "followsStock");
    let (quantity, follows, sold) = match row.kind.as_str() {
        CREATED => {
            let follows = follows()?.or_else(|| Some("false".to_owned()));
            (cap()?, follows, None)
        }
        QUANTITY_CAP_UPDATED => (cap()?, follows()?, sold(data)?),
        PAUSED => {
            // A sold-out listing keeps its last cap, but offers nothing.
            let sold_out = data.get("reason").and_then(Value::as_str) == Some("quantity-sold");
            (sold_out.then(|| Some("0".to_owned())), None, sold(data)?)
        }
        CANCELLED => {
            return Ok(vec![Statement {
                sql: CANCELLED_SQL,
                values: vec![bind(data.get("orderId"), "orderId")?],
            }]);
        }
        _ => return Ok(vec![]),
    };
    // `streamId.replace(prefix, "")`: its first occurrence, wherever that is.
    let listing = Some(row.stream.replacen(LISTING_STREAM_PREFIX, "", 1));
    let mut statements = Vec::with_capacity(3);
    if let Some(quantity) = quantity {
        statements.push(Statement {
            sql: QUANTITY_SQL,
            values: vec![
                listing.clone(),
                quantity,
                follows,
                Some(row.version.to_string()),
            ],
        });
    }
    if let Some(order) = sold {
        statements.push(Statement {
            sql: COUNTED_SQL,
            values: vec![Some(order), listing],
        });
    }
    statements.push(Statement {
        sql: READY_SQL,
        values: vec![Some(row.recorded_at.clone())],
    });
    Ok(statements)
}
