//! The leased Pricing order input projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Ordering fact becomes the statements of the
//! incumbent `buildPricingOrderingInputProjectionHandlers`, in its order and
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.order-input-projection";
pub const PROJECTION: &str = "pricing-order-input-projection";
pub const CHECKPOINT: &str = "pricing-order-input-projection:ordering:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-order-input-projection";
pub const CREATED: &str = "ordering.order.created";
pub const CANCELLED: &str = "ordering.order.cancelled";
pub const READY: &str = "ordering.order.ready-for-fulfillment-recorded";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [CREATED, CANCELLED, READY];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["pricing_order_signal_lines"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "ordering",
    target: "pricing",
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
    rejected: "pricing order input mutation rejected",
    interrupted: "pricing order input transaction interrupted",
};

/// The incumbent's statements, byte for byte.
pub const DELETE: &str = "DELETE FROM pricing_order_signal_lines WHERE order_id = $1";
pub const INSERT: &str = "INSERT INTO pricing_order_signal_lines (\n             order_id,\n             line_id,\n             buyer_account_id,\n             seller_account_id,\n             catalog_catalog_item_id,\n             product_id,\n             unit_price_amount,\n             quantity,\n             status,\n             ready_for_fulfillment_at,\n             cancelled_at,\n             updated_at\n           ) VALUES (\n             $1, $2, $3, $4, $5, $6, $7, $8, 'pending-payment', NULL, NULL, $9\n           )\n           ON CONFLICT (order_id, line_id) DO UPDATE\n           SET buyer_account_id = EXCLUDED.buyer_account_id,\n               seller_account_id = EXCLUDED.seller_account_id,\n               catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,\n               product_id = EXCLUDED.product_id,\n               unit_price_amount = EXCLUDED.unit_price_amount,\n               quantity = EXCLUDED.quantity,\n               status = EXCLUDED.status,\n               ready_for_fulfillment_at = EXCLUDED.ready_for_fulfillment_at,\n               cancelled_at = EXCLUDED.cancelled_at,\n               updated_at = EXCLUDED.updated_at";
pub const CANCEL: &str = "UPDATE pricing_order_signal_lines\n         SET status = 'cancelled',\n             cancelled_at = $2,\n             updated_at = $2\n         WHERE order_id = $1";
pub const READY_SQL: &str = "UPDATE pricing_order_signal_lines\n         SET status = 'ready-for-fulfillment',\n             ready_for_fulfillment_at = $2,\n             updated_at = $2\n         WHERE order_id = $1";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// One step of the incumbent's handler, in its order. A creation deletes the
/// order's lines, then inserts each line; a later step runs only when every
/// earlier one succeeded.
#[derive(Debug, PartialEq)]
pub enum Step {
    Run(Statement),
    /// The handler throws here: `data.lines` is not iterable, or a line is
    /// null. Its strict-per-stream policy quarantines the stream, and so does
    /// this port.
    Throw(&'static str),
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls here rather than write a
    /// different text.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// The incumbent's steps for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Vec<Step>>, NotAnObject> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    let recorded = || Some(row.recorded_at.clone());
    let mut steps = Vec::new();
    match kind {
        CREATED => {
            let Some(order) = binds(data, &["orderId"], &mut steps) else {
                return Ok(Some(steps));
            };
            steps.push(Step::Run(Statement {
                sql: DELETE,
                values: order,
            }));
            // A line that reads no member: a primitive, an array or a code point.
            let empty = Map::new();
            // `for (const line of data.lines)`: an array's elements, a
            // string's code points (each reads no member), anything else
            // throws.
            let lines: Vec<Option<&Map<String, Value>>> = match data.get("lines") {
                Some(Value::Array(items)) => {
                    let mut lines = Vec::new();
                    for item in items {
                        match item {
                            Value::Null => {
                                lines.push(None);
                                break;
                            }
                            Value::Object(line) => lines.push(Some(line)),
                            _ => lines.push(Some(&empty)),
                        }
                    }
                    lines
                }
                Some(Value::String(s)) => s.chars().map(|_| Some(&empty)).collect(),
                _ => {
                    steps.push(Step::Throw("lines"));
                    return Ok(Some(steps));
                }
            };
            for line in lines {
                // Reading a member of a null line throws.
                let Some(line) = line else {
                    steps.push(Step::Throw("line"));
                    break;
                };
                let mut values = Vec::with_capacity(9);
                for (source, key) in [
                    (data, "orderId"),
                    (line, "lineId"),
                    (data, "buyerAccountId"),
                    (data, "sellerAccountId"),
                    (line, "catalogItemId"),
                    (line, "productId"),
                    (line, "unitPriceAmount"),
                    (line, "quantity"),
                ] {
                    match bind(source, key) {
                        Ok(value) => values.push(value),
                        Err(member) => {
                            steps.push(Step::Stall(member));
                            return Ok(Some(steps));
                        }
                    }
                }
                values.push(recorded());
                steps.push(Step::Run(Statement {
                    sql: INSERT,
                    values,
                }));
            }
        }
        _ => {
            let (sql, at) = if kind == CANCELLED {
                (CANCEL, "cancelledAt")
            } else {
                (READY_SQL, "readyForFulfillmentAt")
            };
            if let Some(values) = binds(data, &["orderId", at], &mut steps) {
                steps.push(Step::Run(Statement { sql, values }));
            }
        }
    }
    Ok(Some(steps))
}

/// The members in bind order, or a stall step at the first this port does
/// not render.
fn binds(
    data: &Map<String, Value>,
    keys: &[&'static str],
    steps: &mut Vec<Step>,
) -> Option<Vec<Option<String>>> {
    let mut values = Vec::with_capacity(keys.len());
    for key in keys {
        match bind(data, key) {
            Ok(value) => values.push(value),
            Err(member) => {
                steps.push(Step::Stall(member));
                return None;
            }
        }
    }
    Some(values)
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, &'static str> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(key),
        Some(value) => Some(js::stringify(value)),
    })
}
