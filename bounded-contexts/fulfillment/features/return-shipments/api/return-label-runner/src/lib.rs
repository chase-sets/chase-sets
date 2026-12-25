//! Fulfillment's return label jobs as leased scheduled jobs.
//! `fulfillment.return-shipment-deadline-sweep` expires returns nobody shipped in time
//! and asks for the money back on their labels.
//! `fulfillment.return-label-purchase-reconciliation` finds out what became of a label
//! purchase that was never settled. `fulfillment.support-return-labels` buys the labels
//! that support cases ask for and voids those of cancelled ones. It is the only one that
//! buys. See the README for what differs from the incumbent.
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg_attr(not(feature = "native-postgres"), allow(dead_code))]
mod support;
#[cfg(test)]
mod tests;

pub(crate) const REQUESTED: &str = "fulfillment.return-shipment.requested.v2";
pub(crate) const LABEL_FAILED: &str = "fulfillment.return-shipment.label-purchase-failed.v1";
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
    #[default]
    Missing,
    /// Its purchase failed.
    Failed,
    /// None where the return does not keep all three ids.
    Ready(Option<Bought>),
    Voided,
}

/// What `evolveReturnShipment` keeps of a return that these jobs decide from.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Return {
    /// The request as it was recorded.
    request: Value,
    id: Option<String>,
    remedy: Option<String>,
    policy: Option<String>,
    status: Status,
    label: Label,
}

/// How a label's fact is named (`ReturnShipmentFactMetadata`).
#[derive(Debug, Clone, Copy)]
pub struct Marks<'a> {
    pub causation: &'a str,
    pub key: &'a str,
    /// None is the return's own.
    pub policy: Option<&'a str>,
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
            state.apply(&fact.kind, &fact.payload)?;
        }
        Ok(state)
    }

    /// The return that `request` starts.
    pub fn started((kind, payload): &Event) -> Result<Self, Refused> {
        let mut state = Self::default();
        state.apply(kind, payload)?;
        Ok(state)
    }

    fn apply(&mut self, kind: &str, of: &Value) -> Result<(), Refused> {
        let name = kind
            .strip_prefix("fulfillment.return-shipment.")
            .ok_or(Refused)?;
        match name {
            "requested.v1" | "requested.v2" => {
                let metadata = of
                    .get("metadata")
                    .filter(|m| m.is_object())
                    .ok_or(Refused)?;
                *self = Self {
                    request: of.clone(),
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
            "label-purchase-failed.v1" => self.label = Label::Failed,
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

    /// Whether it was ever asked for.
    pub fn known(&self) -> bool {
        self.status != Status::Unknown
    }

    /// Whether it has a label that was not voided.
    pub fn labelled(&self) -> bool {
        matches!(self.label, Label::Ready(_))
    }

    /// Whether the failure of its purchase is the last thing recorded of its label.
    pub fn failed(&self) -> bool {
        self.label == Label::Failed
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
            Label::Missing | Label::Failed | Label::Voided => None,
        }
    }

    /// `VoidReturnShipmentLabel` for the operation `key` and why. None when the label is
    /// voided already.
    pub fn void(
        &self,
        key: &str,
        reason: &str,
        refund: &str,
        reference: Option<&str>,
        at: &str,
    ) -> Result<Option<Event>, Refused> {
        match (&self.label, self.status) {
            (Label::Voided, _) => return Ok(None),
            (Label::Missing | Label::Failed, _) | (_, Status::InCustody) => return Err(Refused),
            (Label::Ready(_), _) => {}
        }
        let reference = reference.map(js::trim).filter(|text| !text.is_empty());
        let payload = json!({
            "returnShipmentId": self.id()?,
            "refundStatus": refund,
            "refundReference": reference,
            "reason": reason,
            "metadata": self.metadata(&Marks {
                causation: &format!("{key}:void"),
                key,
                policy: None,
            })?,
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
        let metadata = self.metadata(&Marks {
            causation: &format!("{named}:deadline-sweep"),
            key: &format!("{named}:expire"),
            policy: None,
        });
        let payload = json!({
            "returnShipmentId": self.id()?,
            "reason": LAPSED,
            "metadata": metadata?,
            "expiredAt": at,
        });
        Ok((EXPIRED, payload))
    }

    /// `MarkReturnShipmentLabelReady` with a label that was bought, for a return still to
    /// be labelled.
    pub fn attach(&self, marks: &Marks<'_>, sold: &Sold<'_>, at: &str) -> Result<Event, Refused> {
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
            "metadata": self.metadata(marks)?,
            "readyAt": at,
        });
        Ok((LABEL_READY, payload))
    }

    fn id(&self) -> Result<&str, Refused> {
        self.id.as_deref().ok_or(Refused)
    }

    /// `normalizeMetadata`.
    fn metadata(&self, marks: &Marks<'_>) -> Result<Value, Refused> {
        let policy = marks.policy.or(self.policy.as_deref()).unwrap_or(POLICY);
        Ok(json!({
            "correlationRemedyId": self.remedy()?,
            "causationId": required(marks.causation)?,
            "idempotencyKey": required(marks.key)?,
            "policyVersion": required(policy)?,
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
