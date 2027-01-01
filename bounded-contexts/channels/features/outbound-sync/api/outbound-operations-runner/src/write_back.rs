//! A TCGplayer write-back as its row holds it (`mapTrackingRow` of
//! `api/tracking-writeback.ts`), and what Fulfillment is told of one that ended
//! without a report from the seller's extension.
use chase_sets_channel_tracking_writeback_runner::{
    CARRIERS, TRACKING_KIND, UNTRACKED_KIND, public_page,
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// The event that tells Fulfillment how a write-back ended.
pub const REPORTED: &str = "channels.tracking-writeback.reported";
const IDS: [&str; 6] = [
    "connectionId",
    "packageId",
    "recordId",
    "externalOrderReference",
    "labelReference",
    "attemptKey",
];

/// Why a write-back ended here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    /// The extension took it and its time ran out, so what TCGplayer shows is not known.
    LeaseExpired,
    /// Its connection ended before anyone took it.
    NotConnected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteBack {
    pub operation: String,
    pub tenant: String,
    pub account: String,
    connection: String,
    package: String,
    record: String,
    order: String,
    label: String,
    attempt: String,
    tracked: bool,
}

impl WriteBack {
    /// None for a row the incumbent refuses: a payload its codec does not admit,
    /// or one that is not what the row says it is.
    pub fn read(row: &Map<String, Value>) -> Option<Self> {
        let column = |name: &str| row.get(name).and_then(Value::as_str);
        let payload = row.get("payload")?.as_object()?;
        let tracked = match column("operation_kind")? {
            TRACKING_KIND => true,
            UNTRACKED_KIND => false,
            _ => return None,
        };
        admitted(payload, tracked).then_some(())?;
        let id = |key: &str| payload.get(key).and_then(Value::as_str);
        let same = digest(payload) == column("payload_digest")?
            && id("connectionId") == column("connection_id")
            && id("packageId") == column("package_id")
            && id("recordId") == column("record_id")
            && id("externalOrderReference") == column("external_order_reference");
        same.then_some(())?;
        Some(Self {
            operation: column("operation_id")?.into(),
            tenant: column("tenant_id")?.into(),
            account: column("seller_account_id")?.into(),
            connection: id("connectionId")?.into(),
            package: id("packageId")?.into(),
            record: id("recordId")?.into(),
            order: id("externalOrderReference")?.into(),
            label: id("labelReference")?.into(),
            attempt: id("attemptKey")?.into(),
            tracked,
        })
    }

    /// The stream that holds its one report.
    pub fn stream(&self) -> String {
        format!("channels.tracking-writeback-{}", self.operation)
    }

    /// What Fulfillment is told.
    pub fn reported(&self, ended: Ended, at: &str) -> Value {
        let (state, reason) = match ended {
            Ended::LeaseExpired => ("unknown", "lease-expired"),
            Ended::NotConnected => ("rejected", "not-connected"),
        };
        self.ended(state, reason, at)
    }

    /// The same of one that the extension told of.
    pub fn ended(&self, state: &str, reason: &str, at: &str) -> Value {
        json!({
            "operationId": self.operation,
            "connectionId": self.connection,
            "sellerAccountId": self.account,
            "packageId": self.package,
            "recordId": self.record,
            "externalOrderReference": self.order,
            "labelReference": self.label,
            "attemptKey": self.attempt,
            "kind": if self.tracked { "tracking" } else { "shipped-no-tracking" },
            "state": state,
            "reason": reason,
            "occurredAt": at,
        })
    }
}

/// `assertTrackingWriteBackPayload` and `assertShipWithoutTrackingPayload`.
fn admitted(payload: &Map<String, Value>, tracked: bool) -> bool {
    let text = |key: &str| {
        let value = payload.get(key).and_then(Value::as_str);
        value.is_some_and(|text| (1..=512).contains(&js::length(text)))
    };
    let is = |key: &str, wanted: &str| payload.get(key).and_then(Value::as_str) == Some(wanted);
    if !is("providerKey", "tcgplayer") || !IDS.into_iter().all(text) {
        return false;
    }
    let version = payload.get("version").and_then(Value::as_f64);
    if !tracked {
        // Only a letter's second version can have a message for its buyer.
        let silent = payload.get("shippedMessage") == Some(&Value::Null);
        let first = version == Some(1.0) && payload.len() == 10 && silent;
        let second = version == Some(2.0) && payload.len() == 11 && messaged(payload);
        return is("kind", "ship-without-tracking") && (first || second);
    }
    version == Some(1.0)
        && payload.len() == 13
        && is("kind", "tracking-writeback")
        && text("trackingIdentifier")
        && CARRIERS.iter().any(|carrier| is("carrier", carrier))
        && messaged(payload)
}

/// `assertShippedMessage`: a message has the page it leads to.
fn messaged(payload: &Map<String, Value>) -> bool {
    let url = match payload.get("publicUrl") {
        Some(Value::Null) => None,
        Some(Value::String(url)) if public_page(url) => Some(url.as_str()),
        _ => return false,
    };
    match payload.get("shippedMessage") {
        Some(Value::Null) => true,
        Some(Value::String(message)) => {
            (1..=512).contains(&js::length(message))
                && !message.contains(['<', '>'])
                && url.is_some_and(|url| message.contains(url))
        }
        _ => false,
    }
}

/// `withoutLetterMessage`: the letter for an extension that can send its buyer no message.
pub fn without_message(mut letter: Map<String, Value>) -> Map<String, Value> {
    if letter.get("version").and_then(Value::as_f64) != Some(1.0) {
        letter.remove("publicUrl");
        letter.insert("version".into(), 1.into());
        letter.insert("shippedMessage".into(), Value::Null);
    }
    letter
}

/// `payloadDigest` of an admitted payload, which holds no array or object.
pub fn digest(payload: &Map<String, Value>) -> String {
    let mut members: Vec<(&String, &Value)> = payload.iter().collect();
    members.sort_by_key(|(key, _)| *key);
    let members: Vec<String> = members
        .into_iter()
        .map(|(key, value)| format!("\"{key}\":{}", js::stringify(value)))
        .collect();
    let digest = Sha256::digest(format!("{{{}}}", members.join(",")).as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
