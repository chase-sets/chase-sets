//! What a shipment's own postage operations decide: whether its label may still be
//! bought or voided, and the facts a bought or voided label records
//! (`decideFulfillmentShipment`).
use chase_sets_fulfillment_order_source_runner::{
    admission::Phase,
    creation::address,
    shipment::{Shipment as Lifecycle, iso_text},
};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

pub mod carrier;

pub const ATTACHED: &str = "fulfillment.shipment.label-attached";
pub const UNBOUGHT: &str = "fulfillment.shipment.label-purchase-failed";
pub const VOIDED: &str = "fulfillment.shipment.label-voided";
pub const REFUND: &str = "fulfillment.shipment.label-refund-status-recorded";

/// Why an operation changes nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Halt {
    /// Its records contradict each other (`ShipmentHistoryPoisonedError`).
    Poisoned,
    /// The shipment does not take it.
    Refused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Purchase,
    Void,
    /// The void of a label that was bought and that its shipment never had.
    Unused,
}

impl Kind {
    /// None for a kind no shipment's operation has.
    pub fn named(text: &str) -> Option<Self> {
        match text {
            "purchase-usps-label" => Some(Self::Purchase),
            "void-label" => Some(Self::Void),
            "orphan-label-void" => Some(Self::Unused),
            _ => None,
        }
    }
}

/// How a label stands (`PostageLabelStatus`), of what is read here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    None,
    Purchased,
    PurchaseFailed,
    Requested,
    Voided,
    Rejected,
}

impl Standing {
    /// `labelStatusFromRefundStatus`
    fn of(refund: Option<&str>) -> Self {
        match refund {
            Some("refunded") => Self::Voided,
            Some("rejected") => Self::Rejected,
            _ => Self::Requested,
        }
    }
}

pub type Event = (&'static str, Value);

/// What the carrier calls a label it sold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sold<'a> {
    pub shipment: &'a str,
    pub label: &'a str,
    /// None for a label that got no number.
    pub tracking: Option<&'a str>,
}

impl<'a> Sold<'a> {
    /// From a purchase's stored answer or an unused label's void, which name it alike.
    pub fn read(of: &'a Value) -> Option<Self> {
        let named = |field: &str| of.get(field).and_then(Value::as_str);
        let tracking = of.get("trackingIdentifier").filter(|of| !of.is_null());
        Some(Self {
            shipment: named("providerShipmentId")?,
            label: named("providerLabelId")?,
            tracking: match tracking {
                Some(tracking) => Some(tracking.as_str()?),
                None => None,
            },
        })
    }
}

/// The members of `FulfillmentShipmentState` a postage operation reads.
#[derive(Debug, Clone)]
pub struct Shipment {
    status: Option<&'static str>,
    id: Option<Value>,
    order: Option<Value>,
    buyer: Option<Value>,
    seller: Option<String>,
    /// Whether an order group has it.
    is_held: bool,
    origin: Option<Value>,
    destination: Option<Value>,
    packed: bool,
    /// The provider's shipment of the label it has, or had last.
    parcel: Option<String>,
    /// That label.
    label: Option<String>,
    /// Every label it ever had.
    labels: Vec<String>,
    tracking: Option<String>,
    standing: Standing,
    refund: Option<String>,
    /// Each label's recorded refund, the latest last.
    refunds: Vec<(String, String)>,
}

impl Shipment {
    /// The shipment after its complete history. Refused for one that does not fold.
    pub fn fold(history: &[Fact]) -> Result<Self, Halt> {
        let lifecycle = Lifecycle::fold(history).map_err(|_| Halt::Refused)?;
        let mut shipment = Self {
            status: lifecycle.status(),
            id: lifecycle.id().filter(|id| !id.is_null()).cloned(),
            order: lifecycle.order().cloned(),
            buyer: None,
            seller: None,
            is_held: matches!(
                lifecycle.admissions().phase(),
                Some(Phase::Reserved | Phase::Committed)
            ),
            origin: None,
            destination: None,
            packed: false,
            parcel: None,
            label: None,
            labels: Vec::new(),
            tracking: None,
            standing: Standing::None,
            refund: None,
            refunds: Vec::new(),
        };
        for event in history {
            shipment.evolve(&event.kind, &event.payload);
        }
        Ok(shipment)
    }

    fn evolve(&mut self, kind: &str, data: &Value) {
        let text = |field: &str| data.get(field).and_then(Value::as_str);
        let refund = text("refundStatus");
        match kind {
            "fulfillment.shipment.created" => {
                self.buyer = data.get("buyerAccountId").cloned();
                self.seller = text("sellerAccountId").map(str::to_owned);
                self.origin = data.get("shippingOriginSnapshot").cloned();
                self.destination = data.get("shippingDestinationSnapshot").cloned();
            }
            "fulfillment.shipment.packing-started" => self.packed = false,
            "fulfillment.shipment.package-prepared" => self.packed = true,
            ATTACHED => {
                self.parcel = text("postageProviderShipmentId").map(str::to_owned);
                self.label = text("postageProviderLabelId").map(str::to_owned);
                self.tracking = text("trackingIdentifier").map(str::to_owned);
                self.standing = Standing::Purchased;
                self.refund = None;
                if let Some(label) = &self.label
                    && !label.is_empty()
                    && !self.labels.contains(label)
                {
                    self.labels.push(label.clone());
                }
            }
            UNBOUGHT => self.standing = Standing::PurchaseFailed,
            VOIDED => {
                self.standing = Standing::of(refund);
                self.refund = refund.map(str::to_owned);
            }
            REFUND => {
                let named = text("postageProviderLabelId").map(str::to_owned);
                let label = named.or_else(|| self.label.clone());
                if label.is_none() || label == self.label {
                    self.standing = Standing::of(refund);
                    self.refund = refund.map(str::to_owned);
                }
                if let (Some(label), Some(refund)) = (label, refund) {
                    self.refunds.push((label, refund.to_owned()));
                }
            }
            _ => {}
        }
    }

    /// The order it is for.
    pub fn order(&self) -> Option<&str> {
        self.order.as_ref().and_then(Value::as_str)
    }

    pub fn sold_by(&self, seller: &str) -> bool {
        self.seller.as_deref() == Some(seller)
    }

    /// Whether the shipment still takes what a reservation nobody took to the carrier
    /// was made for (`staleReservationRefusal`, but for the postage account).
    pub fn takes(&self, kind: Kind, request: &Value, label: Option<&str>) -> Result<(), Halt> {
        match kind {
            Kind::Purchase => self.awaits_label(),
            Kind::Void => {
                let label = voided_label(request, label)?;
                self.void_events(label, "submitted", None, None).map(drop)
            }
            // It never had that label.
            Kind::Unused => Ok(()),
        }
    }

    /// `assertShipmentAcceptsLabelPurchase`. A cancelled order's shipment still takes a
    /// label: only its seller cancels it once it is packed.
    fn awaits_label(&self) -> Result<(), Halt> {
        (self.id.is_some() && self.packed && self.status == Some("awaiting-label"))
            .then_some(())
            .ok_or(Halt::Refused)
    }

    /// Whether it has this label, or had it and gave it up itself (`shipmentKnowsLabel`).
    /// The provider's shipment names a label for certain. The other two are for labels
    /// recorded without it, or replaced since.
    pub fn knows(&self, sold: &Sold<'_>) -> bool {
        let plain = |tracking: &str| -> String {
            let kept = tracking.chars().filter(|c| !js::is_whitespace(*c));
            kept.collect::<String>().to_uppercase()
        };
        let tracking = sold.tracking.map(plain).filter(|own| !own.is_empty());
        self.parcel.as_deref() == Some(sold.shipment)
            || self.label.as_deref() == Some(sold.label)
            || self.labels.iter().any(|own| own == sold.label)
            || (tracking.is_some() && self.tracking.as_deref().map(plain) == tracking)
    }

    /// Whether it says already how the refund of its label ended, as the carrier's own
    /// message about it does.
    pub fn refund_decided(&self) -> bool {
        matches!(self.standing, Standing::Voided | Standing::Rejected)
    }

    /// What a bought label records, from the answer stored with its operation, and when
    /// it was bought. No event for a label the shipment knows, and None for one that it
    /// does not know and no longer takes.
    pub fn attach(
        &self,
        request: &Value,
        bought: &Value,
    ) -> Result<Option<(Vec<Event>, String)>, Halt> {
        let at = bought.get("purchasedAt").and_then(Value::as_str);
        let sold = Sold::read(bought).filter(|sold| sold.tracking.is_some());
        let (Some(sold), Some(at)) = (sold, at) else {
            return Err(Halt::Poisoned);
        };
        if self.knows(&sold) {
            return Ok(Some((Vec::new(), at.to_owned())));
        }
        if self.awaits_label().is_err() {
            return Ok(None);
        }
        let required = |field: &str| required(bought.get(field));
        let optional = |field: &str| optional(bought.get(field));
        let amount = bought.get("postageAmountCents");
        let amount = amount.filter(|amount| {
            let cents = amount.as_f64();
            cents.is_some_and(|cents| cents >= 0.0 && cents.fract() == 0.0)
        });
        let event = json!({
            "shipmentId": self.id,
            "shippingMethod": "standard",
            "carrierName": required("carrierName")?,
            "labelReference": required("labelReference")?,
            "labelDocumentUrl": optional("labelDocumentUrl")?,
            "trackingIdentifier": required("trackingIdentifier")?,
            "postageProviderName": optional("providerName")?,
            "postageProviderMode": optional("providerMode")?,
            "postageProviderShipmentId": optional("providerShipmentId")?,
            "postageProviderLabelId": optional("providerLabelId")?,
            "postageRateId": optional("providerRateId")?,
            "postageServiceLevel": optional("serviceLevel")?,
            "postageAmountCents": amount.ok_or(Halt::Refused)?,
            "postageCurrency": required("postageCurrency")?,
            "addressOverrideAudit": self.override_audit(request)?,
            "attachedAt": iso(bought.get("purchasedAt"))?,
        });
        Ok(Some((vec![(ATTACHED, event)], at.to_owned())))
    }

    /// What a purchase that bought nothing records (`RecordShipmentLabelPurchaseFailed`):
    /// the provider's name and mode, and why. The seller reads the message.
    pub fn purchase_failed(
        &self,
        provider: [&str; 2],
        code: &str,
        message: &str,
        at: &str,
    ) -> Result<Event, Halt> {
        self.awaits_label()?;
        let given = |text: &str| Some(js::trim(text).to_owned()).filter(|text| !text.is_empty());
        let [name, mode] = provider.map(given);
        let event = json!({
            "shipmentId": self.id,
            "postageProviderName": name.ok_or(Halt::Refused)?,
            "postageProviderMode": mode.ok_or(Halt::Refused)?,
            "errorCode": given(code),
            "errorMessage": given(message).ok_or(Halt::Refused)?,
            "failedAt": at,
        });
        Ok((UNBOUGHT, event))
    }

    /// The addresses a label was bought with in place of the shipment's own, or null.
    /// The request keeps the addresses sent, and the shipment the ones they replaced.
    fn override_audit(&self, request: &Value) -> Result<Value, Halt> {
        let Some(given) = request.get("addressOverride").filter(|of| of.is_object()) else {
            return Ok(Value::Null);
        };
        let side = given.get("changedSide").and_then(Value::as_str);
        let own = |snapshot: &Option<Value>| address(snapshot.as_ref()).map_err(|_| Halt::Refused);
        let sent = |party: &str| sent_address(request.get(party));
        let origin = own(&self.origin)?;
        let destination = own(&self.destination)?;
        let (sender, recipient) = match side {
            Some("sender") => (sent("sender")?, destination.clone()),
            Some("recipient") => (origin.clone(), sent("recipient")?),
            _ => (sent("sender")?, sent("recipient")?),
        };
        Ok(json!({
            "originalSenderSnapshot": origin,
            "submittedSenderAddress": sender,
            "originalRecipientSnapshot": destination,
            "submittedRecipientAddress": recipient,
            "changedSide": side,
            "reason": required(given.get("reason"))?,
            "actor": required(given.get("actor"))?,
            "timestamp": iso(given.get("timestamp"))?,
        }))
    }

    /// What a voided label records, from the answer stored with its operation. Nothing
    /// for a label whose refund is already decided.
    pub fn void(
        &self,
        request: &Value,
        label: Option<&str>,
        answer: &Value,
    ) -> Result<Vec<Event>, Halt> {
        let status = answer.get("refundStatus").and_then(Value::as_str);
        let status = status.filter(|status| *status == "submitted" || decided(status));
        let status = status.ok_or(Halt::Poisoned)?;
        if self.refund_decided() {
            return Ok(Vec::new());
        }
        let label = voided_label(request, label)?;
        let reference = answer.get("refundReference");
        self.void_events(label, status, reference, Some(answer.get("voidedAt")))
    }

    /// `VoidShipmentLabel`. Without a time it only says whether the shipment takes it.
    fn void_events(
        &self,
        label: &str,
        status: &str,
        reference: Option<&Value>,
        at: Option<Option<&Value>>,
    ) -> Result<Vec<Event>, Halt> {
        let label = js::trim(label);
        if self.id.is_none() || !self.labels.iter().any(|own| own == label) {
            return Err(Halt::Refused);
        }
        let status = js::trim(status);
        let last = matches!(status, "refunded" | "rejected");
        if !last && status != "submitted" {
            return Err(Halt::Refused);
        }
        let reference = optional(reference)?;
        let at = match at {
            Some(at) => iso(at)?,
            None => "",
        };
        let mut terminal = Vec::new();
        if last {
            match self.recorded(label) {
                Some(recorded) if recorded == status => return Ok(terminal),
                Some(_) => return Err(Halt::Refused),
                None => {}
            }
            let event = json!({
                "shipmentId": self.id,
                "postageProviderLabelId": label,
                "refundStatus": status,
                "refundReference": reference,
                "resolvedAt": at,
            });
            terminal.push((REFUND, event));
        }
        // Another label's, or one its void already asked for.
        if self.label.as_deref() != Some(label) || self.standing == Standing::Requested {
            return Ok(terminal);
        }
        if self.status != Some("label-attached") || self.standing != Standing::Purchased {
            return Err(Halt::Refused);
        }
        let event = json!({
            "shipmentId": self.id,
            "refundStatus": status,
            "refundReference": reference,
            "voidedAt": at,
        });
        terminal.insert(0, (VOIDED, event));
        Ok(terminal)
    }

    /// `recordedLabelRefundStatus`
    fn recorded(&self, label: &str) -> Option<&str> {
        let own = self.refunds.iter().rev().find(|(of, _)| of == label);
        if let Some((_, status)) = own.filter(|(_, status)| !status.is_empty()) {
            return Some(status);
        }
        let current = self
            .refund
            .as_deref()
            .filter(|_| self.label.as_deref() == Some(label));
        current.filter(|status| matches!(*status, "refunded" | "rejected"))
    }
}

/// The label an operation voids (`postageProviderLabelIdForOperation`).
fn voided_label<'a>(request: &'a Value, own: Option<&'a str>) -> Result<&'a str, Halt> {
    if !request.is_object() {
        return Err(Halt::Refused);
    }
    let label = own.or_else(|| request.get("providerLabelId").and_then(Value::as_str));
    label
        .filter(|label| !js::trim(label).is_empty())
        .ok_or(Halt::Poisoned)
}

/// Whether the carrier's word for a refund says how it ended (`normalizeProviderRefundStatus`).
fn decided(status: &str) -> bool {
    matches!(
        js::trim(status).to_lowercase().replace('_', "-").as_str(),
        "refunded" | "refund-successful" | "successful" | "rejected" | "refund-rejected" | "failed"
    )
}

/// `addressSnapshotFromPostage`
fn sent_address(of: Option<&Value>) -> Result<Value, Halt> {
    let of = of.ok_or(Halt::Refused)?;
    let snapshot = json!({
        "name": of.get("name"),
        "company": of.get("company"),
        "line1": of.get("street1"),
        "line2": of.get("street2"),
        "city": of.get("city"),
        "state": of.get("state"),
        "postalCode": of.get("postalCode"),
        "country": of.get("country"),
        "phone": of.get("phone"),
        "email": of.get("email"),
    });
    address(Some(&snapshot)).map_err(|_| Halt::Refused)
}

/// `normalizeOptionalText`, which throws on what is no text.
fn optional(of: Option<&Value>) -> Result<Option<&str>, Halt> {
    match of {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(js::trim(text)).filter(|text| !text.is_empty())),
        Some(_) => Err(Halt::Refused),
    }
}

fn required(of: Option<&Value>) -> Result<&str, Halt> {
    optional(of)?.ok_or(Halt::Refused)
}

fn iso(of: Option<&Value>) -> Result<&str, Halt> {
    iso_text(of).map_err(|_| Halt::Refused)
}
