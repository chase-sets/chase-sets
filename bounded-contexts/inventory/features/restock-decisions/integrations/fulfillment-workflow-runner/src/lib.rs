//! The leased passes of the two Inventory projections that act on what
//! Fulfillment reports, their reset-and-replay recovery and the operator's
//! blocked-stream retry. No bootstrap, readiness or serving change. A returned
//! shipment opens a restock decision for each reservation of its order, and a
//! package taken in at a facility becomes one recovered item. Each command reads
//! the item's or the decision's whole stream and decides as
//! `decideRestockDecision` or `decideRecoveredItem` does. See the README for
//! what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const CREATED: &str = "fulfillment.shipment.created";
pub const RETURNED: &str = "fulfillment.shipment.returned";
pub const INTAKE: &str = "fulfillment.return-shipment.facility-intake-completed.v1";
pub const RESTOCK_TYPES: [&str; 2] = [CREATED, RETURNED];
pub const INTAKE_TYPES: [&str; 1] = [INTAKE];
/// The restock group's `ownedTables`. The other one writes no table.
pub const RESTOCK_TABLES: &[&str] = &["inventory_fulfillment_shipment_sources"];

const PENDING: &str = "inventory.restock-decision.pending";
const RECORDED: &str = "inventory.restock-decision.recorded";
const ITEM_CREATED: &str = "inventory.recovered-item.created.v1";
const SOURCE_CORRECTED: &str = "inventory.recovered-item.source-corrected.v1";
/// The other events of a recovered item. None changes what an intake compares.
const ITEM_OTHERS: [&str; 11] = [
    "inventory.recovered-item.identified.v1",
    "inventory.recovered-item.inspection-completed.v1",
    "inventory.recovered-item.authenticity-review-required.v1",
    "inventory.recovered-item.authenticity-review-completed.v1",
    "inventory.recovered-item.disposition-authority-recorded.v1",
    "inventory.recovered-item.disposition-decided.v1",
    "inventory.recovered-item.sellable.v1",
    "inventory.recovered-item.transferred.v1",
    "inventory.recovered-item.disposed.v1",
    "inventory.recovered-item.value-reported.v1",
    "inventory.recovered-item.merged.v1",
];

pub const RESTOCK_REPLAY: Replay = Replay {
    subscription: "inventory.fulfillment-restock-workflow",
    projection: "inventory-fulfillment-restock-workflow",
    source: "fulfillment",
    target: "inventory",
    version: 1,
    revision: 1,
    checkpoint: "inventory-fulfillment-restock-workflow:fulfillment:v1",
    lease: "projection-group:inventory.inventory-fulfillment-restock-workflow",
    event_types: &RESTOCK_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "returned shipment restock rejected",
    interrupted: "returned shipment restock transaction interrupted",
};
pub const INTAKE_REPLAY: Replay = Replay {
    subscription: "inventory.fulfillment-recovered-item-workflow",
    projection: "inventory-fulfillment-recovered-item-workflow",
    checkpoint: "inventory-fulfillment-recovered-item-workflow:fulfillment:v1",
    lease: "projection-group:inventory.inventory-fulfillment-recovered-item-workflow",
    event_types: &INTAKE_TYPES,
    rejected: "recovered item intake rejected",
    interrupted: "recovered item intake transaction interrupted",
    ..RESTOCK_REPLAY
};

/// The projection a pass or command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Restock,
    Intake,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A value this port does not convert to text as the incumbent would: a
    /// shipment's id or time, or an intake's facility or station, that is not
    /// text.
    Shape,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// The binds of a created shipment's row, or `None` for another type.
pub fn created(row: &Fact) -> Result<Option<[Option<&str>; 5]>, Stop> {
    let Some(data) = data(row, CREATED)? else {
        return Ok(None);
    };
    Ok(Some([
        bind(&data["shipmentId"])?,
        bind(&data["orderId"])?,
        bind(&data["buyerAccountId"])?,
        bind(&data["sellerAccountId"])?,
        bind(&data["createdAt"])?,
    ]))
}

/// The id a returned shipment is looked up by, or `None` for another type. One
/// that is missing matches no shipment, and the incumbent throws.
pub fn returned(row: &Fact) -> Result<Option<&str>, Stop> {
    match data(row, RETURNED)? {
        None => Ok(None),
        Some(data) => bind(&data["shipmentId"])?.map(Some).ok_or(Stop::Poison),
    }
}

fn data<'a>(row: &'a Fact, kind: &str) -> Result<Option<&'a Value>, Stop> {
    match &row.payload {
        _ if row.kind != kind => Ok(None),
        data @ Value::Object(_) => Ok(Some(data)),
        _ => Err(Stop::Data),
    }
}

/// A confirmed reservation of the returned shipment's order and seller.
#[derive(Debug)]
pub struct Reservation {
    pub request: String,
    pub order: String,
    pub seller: String,
    pub item: String,
    pub quantity: i32,
}

impl Reservation {
    /// `restockDecisionId`.
    pub fn decision(&self) -> String {
        format!("rstk_{}", digest(&format!("{}:{}", self.order, self.item)))
    }

    /// `MarkRestockDecisionPending` for what a returned shipment's fact says,
    /// over the decision's stream. `None` when the same stock already has one.
    pub fn mark(&self, history: &[Fact], returned: &Value) -> Result<Option<Decision>, Stop> {
        let (order, item) = (js::trim(&self.order), js::trim(&self.item));
        let at = returned["returnedAt"].as_str().ok_or(Stop::Poison)?;
        let payload = json!({
            "decisionId": self.decision(),
            "accountId": self.seller,
            "orderId": order,
            "itemId": item,
            "quantity": self.quantity,
            "source": "shipment-returned",
            "sourceRef": { "orderId": order, "reservationRequestId": js::trim(&self.request) },
            "shipmentId": optional(&returned["shipmentId"])?,
            "returnReason": optional(&returned["reason"])?,
            "pendingAt": js::trim(at),
        });
        let mut marked = None;
        for event in history {
            match event.kind.as_str() {
                PENDING => marked = Some(&event.payload),
                RECORDED => {
                    marked.get_or_insert(&Value::Null);
                }
                _ => return Err(Stop::Poison),
            }
        }
        let Some(marked) = marked else {
            let kind = PENDING;
            return Ok(Some(Decision { kind, payload }));
        };
        let same = ["accountId", "orderId", "itemId"]
            .iter()
            .all(|name| marked[*name] == payload[*name])
            && marked["quantity"].as_f64() == Some(f64::from(self.quantity));
        if same { Ok(None) } else { Err(Stop::Poison) }
    }
}

/// A facility intake as the incumbent's handler hands it to its command.
#[derive(Debug)]
pub struct Intake<'a> {
    pub shipment: &'a str,
    data: &'a Value,
    evidence: Vec<&'a Value>,
    discrepancy: bool,
    /// The first observed item reference that is not empty.
    observed: &'a Value,
}

/// The intake a stored fact completes, or `None` for another type.
pub fn intake(row: &Fact) -> Result<Option<Intake<'_>>, Stop> {
    let Some(data) = data(row, INTAKE)? else {
        return Ok(None);
    };
    let list = |name: &str| data["intake"][name].as_array().ok_or(Stop::Poison);
    // Reading a member of null throws; any other value just lacks it.
    let present = |entry: &Value| {
        if entry.is_null() {
            Err(Stop::Poison)
        } else {
            Ok(())
        }
    };
    let mut evidence = Vec::new();
    for attachment in list("evidence")? {
        present(attachment)?;
        evidence.push(&attachment["attachmentId"]);
    }
    let discrepancies = list("discrepancies")?;
    let mut discrepancy = false;
    for entry in discrepancies {
        present(entry)?;
        if entry["type"] != "expected" {
            discrepancy = true;
            break;
        }
    }
    let mut observed = &Value::Null;
    for entry in discrepancies {
        present(entry)?;
        if truthy(&entry["observedItemReference"]) {
            observed = &entry["observedItemReference"];
            break;
        }
    }
    present(&data["metadata"])?;
    Ok(Some(Intake {
        shipment: data["returnShipmentId"].as_str().ok_or(Stop::Poison)?,
        data,
        evidence,
        discrepancy,
        observed,
    }))
}

impl Intake<'_> {
    /// `recoveredItemIdForReturnShipment`.
    pub fn item(&self) -> String {
        format!("rcv_{}", digest(self.shipment))
    }

    /// `CreateRecoveredItem` over the item's stream. `None` when the same
    /// intake already created it.
    pub fn create(&self, history: &[Fact]) -> Result<Option<Decision>, Stop> {
        let mut known = None;
        for event in history {
            let data = &event.payload;
            match event.kind.as_str() {
                ITEM_CREATED => {
                    let named = data.get("recoveredItemId") != Some(&Value::Null);
                    known = named.then(|| (&data["returnShipmentId"], &data["remedyId"]));
                }
                SOURCE_CORRECTED => {
                    if let Some((shipment, _)) = &mut known {
                        *shipment = &data["correctedReturnShipmentId"];
                    }
                }
                kind if ITEM_OTHERS.contains(&kind) => {}
                _ => return Err(Stop::Poison),
            }
        }
        let (data, intake) = (self.data, &self.data["intake"]);
        if let Some((shipment, remedy)) = known {
            let same = *shipment == self.shipment && *remedy == data["remedyId"];
            return if same { Ok(None) } else { Err(Stop::Poison) };
        }
        let mut evidence = Vec::new();
        for reference in &self.evidence {
            let reference = js::trim(reference.as_str().ok_or(Stop::Poison)?);
            if !reference.is_empty() && !evidence.contains(&reference) {
                evidence.push(reference);
            }
        }
        if evidence.is_empty() {
            return Err(Stop::Poison);
        }
        // Fulfillment put this text through the same `Date.parse` check, so one
        // in a form this port does not evaluate is kept as it is.
        let received = text(&intake["receivedAt"])?;
        if time::parse(received) == Parsed::NaN {
            return Err(Stop::Poison);
        }
        let mut payload = json!({
            "recoveredItemId": self.item(),
            "returnShipmentId": text(&data["returnShipmentId"])?,
            "remedyId": text(&data["remedyId"])?,
            "custodyIdentifier": text(&intake["custodyIdentifier"])?,
            "evidenceReferences": evidence,
            "hasDiscrepancy": self.discrepancy,
            "observedItemReference": optional(self.observed)?,
            "policyVersion": text(&data["metadata"]["policyVersion"])?,
            "receivedAt": received,
        });
        if let Some(disposition) = intake.get("disposition") {
            payload["intakeDisposition"] = disposition.clone();
        }
        // Last: a part this port does not convert hides no rejection.
        let place = |name: &str| intake[name].as_str().ok_or(Stop::Shape);
        let custody = format!("{}:{}", place("facilityId")?, place("stationId")?);
        payload["custodyLocationId"] = js::trim(&custody).into();
        let kind = ITEM_CREATED;
        Ok(Some(Decision { kind, payload }))
    }
}

/// The first 24 digits of `createHash("sha256").update(text).digest("hex")`.
fn digest(text: &str) -> String {
    let bytes = Sha256::digest(text);
    bytes[..12]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// A bind node-postgres sends as it is. A missing one is NULL.
fn bind(value: &Value) -> Result<Option<&str>, Stop> {
    match value {
        Value::Null => Ok(None),
        value => value.as_str().map(Some).ok_or(Stop::Shape),
    }
}

/// `required`: text that is not blank, trimmed.
fn text(value: &Value) -> Result<&str, Stop> {
    match value.as_str().map(js::trim) {
        None | Some("") => Err(Stop::Poison),
        Some(text) => Ok(text),
    }
}

/// `normalizeOptionalText`.
fn optional(value: &Value) -> Result<Option<&str>, Stop> {
    match value {
        Value::Null => Ok(None),
        value => {
            let text = js::trim(value.as_str().ok_or(Stop::Poison)?);
            Ok((!text.is_empty()).then_some(text))
        }
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}
