//! Inventory's channel stock allocation projection as a pure plan: one stored
//! `inventory.channel-stock-allocation.set` fact becomes the incumbent
//! handler's single upsert with the values node-postgres would bind. This
//! crate opens no connection, registers no runner and moves no checkpoint.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SUBSCRIPTION: &str = "inventory.inventory-channel-stock-allocation-projection";
pub const PROJECTION: &str = "inventory-channel-stock-allocation-projection";
pub const CHECKPOINT: &str = "inventory-channel-stock-allocation-projection:inventory:v1";
pub const EVENT_TYPE: &str = "inventory.channel-stock-allocation.set";

/// A stored fact as the incumbent handler receives it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(rename = "type")]
    pub event_type: String,
    pub stream_version: f64,
    pub data: Value,
}

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq, Serialize)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array, which node-postgres binds as a PostgreSQL array
    /// literal. This port does not build those; the group stalls until an
    /// operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly to a text parameter whose
    /// `JSON.stringify` text depends on member order (an object with more
    /// than one member, at any depth). JavaScript orders the parsed jsonb's
    /// members differently from this port, so the group stalls until an
    /// operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

pub const UPSERT: &str = "INSERT INTO inventory_channel_stock_allocations
           (account_id,inventory_item_id,mode,partitions,set_at,allocation_revision)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6)
         ON CONFLICT (inventory_item_id) DO UPDATE SET
           account_id=EXCLUDED.account_id, mode=EXCLUDED.mode, partitions=EXCLUDED.partitions,
           set_at=EXCLUDED.set_at, allocation_revision=EXCLUDED.allocation_revision
         WHERE inventory_channel_stock_allocations.allocation_revision < EXCLUDED.allocation_revision";

/// The incumbent's write for `event`, or `None` for any other fact type.
pub fn plan(event: &Event) -> Result<Option<Statement>, Refusal> {
    if event.event_type != EVENT_TYPE {
        return Ok(None);
    }
    if !event.data.is_object() {
        return Err(Refusal::Data);
    }
    let member = |name: &'static str| bind(event.data.get(name), name);
    let partitions = event.data.get("partitions").map(stringify);
    Ok(Some(Statement {
        sql: UPSERT,
        values: vec![
            member("accountId")?,
            member("inventoryItemId")?,
            member("mode")?,
            partitions,
            member("setAt")?,
            Some(number(event.stream_version)),
        ],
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
/// non-finite number is `null`). Member
/// order can differ from the incumbent's; the jsonb column does not keep it.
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

#[cfg(test)]
mod tests;
