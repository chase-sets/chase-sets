//! `fulfillment.carrier-event-retry`: tries the carrier events again that found no
//! shipment or return when they came, or whose request stopped halfway. See the README
//! for what differs.
use chase_sets_fulfillment_postage_operation_runner::shipment::carrier::News;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::Value;

pub mod event;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// `carrierEventRetryMinutes`: how long after an event came it is tried again.
pub const MINUTES: [i32; 12] = [5, 15, 35, 75, 155, 315, 675, 1035, 1395, 2115, 2835, 3555];
/// `oldestTriedMinutes`: nothing older is applied by itself.
pub const OLDEST: i32 = 2 * MINUTES[MINUTES.len() - 1];

pub const TRACKING: &str = "tracking-status";
pub const REFUNDED: &str = "refund-status";

/// A carrier's event as its adapter read it (`event_json`).
#[derive(Debug, Clone, Copy)]
pub struct Told<'a> {
    pub id: &'a str,
    pub provider: &'a str,
    pub mode: &'a str,
    pub kind: &'a str,
    parcel: Option<&'a str>,
    tracking: Option<&'a str>,
    news: News<'a>,
}

impl<'a> Told<'a> {
    /// None for one with a member that is no text.
    pub fn read(of: &'a Value) -> Option<Self> {
        let text = |name: &str| of.get(name)?.as_str();
        let maybe = |name: &str| match of.get(name) {
            None | Some(Value::Null) => Some(None),
            Some(told) => told.as_str().map(Some),
        };
        text("occurredAt")?;
        Some(Self {
            id: text("providerEventId")?,
            provider: js::trim(text("providerName")?),
            mode: js::trim(text("providerMode")?),
            kind: text("eventKind")?,
            parcel: maybe("providerShipmentId")?,
            tracking: maybe("trackingIdentifier")?,
            news: News {
                status: maybe("status")?,
                detail: maybe("statusDetail")?,
                message: maybe("message")?,
                reference: text("providerObjectReference")?,
                at: of.get("occurredAt")?,
            },
        })
    }

    pub fn news(&self) -> &News<'a> {
        &self.news
    }

    /// The tracking number and the carrier's shipment it names.
    pub fn names(&self) -> (Option<&'a str>, Option<&'a str>) {
        let named = |text: Option<&'a str>| text.map(js::trim).filter(|text| !text.is_empty());
        (named(self.tracking), named(self.parcel))
    }

    /// What a scan of a return tells its reader.
    pub fn detail(&self) -> Option<&'a str> {
        let told = |text: Option<&'a str>| text.map(js::trim).filter(|text| !text.is_empty());
        told(self.news.detail).or_else(|| told(self.news.message))
    }
}

/// What a return's own receipt of an event is recognized by, before it is hashed
/// (`returnTrackingPayloadHash`). None for an event no return takes.
pub fn sealed(of: &Value) -> Option<String> {
    // The incumbent sorts the names.
    const NEEDED: [&str; 6] = [
        "eventKind",
        "occurredAt",
        "providerEventId",
        "providerMode",
        "providerName",
        "providerObjectReference",
    ];
    const NAMES: [&str; 10] = [
        "eventKind",
        "message",
        "occurredAt",
        "providerMode",
        "providerName",
        "providerObjectReference",
        "providerShipmentId",
        "status",
        "statusDetail",
        "trackingIdentifier",
    ];
    let told = |name: &str| of.get(name).and_then(Value::as_str);
    let has_all = NEEDED
        .iter()
        .all(|name| told(name).is_some_and(|text| !text.is_empty()));
    let at = told("occurredAt")?;
    if !has_all || !matches!(time::parse(at), Parsed::Ms(_)) {
        return None;
    }
    let members: Vec<String> = NAMES
        .iter()
        .map(|name| {
            let value = of.get(name).unwrap_or(&Value::Null);
            format!("\"{name}\":{}", js::stringify(value))
        })
        .collect();
    Some(format!(
        "return-tracking-webhook/v1\n{{{}}}",
        members.join(",")
    ))
}
