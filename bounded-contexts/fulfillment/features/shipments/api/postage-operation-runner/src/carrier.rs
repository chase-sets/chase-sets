//! What a shipment's postage operation asks EasyPost, and what it stores of the answer.
use crate::{PROVIDER, operation::BEFORE_BUYING, shipment::Kind};
use chase_sets_easypost::{Bought, EasyPost, Label, Order, Refusal, Sold, Unclear, Unsold};
use serde_json::{Value, json};

/// Why a purchase that bought nothing is closed.
pub struct Closed {
    pub reason: &'static str,
    /// For the shipment.
    pub code: &'static str,
    /// For the seller. It can be EasyPost's own words and quote an address, so it is never logged.
    pub message: String,
}

/// Why there is no answer to store.
pub enum Lost {
    /// The purchase failed before a label was asked for.
    Unbought(Closed),
    /// The label has not the insurance asked for.
    Uninsured(Bought),
    /// A label may have been bought all the same.
    Unknown(String),
}

/// What is known of a void whose answer is not.
pub struct Unanswered {
    /// For the log.
    pub code: String,
    /// What is stored with the operation until an answer replaces it.
    pub result: Value,
}

impl Unanswered {
    /// A stored request that does not name a label. Nobody was asked.
    fn unasked() -> Self {
        Self::new("request-unreadable".into(), None, None)
    }

    fn new(code: String, status: Option<u16>, provider: Option<String>) -> Self {
        // For an answer of the carrier's, the name the incumbent has for it.
        let error = status.map_or(&*code, |_| Refusal::PROVIDER);
        let failure = json!({ "error": error, "httpStatus": status, "providerCode": provider });
        Self {
            result: json!({ "failure": failure }),
            code,
        }
    }
}

impl From<Unclear> for Unanswered {
    fn from(unclear: Unclear) -> Self {
        Self::new(unclear.error.code(), unclear.status, unclear.code)
    }
}

impl From<Refusal> for Lost {
    fn from(refusal: Refusal) -> Self {
        Self::Unbought(Closed {
            reason: BEFORE_BUYING,
            code: refusal.name,
            message: refusal.message,
        })
    }
}

/// What the carrier answered, as the incumbent stores it.
pub struct Answer {
    /// Its shipment, label and tracking number.
    pub ids: [String; 3],
    pub result: Value,
}

impl Answer {
    /// The answer with the time it came.
    pub fn at(mut self, kind: Kind, at: &str) -> Self {
        let when = match kind {
            Kind::Purchase => "purchasedAt",
            Kind::Void | Kind::Unused => "voidedAt",
        };
        self.result[when] = at.into();
        self
    }
}

/// Buys the label a stored request asks for, under the operation's key at the provider. It asks
/// once and never again.
pub async fn purchase(easypost: &EasyPost, key: &str, request: &Value) -> Result<Answer, Lost> {
    let Some(order) = Order::read(key, request) else {
        return Err(Order::unread(request).into());
    };
    match easypost.purchase(&order).await {
        Ok(label) => Ok(sold(label)),
        Err(Unsold::Nothing(refusal)) => Err(refusal.into()),
        Err(Unsold::Uninsured(bought)) => Err(Lost::Uninsured(bought)),
        Err(Unsold::Unknown(error)) => Err(Lost::Unknown(error.code())),
    }
}

/// A bought label, as the incumbent stores it.
pub fn sold(label: Label) -> Answer {
    let result = json!({
        "providerName": PROVIDER,
        "providerMode": label.mode.as_str(),
        "providerShipmentId": label.shipment_id,
        "providerLabelId": label.label_id,
        "providerRateId": label.rate_id,
        "carrierName": label.carrier,
        "serviceLevel": label.service,
        "labelReference": label.label_id,
        "labelDocumentUrl": label.document_url,
        "trackingIdentifier": label.tracking,
        "publicTrackingUrl": label.tracking_url,
        "postageAmountCents": label.amount_cents,
        "postageCurrency": label.currency,
    });
    let ids = [label.shipment_id, label.label_id, label.tracking];
    Answer { ids, result }
}

/// The label that a channel order's shipment has, as the incumbent stores it.
pub fn on_shipment(sold: &Sold, at: &str) -> Value {
    json!({
        "providerName": PROVIDER,
        "providerMode": sold.mode.as_str(),
        "providerShipmentId": sold.shipment_id,
        "providerLabelId": sold.label_id,
        "carrierName": sold.carrier,
        "serviceLevel": sold.service,
        "labelDocumentUrl": sold.document_url,
        "trackingIdentifier": sold.tracking,
        "publicTrackingUrl": sold.tracking_url,
        "postageAmountCents": sold.amount_cents,
        "postageCurrency": sold.currency,
        "purchasedAt": at,
    })
}

/// The shipment, label and tracking number a seller's void names.
pub fn voided(request: &Value) -> Option<[String; 3]> {
    let named = |field: &str| request.get(field)?.as_str().map(str::to_owned);
    Some([
        named("providerShipmentId")?,
        named("providerLabelId")?,
        named("trackingIdentifier")?,
    ])
}

/// Asks for the money back of the label a stored request names, without looking at how that stands.
pub async fn void(easypost: &EasyPost, request: &Value) -> Result<Answer, Unanswered> {
    let ids = voided(request).ok_or_else(Unanswered::unasked)?;
    let voided = easypost.void(&ids[0]).await?;
    let result = json!({
        "providerName": PROVIDER,
        "providerMode": voided.mode.as_str(),
        "refundReference": voided.refund.reference,
        "refundStatus": voided.refund.status.as_str(),
    });
    Ok(Answer { ids, result })
}
