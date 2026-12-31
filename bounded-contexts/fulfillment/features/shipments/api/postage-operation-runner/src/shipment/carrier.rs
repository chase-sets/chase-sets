//! What a carrier's event about a label records on its shipment
//! (`applyPostageProviderTrackingEvent` and `applyPostageProviderRefundEvent`).
use super::{Event, Halt, REFUND, Shipment, Standing, iso, optional};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const DELIVERED: &str = "fulfillment.shipment.delivered";
pub const RETURNED: &str = "fulfillment.shipment.returned";
pub const RAISED: &str = "fulfillment.shipment.exception-raised";

const RECORDED: &str = "recorded";
const IGNORED: &str = "terminal-refund-status-ignored";

/// Why a carrier's event changes nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unrecorded {
    /// The shipment does not take it.
    Refused,
    /// An order group holds the shipment (`ShipmentAdmissionBusyError`).
    Held,
    /// The records of its label contradict each other (`ShipmentHistoryPoisonedError`).
    Poisoned,
    /// The label's refund ended the other way before
    /// (`ShipmentLabelRefundTerminalConflictError`).
    Conflict,
}

impl From<Halt> for Unrecorded {
    fn from(halt: Halt) -> Self {
        match halt {
            Halt::Poisoned => Self::Poisoned,
            Halt::Refused(_) => Self::Refused,
        }
    }
}

/// What a carrier says, as its adapter stored it.
#[derive(Debug, Clone, Copy)]
pub struct News<'a> {
    pub status: Option<&'a str>,
    pub detail: Option<&'a str>,
    pub message: Option<&'a str>,
    /// The carrier's name for the object that changed.
    pub reference: &'a str,
    pub at: &'a Value,
}

/// The void an event about a refund was matched with.
#[derive(Debug, Clone, Copy)]
pub struct Void<'a> {
    /// The shipment never had this label (`orphan-label-void`).
    pub unused: bool,
    /// The label it voids.
    pub label: Option<&'a str>,
    /// What the void has of the refund so far.
    pub refund: Option<&'a str>,
}

/// What an event comes to.
#[derive(Debug, PartialEq)]
pub struct Recorded {
    pub events: Vec<Event>,
    /// How the event's own row names it (`processing_result`).
    pub result: &'static str,
    /// How the matched void ended, where the event says so.
    pub settles: Option<&'static str>,
}

impl Recorded {
    fn of(events: Vec<Event>, result: &'static str) -> Self {
        Self {
            events,
            result,
            settles: None,
        }
    }
}

impl Shipment {
    /// Whether the label it has, or had last, is the one an event names (`showsLabelOf`).
    pub fn shows(&self, tracking: Option<&str>, parcel: Option<&str>) -> bool {
        let is = |own: &Option<String>, named: Option<&str>| {
            let named = named.map(js::trim).filter(|named| !named.is_empty());
            named.is_some() && own.as_deref() == named
        };
        is(&self.tracking, tracking) || is(&self.parcel, parcel)
    }

    /// `applyPostageProviderTrackingEvent`
    pub fn track(&self, news: &News<'_>) -> Result<Recorded, Unrecorded> {
        let plain = |text: Option<&str>| js::trim(text.unwrap_or("")).to_lowercase();
        let (status, detail) = (plain(news.status), plain(news.detail));
        let last: Option<(Event, &'static str)> = match status.as_str() {
            "delivered" if self.travels() => {
                let (order, buyer) = (named(&self.order)?, named(&self.buyer)?);
                let destination = named(&self.destination)?;
                let event = json!({
                    "shipmentId": self.id,
                    "orderId": order,
                    "buyerAccountId": buyer,
                    "shippingDestinationSnapshot": destination,
                    "trackingIdentifier": self.tracking,
                    "deliveredAt": moment(news.at)?,
                });
                Some(((DELIVERED, event), "delivered"))
            }
            "return_to_sender" if self.travels() => {
                let told = news.detail.or(news.message);
                let told = told.unwrap_or("Carrier marked the shipment return to sender.");
                let event = json!({
                    "shipmentId": self.id,
                    "reason": text_or_null(told),
                    "returnedAt": moment(news.at)?,
                });
                Some(((RETURNED, event), "returned"))
            }
            "delivered" | "return_to_sender" => None,
            "in_transit" | "out_for_delivery" | "available_for_pickup" => None,
            _ if is_exception(&status, &detail) => return self.raise(news, &detail),
            _ => return Ok(Recorded::of(Vec::new(), RECORDED)),
        };
        let mut events = Vec::from_iter(self.dispatch(news.at)?);
        let result = match (last, events.is_empty()) {
            (Some((event, result)), _) => {
                events.push(event);
                result
            }
            (None, false) => "dispatched",
            (None, true) => RECORDED,
        };
        Ok(Recorded::of(events, result))
    }

    /// Whether the carrier has it, or gets it with the same scan.
    fn travels(&self) -> bool {
        matches!(
            self.status,
            Some("label-attached" | "dispatched" | "exception")
        )
    }

    /// `DispatchShipment`, for a parcel the carrier has and its seller did not send off.
    fn dispatch(&self, at: &Value) -> Result<Option<Event>, Unrecorded> {
        if self.status != Some("label-attached") {
            return Ok(None);
        }
        let event = json!({
            "shipmentId": self.id,
            "orderId": named(&self.order)?,
            "buyerAccountId": named(&self.buyer)?,
            "sellerAccountId": self.seller.as_deref().ok_or(Unrecorded::Refused)?,
            "trackingIdentifier": self.tracking,
            "dispatchedAt": moment(at)?,
        });
        Ok(Some((DISPATCHED, event)))
    }

    /// `RaiseShipmentException`, but for a shipment that is over.
    fn raise(&self, news: &News<'_>, detail: &str) -> Result<Recorded, Unrecorded> {
        if matches!(self.status, Some("delivered" | "returned" | "cancelled")) {
            return Ok(Recorded::of(Vec::new(), RECORDED));
        }
        if self.is_held {
            return Err(Unrecorded::Held);
        }
        let of = |words: &[&str]| words.iter().any(|word| detail.contains(word));
        let kind = if of(&["return"]) {
            "return-to-sender"
        } else if of(&["lost"]) {
            "lost-in-transit"
        } else if of(&["damage"]) {
            "damaged-package"
        } else if of(&["delay", "held"]) {
            "carrier-delay"
        } else {
            "other"
        };
        let told = news.detail.or(news.message).or(news.status);
        let event = json!({
            "shipmentId": self.id.as_ref().ok_or(Unrecorded::Refused)?,
            "exceptionType": kind,
            "notes": told.and_then(text_or_null),
            "raisedAt": moment(news.at)?,
        });
        Ok(Recorded::of(vec![(RAISED, event)], "exception-raised"))
    }

    /// `applyPostageProviderRefundEvent`
    pub fn refund(&self, news: &News<'_>, void: Option<&Void<'_>>) -> Result<Recorded, Unrecorded> {
        let Some(refund) = ended(news.status) else {
            return Ok(Recorded::of(Vec::new(), RECORDED));
        };
        let came = |refunded, rejected| match refund {
            "refunded" => refunded,
            _ => rejected,
        };
        let settled = came("refund-refunded", "refund-rejected");
        let own = self.label.as_deref();
        let label = void.map_or(own, |void| void.label);
        let label = label.map(js::trim).filter(|label| !label.is_empty());
        // The seller's void never heard the carrier answer, so the shipment still shows
        // the label as bought.
        let unrecorded = void.is_some_and(|void| !void.unused)
            && self.standing == Standing::Purchased
            && label.is_some()
            && own == label;
        // The shipment never had this label, or left with it since, so only the void
        // itself learns what became of it.
        if let Some(void) = void
            && (void.unused || (unrecorded && self.status != Some("label-attached")))
        {
            return match ended(void.refund) {
                Some(known) if known == refund => Ok(Recorded::of(Vec::new(), IGNORED)),
                Some(_) => Err(Unrecorded::Conflict),
                None => Ok(Recorded {
                    settles: Some(refund),
                    ..Recorded::of(Vec::new(), settled)
                }),
            };
        }
        let label = label.ok_or(Unrecorded::Poisoned)?;
        let has_ended = ended(self.refund.as_deref()).is_some();
        if void.is_none() && self.standing != Standing::Requested && !has_ended {
            return Ok(Recorded::of(Vec::new(), RECORDED));
        }
        let events = self.refund_events(label, refund, news, unrecorded)?;
        let result = match events.is_empty() {
            true => IGNORED,
            false if own != Some(label) => {
                came("refund-resolved-after-rebuy", "refund-rejected-after-rebuy")
            }
            false => settled,
        };
        Ok(Recorded {
            events,
            result,
            settles: void.map(|_| refund),
        })
    }

    /// `RecordShipmentLabelRefundStatus`, or `VoidShipmentLabel` for a void the shipment
    /// was not told of.
    fn refund_events(
        &self,
        label: &str,
        refund: &'static str,
        news: &News<'_>,
        unrecorded: bool,
    ) -> Result<Vec<Event>, Unrecorded> {
        if self.id.is_none() || !self.labels.iter().any(|own| own == label) {
            return Err(Unrecorded::Refused);
        }
        match self.recorded(label) {
            Some(recorded) if recorded == refund => return Ok(Vec::new()),
            Some(_) => return Err(Unrecorded::Conflict),
            None => {}
        }
        let reference = Value::from(news.reference);
        if unrecorded {
            let at = Some(Some(news.at));
            return Ok(self.void_events(label, refund, Some(&reference), at)?);
        }
        if self.label.as_deref() == Some(label) && self.standing != Standing::Requested {
            return Err(Unrecorded::Refused);
        }
        let event = json!({
            "shipmentId": self.id,
            "postageProviderLabelId": label,
            "refundStatus": refund,
            "refundReference": optional(Some(&reference))?,
            "resolvedAt": moment(news.at)?,
        });
        Ok(vec![(REFUND, event)])
    }
}

/// When it happened. Nobody reads why a carrier's event was refused, so there are no words.
fn moment(at: &Value) -> Result<&str, Unrecorded> {
    Ok(iso(Some(at), "")?)
}

/// `normalizeProviderRefundStatus`
fn ended(status: Option<&str>) -> Option<&'static str> {
    let status = js::trim(status.unwrap_or(""));
    match status.to_lowercase().replace('_', "-").as_str() {
        "refunded" | "refund-successful" | "successful" => Some("refunded"),
        "rejected" | "refund-rejected" | "failed" => Some("rejected"),
        _ => None,
    }
}

/// `isExceptionTrackingStatus`
fn is_exception(status: &str, detail: &str) -> bool {
    const WORDS: [&str; 6] = ["lost", "damage", "exception", "unable", "delayed", "held"];
    matches!(status, "failure" | "error") || WORDS.iter().any(|word| detail.contains(word))
}

/// A member that must be there before the shipment leaves or arrives.
fn named(of: &Option<Value>) -> Result<&Value, Unrecorded> {
    of.as_ref()
        .filter(|of| !of.is_null())
        .ok_or(Unrecorded::Refused)
}

/// `normalizeOptionalText`
fn text_or_null(text: &str) -> Option<&str> {
    Some(js::trim(text)).filter(|text| !text.is_empty())
}
