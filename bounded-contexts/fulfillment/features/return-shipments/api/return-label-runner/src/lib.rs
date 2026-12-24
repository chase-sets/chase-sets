//! Fulfillment's `fulfillment.return-shipment-deadline-sweep` and
//! `fulfillment.return-label-purchase-reconciliation` as leased scheduled jobs.
//! The first expires returns nobody shipped in time and asks for the money back
//! on their labels. The second finds out what became of a label purchase that was
//! never settled. Neither buys a label. See the README for what differs from the
//! incumbent.
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub(crate) const LABEL_READY: &str = "fulfillment.return-shipment.label-ready.v1";
pub(crate) const LABEL_VOIDED: &str = "fulfillment.return-shipment.label-voided.v1";
pub(crate) const EXPIRED: &str = "fulfillment.return-shipment.expired.v1";

/// The provider's name on every label and operation (`providerName`).
pub(crate) const PROVIDER: &str = "easypost";
/// Why the sweep voids a label and expires its return.
pub(crate) const LAPSED: &str = "return-shipping-window-lapsed";
/// The policy of a return whose request names none.
pub(crate) const POLICY: &str = "return-policy";

/// The return's stored facts, or a command on them, are what the incumbent
/// refuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

/// An event a command decided: its type and payload.
pub type Event = (&'static str, Value);

/// How far a return has come (`status`), as far as these jobs tell it apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Status {
    /// No such return.
    #[default]
    Unknown,
    Requested,
    ReadyToShip,
    /// The carrier or the facility has had the parcel.
    InCustody,
    /// Cancelled or expired.
    Ended,
}

/// A label's ids at the provider, as the return keeps them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bought {
    pub shipment_id: String,
    pub label_id: String,
    pub tracking: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
enum Label {
    /// None is bought, or its purchase failed.
    #[default]
    Missing,
    /// None where the return does not keep all three ids.
    Ready(Option<Bought>),
    Voided,
}

/// What `evolveReturnShipment` keeps of a return that these jobs decide from.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Return {
    id: Option<String>,
    remedy: Option<String>,
    policy: Option<String>,
    status: Status,
    label: Label,
}

/// A label the provider sold, as `MarkReturnShipmentLabelReady` takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sold<'a> {
    pub bought: &'a Bought,
    pub carrier: &'a str,
    pub document_url: &'a str,
    pub mode: &'a str,
    pub amount_cents: Option<i64>,
    pub currency: &'a str,
}

impl Return {
    pub fn read(history: &[Fact]) -> Result<Self, Refused> {
        let mut state = Self::default();
        for fact in history {
            state.apply(fact)?;
        }
        Ok(state)
    }

    fn apply(&mut self, fact: &Fact) -> Result<(), Refused> {
        let of = &fact.payload;
        let name = fact
            .kind
            .strip_prefix("fulfillment.return-shipment.")
            .ok_or(Refused)?;
        match name {
            "requested.v1" | "requested.v2" => {
                let metadata = of
                    .get("metadata")
                    .filter(|m| m.is_object())
                    .ok_or(Refused)?;
                *self = Self {
                    id: text(of, "returnShipmentId")?,
                    remedy: text(of, "remedyId")?,
                    policy: text(metadata, "policyVersion")?,
                    status: Status::Requested,
                    label: Label::Missing,
                };
            }
            "label-ready.v1" => {
                self.status = Status::ReadyToShip;
                let id = |field| Ok(text(of, field)?.filter(|id| !id.is_empty()));
                let ids = (
                    id("postageProviderShipmentId")?,
                    id("postageProviderLabelId")?,
                    id("trackingIdentifier")?,
                );
                self.label = Label::Ready(match ids {
                    (Some(shipment_id), Some(label_id), Some(tracking)) => Some(Bought {
                        shipment_id,
                        label_id,
                        tracking,
                    }),
                    _ => None,
                });
            }
            "label-purchase-failed.v1" => self.label = Label::Missing,
            "label-voided.v1" => self.label = Label::Voided,
            "carrier-accepted.v1"
            | "in-transit-recorded.v1"
            | "delivered.v1"
            | "facility-intake-completed.v1" => self.status = Status::InCustody,
            "cancelled.v1" | "expired.v1" => self.status = Status::Ended,
            "facility-intake-corrected.v1"
            | "duplicate-intake-scan-observed.v1"
            | "exception-raised.v1" => {}
            _ => return Err(Refused),
        }
        Ok(())
    }

    /// Whether its label is still to be bought.
    pub fn requested(&self) -> bool {
        self.status == Status::Requested
    }

    /// Whether its parcel is still with the buyer.
    pub fn waiting(&self) -> bool {
        matches!(self.status, Status::Requested | Status::ReadyToShip)
    }

    /// The remedy it is for.
    pub fn remedy(&self) -> Result<&str, Refused> {
        self.remedy.as_deref().ok_or(Refused)
    }

    /// The label whose money can be asked back.
    pub fn bought(&self) -> Option<&Bought> {
        match &self.label {
            Label::Ready(bought) => bought.as_ref(),
            Label::Missing | Label::Voided => None,
        }
    }

    /// `VoidReturnShipmentLabel` for the operation `key`. None when the label is
    /// voided already.
    pub fn void(
        &self,
        key: &str,
        refund: &str,
        reference: Option<&str>,
        at: &str,
    ) -> Result<Option<Event>, Refused> {
        match (&self.label, self.status) {
            (Label::Voided, _) => return Ok(None),
            (Label::Missing, _) | (_, Status::InCustody) => return Err(Refused),
            (Label::Ready(_), _) => {}
        }
        let reference = reference.map(js::trim).filter(|text| !text.is_empty());
        let payload = json!({
            "returnShipmentId": self.id()?,
            "refundStatus": refund,
            "refundReference": reference,
            "reason": LAPSED,
            "metadata": self.metadata(&format!("{key}:void"), key)?,
            "voidedAt": at,
        });
        Ok(Some((LABEL_VOIDED, payload)))
    }

    /// `ExpireReturnShipment` for the return named `id`, which must be waiting.
    pub fn expire(&self, id: &str, at: &str) -> Result<Event, Refused> {
        if !self.waiting() {
            return Err(Refused);
        }
        let named = format!("return-shipment:{id}");
        let metadata = self.metadata(
            &format!("{named}:deadline-sweep"),
            &format!("{named}:expire"),
        );
        let payload = json!({
            "returnShipmentId": self.id()?,
            "reason": LAPSED,
            "metadata": metadata?,
            "expiredAt": at,
        });
        Ok((EXPIRED, payload))
    }

    /// `MarkReturnShipmentLabelReady` with the label that the operation `operation`
    /// bought under `key`, for a return still to be labelled.
    pub fn attach(
        &self,
        operation: &str,
        key: &str,
        sold: &Sold<'_>,
        at: &str,
    ) -> Result<Event, Refused> {
        if !self.requested() {
            return Err(Refused);
        }
        let currency = js::trim(sold.currency);
        let payload = json!({
            "returnShipmentId": self.id()?,
            "carrierName": required(sold.carrier)?,
            "trackingIdentifier": required(&sold.bought.tracking)?,
            "labelProviderReference": required(&sold.bought.label_id)?,
            "labelDocumentUrl": required(sold.document_url)?,
            "postageProviderName": PROVIDER,
            "postageProviderMode": sold.mode,
            "postageProviderShipmentId": required(&sold.bought.shipment_id)?,
            "postageProviderLabelId": required(&sold.bought.label_id)?,
            "postageAmountCents": sold.amount_cents,
            "estimatedPostageAmountCents": null,
            "postageCurrency": (!currency.is_empty()).then_some(currency),
            "metadata": self.metadata(&format!("{operation}:recover"), key)?,
            "readyAt": at,
        });
        Ok((LABEL_READY, payload))
    }

    fn id(&self) -> Result<&str, Refused> {
        self.id.as_deref().ok_or(Refused)
    }

    /// `normalizeMetadata`.
    fn metadata(&self, causation: &str, key: &str) -> Result<Value, Refused> {
        Ok(json!({
            "correlationRemedyId": self.remedy()?,
            "causationId": required(causation)?,
            "idempotencyKey": required(key)?,
            "policyVersion": required(self.policy.as_deref().unwrap_or(POLICY))?,
        }))
    }
}

/// `normalizeRequiredText`.
fn required(text: &str) -> Result<&str, Refused> {
    Some(js::trim(text))
        .filter(|t| !t.is_empty())
        .ok_or(Refused)
}

/// A field's text. None when it is absent or null.
fn text(of: &Value, field: &str) -> Result<Option<String>, Refused> {
    match of.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(Refused),
    }
}
