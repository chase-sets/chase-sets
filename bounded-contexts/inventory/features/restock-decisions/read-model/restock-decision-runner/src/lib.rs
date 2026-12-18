//! The leased Inventory restock decision replay pass, its reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored fact becomes the incumbent
//! `buildInventoryRestockDecisionProjectionHandlers` write with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-restock-decision-projection";
pub const PROJECTION: &str = "inventory-restock-decision-projection";
pub const CHECKPOINT: &str = "inventory-restock-decision-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-restock-decision-projection";
pub const PENDING: &str = "inventory.restock-decision.pending";
pub const RECORDED: &str = "inventory.restock-decision.recorded";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 2] = [PENDING, RECORDED];
/// The group's `ownedTables`.
pub const OWNED_TABLES: &[&str] = &["inventory_restock_decisions"];
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];

/// Inventory's linked read-model reset for this group (`buildInventoryProjectionGroups`
/// and `resetInventoryRestockDecisionProjection`): lock the four linked
/// tables, refuse while a stored pending decision names an item the item
/// projection lacks, then delete every decision.
pub const RESET_LOCK: &str = "LOCK TABLE inventory_storage_locations, inventory_items,
          inventory_holds, inventory_restock_decisions IN SHARE ROW EXCLUSIVE MODE";
pub const RESET_MISSING: &str = "SELECT event.payload->>'itemId' AS parent_id FROM event_store_events event
     WHERE event.event_type = 'inventory.restock-decision.pending'
       AND NOT EXISTS (SELECT 1 FROM inventory_items item WHERE item.item_id = event.payload->>'itemId')
     ORDER BY event.global_position LIMIT 1";
pub const RESET_DELETE: &str = "DELETE FROM inventory_restock_decisions";

/// The pending decision's item foreign key. The incumbent rethrows its
/// violation as a transient error, so the fact waits for the item projection.
pub const MISSING_ITEM: (&str, &str) = ("23503", "inventory_restock_decisions_item_id_fkey");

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
    rejected: "restock decision mutation rejected",
    interrupted: "restock decision transaction interrupted",
};

pub const MARK_PENDING: &str = "INSERT INTO inventory_restock_decisions (
           decision_id,
           account_id,
           order_id,
           item_id,
           quantity,
           source,
           source_ref,
           shipment_id,
           return_reason,
           status,
           outcome,
           damage_note,
           pending_at,
           decided_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, 'pending', NULL, NULL, $10, NULL, $11, $12)
         ON CONFLICT (decision_id) DO UPDATE
         SET account_id = EXCLUDED.account_id,
             order_id = EXCLUDED.order_id,
             item_id = EXCLUDED.item_id,
             quantity = EXCLUDED.quantity,
             source = EXCLUDED.source,
             source_ref = EXCLUDED.source_ref,
             shipment_id = EXCLUDED.shipment_id,
             return_reason = EXCLUDED.return_reason,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE inventory_restock_decisions.last_stream_version < EXCLUDED.last_stream_version
           AND inventory_restock_decisions.status = 'pending'";

pub const RECORD: &str = "UPDATE inventory_restock_decisions
         SET status = 'recorded',
             outcome = $2,
             damage_note = $3,
             decided_at = $4,
             updated_at = $5,
             last_stream_version = $6
         WHERE decision_id = $1
           AND last_stream_version < $6";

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
    Ok(Some(match row.kind.as_str() {
        PENDING => Statement {
            sql: MARK_PENDING,
            values: vec![
                member("decisionId")?,
                member("accountId")?,
                member("orderId")?,
                member("itemId")?,
                member("quantity")?,
                member("source")?,
                // `JSON.stringify(data.sourceRef)` into `$7::jsonb`: an absent
                // reference is undefined and binds NULL; any present value,
                // null included, is its JSON text.
                data.get("sourceRef").map(js::stringify),
                member("shipmentId")?,
                member("returnReason")?,
                member("pendingAt")?,
                at(),
                version(),
            ],
            retry: Some(MISSING_ITEM),
        },
        RECORDED => Statement {
            sql: RECORD,
            values: vec![
                member("decisionId")?,
                member("outcome")?,
                member("damageNote")?,
                member("decidedAt")?,
                at(),
                version(),
            ],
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
