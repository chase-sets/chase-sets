//! What a carrier's scan of a return's parcel records on the return
//! (`classifyReturnShipmentTrackingStatus`, `buildReturnShipmentTrackingCommand` and the
//! commands it builds). The carrier event retry job uses it; no job of this crate does.
use crate::{Event, Refused, Return, Status, required};
use chase_sets_fulfillment_order_source_runner::shipment::iso_text;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const ACCEPTED: &str = "fulfillment.return-shipment.carrier-accepted.v1";
const MOVING: &str = "fulfillment.return-shipment.in-transit-recorded.v1";
const DELIVERED: &str = "fulfillment.return-shipment.delivered.v1";
const RAISED: &str = "fulfillment.return-shipment.exception-raised.v1";

/// How far a return has come (`returnShipmentDeliveryStageRank`), for the scans that can
/// come late.
pub(crate) const REQUESTED: i8 = 0;
pub(crate) const READY: i8 = 1;
pub(crate) const WITH_CARRIER: i8 = 2;
pub(crate) const ON_ITS_WAY: i8 = 3;
pub(crate) const ARRIVED: i8 = 4;
pub(crate) const RECEIVED: i8 = 5;

/// What a carrier's status means for a return. An unknown one never moves it on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Milestone {
    CarrierAccepted,
    InTransit,
    Delivered,
    Exception(&'static str),
    Ignored,
}

impl Milestone {
    pub fn of(status: Option<&str>, detail: Option<&str>) -> Self {
        let plain = |text: Option<&str>| js::trim(text.unwrap_or("")).to_lowercase();
        let (status, detail) = (plain(status), plain(detail));
        let told = |words: &[&str]| words.iter().any(|word| detail.contains(word));
        // Before every step forward: a parcel that came damaged is no delivery.
        if status == "return_to_sender" || told(&["return to sender"]) {
            return Self::Exception("delivery-failed");
        }
        const TROUBLE: [&str; 8] = [
            "lost",
            "damage",
            "exception",
            "unable",
            "delayed",
            "undeliverable",
            "refused",
            "held",
        ];
        if matches!(status.as_str(), "failure" | "error" | "exception") || told(&TROUBLE) {
            return Self::Exception(if told(&["lost"]) {
                "lost-in-transit"
            } else if told(&["damage"]) {
                "damaged-in-transit"
            } else if told(&["undeliverable", "refused", "unable"]) {
                "delivery-failed"
            } else if told(&["delay", "held"]) || status == "failure" {
                "carrier-delay"
            } else {
                "other"
            });
        }
        match status.as_str() {
            "delivered" => Self::Delivered,
            "accepted" | "acceptance" | "picked_up" | "pickup" | "pre_transit" => {
                Self::CarrierAccepted
            }
            _ if told(&["accepted", "picked up", "possession"]) => Self::CarrierAccepted,
            "in_transit" | "out_for_delivery" | "available_for_pickup" => Self::InTransit,
            _ => Self::Ignored,
        }
    }

    /// `semantic_milestone`
    pub fn name(self) -> &'static str {
        match self {
            Self::CarrierAccepted => "carrier-accepted",
            Self::InTransit => "in-transit",
            Self::Delivered => "delivered",
            Self::Exception(_) => "exception",
            Self::Ignored => "ignored",
        }
    }
}

/// One scan, and the return its label was found on.
#[derive(Debug, Clone, Copy)]
pub struct Scan<'a> {
    /// The carrier's id of its event.
    pub event: &'a str,
    pub remedy: &'a str,
    pub policy: &'a str,
    pub detail: Option<&'a str>,
    pub at: &'a Value,
}

impl Return {
    /// The event a scan records. None for one that says nothing new, such as a scan that
    /// comes after a later one.
    pub fn scan(&self, milestone: Milestone, scan: &Scan<'_>) -> Result<Option<Event>, Refused> {
        let key = format!("return-tracking:{}", scan.event);
        let asked = self.request.pointer("/metadata/idempotencyKey");
        if milestone == Milestone::Ignored || asked == Some(&Value::from(key.as_str())) {
            return Ok(None);
        }
        let id = self.id()?;
        let (stage, kind) = match milestone {
            Milestone::CarrierAccepted => (WITH_CARRIER, ACCEPTED),
            Milestone::InTransit => (ON_ITS_WAY, MOVING),
            Milestone::Delivered => (ARRIVED, DELIVERED),
            _ => (RECEIVED, RAISED),
        };
        let has_ended = self.status == Status::Ended;
        if kind == RAISED {
            if has_ended || self.stage == RECEIVED {
                return Err(Refused);
            }
        } else {
            self.remedy()?;
            if has_ended {
                return Err(Refused);
            }
            if stage <= self.stage {
                return Ok(None);
            }
        }
        if self.remedy()? != scan.remedy {
            return Err(Refused);
        }
        let metadata = json!({
            "correlationRemedyId": scan.remedy,
            "causationId": required(scan.event)?,
            "idempotencyKey": key,
            "policyVersion": required(scan.policy)?,
        });
        let at = iso_text(Some(scan.at)).map_err(|_| Refused)?;
        let detail = scan.detail.map(js::trim).filter(|text| !text.is_empty());
        let mut payload = json!({ "returnShipmentId": id, "metadata": metadata });
        let mut tell = |name: &str, value: Value| payload[name] = value;
        if let Milestone::Exception(exception) = milestone {
            tell("exceptionType", exception.into());
            tell("notes", detail.into());
            tell("raisedAt", at.into());
            return Ok(Some((kind, payload)));
        }
        tell("detail", detail.into());
        if milestone != Milestone::InTransit {
            tell("remedyId", scan.remedy.into());
            tell("supportRequestId", self.request["supportRequestId"].clone());
        }
        let when = match milestone {
            Milestone::Delivered => "deliveredAt",
            _ => "occurredAt",
        };
        tell(when, at.into());
        Ok(Some((kind, payload)))
    }
}
