//! The leased Inventory recovered item replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored fact becomes the incumbent
//! `buildInventoryRecoveredItemProjectionHandlers` write and its audit row,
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

pub const SUBSCRIPTION: &str = "inventory.inventory-recovered-item-projection";
pub const PROJECTION: &str = "inventory-recovered-item-projection";
pub const CHECKPOINT: &str = "inventory-recovered-item-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-recovered-item-projection";
pub const REVIEW_COMPLETED_V1: &str = "inventory.recovered-item.authenticity-review-completed.v1";
pub const REVIEW_REQUIRED_V1: &str = "inventory.recovered-item.authenticity-review-required.v1";
pub const CREATED_V1: &str = "inventory.recovered-item.created.v1";
pub const DISPOSED_V1: &str = "inventory.recovered-item.disposed.v1";
pub const AUTHORITY_V1: &str = "inventory.recovered-item.disposition-authority-recorded.v1";
pub const DECIDED_V1: &str = "inventory.recovered-item.disposition-decided.v1";
pub const IDENTIFIED_V1: &str = "inventory.recovered-item.identified.v1";
pub const INSPECTED_V1: &str = "inventory.recovered-item.inspection-completed.v1";
pub const MERGED_V1: &str = "inventory.recovered-item.merged.v1";
pub const SELLABLE_V1: &str = "inventory.recovered-item.sellable.v1";
pub const CORRECTED_V1: &str = "inventory.recovered-item.source-corrected.v1";
pub const TRANSFERRED_V1: &str = "inventory.recovered-item.transferred.v1";
pub const VALUE_V1: &str = "inventory.recovered-item.value-reported.v1";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 13] = [
    REVIEW_COMPLETED_V1,
    REVIEW_REQUIRED_V1,
    CREATED_V1,
    DISPOSED_V1,
    AUTHORITY_V1,
    DECIDED_V1,
    IDENTIFIED_V1,
    INSPECTED_V1,
    MERGED_V1,
    SELLABLE_V1,
    CORRECTED_V1,
    TRANSFERRED_V1,
    VALUE_V1,
];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "inventory_recovered_items",
    "inventory_recovered_item_audit",
    "inventory_recovered_item_values",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE inventory_recovered_items, inventory_recovered_item_audit, inventory_recovered_item_values";
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];
/// The text the incumbent's `event.streamId.replace` removes, first occurrence only.
pub const STREAM_ID_PREFIX: &str = "inventory.recovered-item-";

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
    rejected: "recovered item mutation rejected",
    interrupted: "recovered item transaction interrupted",
};

pub const AUDIT: &str = "INSERT INTO inventory_recovered_item_audit (
       event_id, recovered_item_id, action, actor_user_id, evidence_references,
       payload, occurred_at, stream_version
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
     ON CONFLICT (event_id) DO NOTHING";

pub const CREATE: &str = "INSERT INTO inventory_recovered_items (
           recovered_item_id, return_shipment_id, remedy_id, custody_location_id,
           custody_identifier, evidence_references, status, received_at, updated_at, last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
         ON CONFLICT (recovered_item_id) DO UPDATE
         SET return_shipment_id = EXCLUDED.return_shipment_id,
             remedy_id = EXCLUDED.remedy_id,
             custody_location_id = EXCLUDED.custody_location_id,
             custody_identifier = EXCLUDED.custody_identifier,
             evidence_references = EXCLUDED.evidence_references,
             status = EXCLUDED.status,
             received_at = EXCLUDED.received_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE inventory_recovered_items.last_stream_version < EXCLUDED.last_stream_version";

pub const IDENTIFY: &str = "UPDATE inventory_recovered_items
         SET catalog_item_id = $2, product_id = $3, selected_options = $4::jsonb,
             status = 'quarantined', updated_at = $5, last_stream_version = $6
         WHERE recovered_item_id = $1 AND last_stream_version < $6";

pub const INSPECT: &str = "UPDATE inventory_recovered_items
         SET condition_grade = $2, status = 'inspection-complete', updated_at = $3, last_stream_version = $4
         WHERE recovered_item_id = $1 AND last_stream_version < $4";

pub const REVIEW_REQUIRED: &str = "UPDATE inventory_recovered_items
         SET authenticity_review_required = true, authenticity_outcome = NULL,
             status = 'authenticity-review', updated_at = $2, last_stream_version = $3
         WHERE recovered_item_id = $1 AND last_stream_version < $3";

pub const REVIEW_COMPLETED: &str = "UPDATE inventory_recovered_items
         SET authenticity_outcome = $2, status = 'inspection-complete', updated_at = $3, last_stream_version = $4
         WHERE recovered_item_id = $1 AND last_stream_version < $4";

pub const AUTHORITY: &str = "UPDATE inventory_recovered_items
         SET disposition_authority = $2::jsonb,
             status = CASE WHEN condition_grade IS NOT NULL AND
               (authenticity_review_required = false OR authenticity_outcome IS NOT NULL)
               THEN 'ready-for-disposition' ELSE status END,
             updated_at = $3, last_stream_version = $4
         WHERE recovered_item_id = $1 AND last_stream_version < $4";

pub const DECIDE: &str = "UPDATE inventory_recovered_items
         SET disposition = $2, target_account_id = $3, storage_location_id = $4,
             updated_at = $5, last_stream_version = $6
         WHERE recovered_item_id = $1 AND last_stream_version < $6";

pub const DISPOSITION_STATUS: &str = "UPDATE inventory_recovered_items
     SET status = $2, sellable_at = CASE WHEN $2 = 'sellable' THEN $3::timestamptz ELSE sellable_at END,
         updated_at = $3, last_stream_version = $4
     WHERE recovered_item_id = $1 AND last_stream_version < $4";

pub const VALUE: &str = "INSERT INTO inventory_recovered_item_values (
           recovery_id, recovered_item_id, remedy_id, recovery_type, gross_amount,
           cost_amount, currency_code, policy_version, evidence_references, recorded_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
         ON CONFLICT (recovery_id) DO NOTHING";

pub const CORRECT: &str = "UPDATE inventory_recovered_items
         SET return_shipment_id = $2, updated_at = $3, last_stream_version = $4
         WHERE recovered_item_id = $1 AND last_stream_version < $4";

pub const MERGE: &str = "UPDATE inventory_recovered_items
         SET status = 'merged', merged_into_recovered_item_id = $2,
             updated_at = $3, last_stream_version = $4
         WHERE recovered_item_id = $1 AND last_stream_version < $4";

/// The handler's write and the audit row that follows it. `None` is SQL
/// NULL, otherwise the text node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
    /// `AUDIT`'s binds except the fourth, the stored actor
    /// (`event.audit.performedByUserId`), which the runner reads from the
    /// source store and inserts at [`ACTOR_BIND`].
    pub audit: Vec<Option<String>>,
}

/// The audit bind that carries the stored actor.
pub const ACTOR_BIND: usize = 3;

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

/// The incumbent's writes for the stored fact, or `None` for any other type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Refusal> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data);
    };
    let member = |name: &'static str| bind(data.get(name), name);
    let at = || Some(row.recorded_at.clone());
    let version = || Some(row.version.to_string());
    // `event.streamId.replace("inventory.recovered-item-", "")`
    let from_stream = || Some(row.stream.replacen(STREAM_ID_PREFIX, "", 1));
    let (sql, values, item) = match row.kind.as_str() {
        CREATED_V1 => {
            // `data.observedItemReference === null || data.hasDiscrepancy`
            let awaiting = matches!(data.get("observedItemReference"), Some(Value::Null))
                || data.get("hasDiscrepancy").is_some_and(truthy);
            let item = member("recoveredItemId")?;
            let values = vec![
                item.clone(),
                member("returnShipmentId")?,
                member("remedyId")?,
                member("custodyLocationId")?,
                member("custodyIdentifier")?,
                json(data.get("evidenceReferences")),
                Some(
                    if awaiting {
                        "awaiting-identification"
                    } else {
                        "quarantined"
                    }
                    .into(),
                ),
                member("receivedAt")?,
                at(),
                version(),
            ];
            (CREATE, values, item)
        }
        IDENTIFIED_V1 => {
            let item = from_stream();
            let values = vec![
                item.clone(),
                member("catalogItemId")?,
                member("productId")?,
                json(data.get("selectedOptions")),
                at(),
                version(),
            ];
            (IDENTIFY, values, item)
        }
        INSPECTED_V1 => {
            let item = from_stream();
            let values = vec![item.clone(), member("conditionGrade")?, at(), version()];
            (INSPECT, values, item)
        }
        REVIEW_REQUIRED_V1 => {
            let item = from_stream();
            (REVIEW_REQUIRED, vec![item.clone(), at(), version()], item)
        }
        REVIEW_COMPLETED_V1 => {
            let item = from_stream();
            let values = vec![item.clone(), member("outcome")?, at(), version()];
            (REVIEW_COMPLETED, values, item)
        }
        AUTHORITY_V1 => {
            let item = from_stream();
            let values = vec![
                item.clone(),
                Some(js::stringify(&row.payload)),
                at(),
                version(),
            ];
            (AUTHORITY, values, item)
        }
        DECIDED_V1 => {
            let item = from_stream();
            let values = vec![
                item.clone(),
                member("disposition")?,
                member("targetAccountId")?,
                member("storageLocationId")?,
                at(),
                version(),
            ];
            (DECIDE, values, item)
        }
        SELLABLE_V1 | TRANSFERRED_V1 | DISPOSED_V1 => {
            let status = match row.kind.as_str() {
                SELLABLE_V1 => "sellable",
                TRANSFERRED_V1 => "transferred",
                _ => "disposed",
            };
            let item = member("recoveredItemId")?;
            let values = vec![
                item.clone(),
                Some(status.into()),
                member("occurredAt")?,
                version(),
            ];
            (DISPOSITION_STATUS, values, item)
        }
        VALUE_V1 => {
            let item = member("recoveredItemId")?;
            let values = vec![
                member("recoveryId")?,
                item.clone(),
                member("remedyId")?,
                member("recoveryType")?,
                member("grossAmount")?,
                member("costAmount")?,
                member("currencyCode")?,
                member("policyVersion")?,
                json(data.get("evidenceReferences")),
                member("recordedAt")?,
            ];
            (VALUE, values, item)
        }
        CORRECTED_V1 => {
            let item = from_stream();
            let values = vec![
                item.clone(),
                member("correctedReturnShipmentId")?,
                at(),
                version(),
            ];
            (CORRECT, values, item)
        }
        MERGED_V1 => {
            let item = from_stream();
            let values = vec![
                item.clone(),
                member("canonicalRecoveredItemId")?,
                at(),
                version(),
            ];
            (MERGE, values, item)
        }
        _ => return Ok(None),
    };
    // `audit`: the event id, the recovered item, the event type, the actor
    // (inserted by the runner), the payload's string evidence references, the
    // payload, the fact's occurred time and its stream version.
    let audit = vec![
        Some(row.id.clone()),
        item,
        Some(row.kind.clone()),
        Some(js::stringify(&Value::Array(evidence(data)))),
        Some(js::stringify(&row.payload)),
        Some(row.occurred_at.clone()),
        version(),
    ];
    Ok(Some(Plan { sql, values, audit }))
}

/// `evidenceFrom`: the string entries of an array `evidenceReferences`, else none.
fn evidence(data: &Map<String, Value>) -> Vec<Value> {
    match data.get("evidenceReferences") {
        Some(Value::Array(entries)) => entries.iter().filter(|e| e.is_string()).cloned().collect(),
        _ => Vec::new(),
    }
}

/// `JSON.stringify(value)` into a jsonb parameter: undefined binds NULL,
/// any present value (null included) its JSON text.
fn json(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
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
