//! The evidence Payments sends the processor when a payment is disputed, and what it
//! records of it: the rules of `submitPaymentDisputeEvidence`,
//! `assembleProcessorDisputeEvidence` and `disputeEvidenceReactionError`.
use chase_sets_payments_payment_outcome_runner::{CREATED, Payment, RECORDED};
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use chase_sets_stripe::{
    Error,
    disputes::{Evidence, SENDING},
};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const DISPUTED: &str = "payments.payment-disputed";
pub const SUBMITTED: &str = "payments.payment-dispute-evidence-submitted";
pub const UNAVAILABLE: &str = "payments.payment-dispute-evidence-unavailable";
pub const EVENT_TYPES: [&str; 1] = [DISPUTED];

/// The most characters, as JavaScript counts them, of a text that is assembled.
const LONGEST: usize = 4000;
/// `UNCONFIRMED_EVIDENCE_RETRY_MS`.
const RETRYING_MS: i64 = 60 * 60 * 1000;

pub const REPLAY: Replay = Replay {
    subscription: "payments.dispute-evidence-submission",
    projection: "payments-dispute-evidence-submission",
    source: "payments",
    target: "payments",
    version: 1,
    revision: 1,
    checkpoint: "payments-dispute-evidence-submission:payments:v1",
    lease: "projection-group:payments.payments-dispute-evidence-submission",
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    // The transaction stays open while Stripe is asked.
    idle_transaction_seconds: NonZeroU32::new(SENDING.as_secs() as u32 + 5).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(60),
    rejected: "payments dispute evidence submission rejected",
    interrupted: "payments dispute evidence submission interrupted",
};

type Object = Map<String, Value>;

/// Why a dispute's evidence is not decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent throws, which quarantines the payment's stream.
    Poison,
    /// A stored value this port does not render as the incumbent does. The group
    /// stalls on it.
    Shape,
}

/// A dispute that evidence can still be sent for.
#[derive(Debug, PartialEq)]
pub struct Dispute<'a> {
    data: &'a Object,
    pub payment: &'a str,
    pub orders: Vec<&'a str>,
    pub buyer: &'a str,
    /// What the processor calls the payment, and the processor.
    reference: &'a str,
    pub processor: &'a str,
    /// What the processor calls the dispute.
    pub id: &'a str,
    pub disputed_at: &'a str,
}

/// The dispute a fact reports, or none once it is over.
pub fn open(row: &Fact) -> Result<Option<Dispute<'_>>, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Shape)?;
    let state = data.get("disputeLifecycleState").and_then(Value::as_str);
    if row.kind != DISPUTED || !matches!(state, Some("created" | "updated")) {
        return Ok(None);
    }
    let text = |field: &str| data.get(field).and_then(Value::as_str).ok_or(Stop::Shape);
    let orders = data.get("orderIds").and_then(Value::as_array);
    let orders = orders.ok_or(Stop::Shape)?.iter().map(Value::as_str);
    Ok(Some(Dispute {
        data,
        payment: text("paymentId")?,
        orders: orders.collect::<Option<_>>().ok_or(Stop::Shape)?,
        buyer: text("buyerAccountId")?,
        reference: text("processorPaymentReference")?,
        processor: text("processorName")?,
        id: text("providerDisputeId")?,
        disputed_at: text("disputedAt")?,
    }))
}

impl Dispute<'_> {
    pub fn operation(&self) -> String {
        format!("dispute:{}:evidence", self.id)
    }

    pub fn key(&self) -> String {
        format!("payments:dispute:{}:evidence", self.id)
    }

    /// An optional text of it, without those that are empty.
    fn given(&self, field: &str) -> Result<Option<&str>, Stop> {
        match self.data.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.as_str()).filter(|text| !text.is_empty())),
            Some(_) => Err(Stop::Shape),
        }
    }

    /// `normalizeOrderIds`.
    fn order_ids(&self) -> Result<Vec<&str>, Stop> {
        let mut ids: Vec<&str> = Vec::new();
        for id in self.orders.iter().map(|id| js::trim(id)) {
            if id.is_empty() {
                return Err(Stop::Poison);
            }
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        if ids.is_empty() {
            return Err(Stop::Poison);
        }
        Ok(ids)
    }
}

/// A shipment of a disputed order, as Payments keeps it. Its times are PostgreSQL's text.
#[derive(Debug, Clone, PartialEq)]
pub struct Shipment {
    pub order: String,
    pub carrier: Option<String>,
    pub tracking: Option<String>,
    pub address: Option<Value>,
    pub lines: Value,
    pub labelled_at: Option<String>,
    pub dispatched_at: Option<String>,
    pub delivered_at: Option<String>,
}

/// What is sent, and what is recorded of it.
#[derive(Debug, PartialEq)]
pub struct Assembled {
    pub evidence: Evidence,
    pub summary: Value,
}

/// The evidence for a dispute, or none without a shipment that can be tracked. `emails` are
/// what the buyer gave for the orders.
pub fn assemble(
    dispute: &Dispute<'_>,
    emails: &[Option<String>],
    shipments: &[Shipment],
) -> Result<Option<Assembled>, Stop> {
    let tracked: Vec<(&Shipment, &str)> = shipments
        .iter()
        .filter_map(|shipment| Some((shipment, shipment.tracking.as_deref()?)))
        .filter(|(_, tracking)| !js::trim(tracking).is_empty())
        .collect();
    let Some((first, _)) = tracked.first() else {
        return Ok(None);
    };
    let numbers = distinct(tracked.iter().map(|(_, tracking)| *tracking));
    let carriers = tracked.iter().filter_map(|(of, _)| of.carrier.as_deref());
    let carriers = distinct(carriers.filter(|carrier| !carrier.is_empty()));
    let delivered = tracked
        .iter()
        .find_map(|(of, _)| of.delivered_at.as_deref());
    let address = address(first)?;
    let of_address = |field| address.map_or(Ok(None), |address| text(address, field));
    let email = emails.iter().flatten().map(|email| js::trim(email));
    let email = email.clone().find(|email| !email.is_empty());
    let shipped = first.dispatched_at.as_deref();
    let shipped = shipped.or(first.labelled_at.as_deref());
    let own = |text: &str| Some(text.to_owned());
    let evidence = Evidence {
        dispute: js::trim(dispute.id).to_owned(),
        payment_id: dispute.payment.to_owned(),
        payment: dispute.reference.to_owned(),
        charge: dispute.given("providerChargeReference")?.map(str::to_owned),
        customer_email: match email {
            Some(email) => own(email),
            None => of_address("email")?.map(str::to_owned),
        },
        customer_name: of_address("name")?.map(str::to_owned),
        product_description: Some(products(&tracked)?),
        shipping_address: address.map(written).transpose()?,
        shipping_carrier: Some(carriers.join(", ")),
        shipping_date: shipped.map(|at| at.chars().take(10).collect()),
        tracking_number: Some(numbers.join(", ")),
        text: Some(narrative(dispute, &tracked)?),
        idempotency_key: dispute.key(),
    };
    Ok(Some(Assembled {
        evidence,
        summary: summary(dispute, &numbers, &carriers, delivered)?,
    }))
}

/// Each text once, sorted as JavaScript sorts them.
fn distinct<'a>(texts: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut texts: Vec<String> = texts.map(str::to_owned).collect();
    js::sort(&mut texts);
    texts.dedup();
    texts
}

/// `normalizePaymentDisputeEvidenceSummary`.
fn summary(
    dispute: &Dispute<'_>,
    numbers: &[String],
    carriers: &[String],
    delivered: Option<&str>,
) -> Result<Value, Stop> {
    let plain = |texts: &[String]| {
        let mut plain: Vec<String> = Vec::new();
        for text in texts.iter().map(|text| js::trim(text)) {
            if !text.is_empty() && !plain.iter().any(|own| own == text) {
                plain.push(text.to_owned());
            }
        }
        plain
    };
    if delivered.is_some_and(|at| !plain_time(at)) {
        return Err(Stop::Shape);
    }
    Ok(json!({
        "trackingNumbers": plain(numbers),
        "carriers": plain(carriers),
        "deliveredAt": delivered,
        "orderIds": dispute.order_ids()?,
        "hasDeliveryProof": delivered.is_some(),
    }))
}

/// What is recorded of a dispute without evidence to send.
pub fn nothing_to_send(dispute: &Dispute<'_>, shipments: &[Shipment]) -> Result<Value, Stop> {
    let delivered = shipments.iter().find_map(|of| of.delivered_at.as_deref());
    let mut summary = summary(dispute, &[], &[], delivered)?;
    summary["hasDeliveryProof"] = json!(false);
    Ok(summary)
}

/// Whether PostgreSQL wrote a time the incumbent's `Date.parse` reads: one of a year with
/// four digits.
fn plain_time(text: &str) -> bool {
    let day = text.as_bytes().get(..11);
    let digits = |of: &[u8]| of.iter().all(u8::is_ascii_digit);
    day.is_some_and(|day| {
        let (year, month, date) = (&day[..4], &day[5..7], &day[8..10]);
        let apart = day[4] == b'-' && day[7] == b'-' && day[10] == b' ';
        apart && digits(year) && digits(month) && digits(date) && day[0] != b'0'
    }) && !text.ends_with(" BC")
}

fn address(shipment: &Shipment) -> Result<Option<&Object>, Stop> {
    match &shipment.address {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(address)) => Ok(Some(address)),
        Some(_) => Err(Stop::Shape),
    }
}

/// A field the incumbent trims, which throws for anything but a text.
fn text<'a>(of: &'a Object, field: &str) -> Result<Option<&'a str>, Stop> {
    match of.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(Stop::Poison),
    }
}

/// A field as a template literal writes it.
fn template(of: &Object, field: &str) -> Result<String, Stop> {
    match of.get(field) {
        None => Ok("undefined".to_owned()),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Shape),
        Some(value) => Ok(js::stringify(value)),
    }
}

/// `formatAddress`.
fn written(address: &Object) -> Result<String, Stop> {
    let place = format!(
        "{}, {} {}",
        template(address, "city")?,
        template(address, "state")?,
        template(address, "postalCode")?
    );
    let mut lines = Vec::new();
    for field in ["name", "company", "line1", "line2"] {
        lines.extend(text(address, field)?);
    }
    lines.push(&place);
    lines.extend(text(address, "country")?);
    lines.retain(|line| !js::trim(line).is_empty());
    Ok(lines.join("\n"))
}

/// `productDescription`.
fn products(shipments: &[(&Shipment, &str)]) -> Result<String, Stop> {
    let mut products: Vec<String> = Vec::new();
    for (shipment, _) in shipments {
        for line in shipment.lines.as_array().ok_or(Stop::Shape)? {
            let line = match line {
                Value::Null => return Err(Stop::Poison),
                line => line.as_object().ok_or(Stop::Shape)?,
            };
            let quantity = match line.get("quantity") {
                None | Some(Value::Null) => String::new(),
                Some(Value::Number(quantity)) if quantity.as_f64().is_some_and(|of| of <= 1.0) => {
                    String::new()
                }
                Some(quantity @ Value::Number(_)) => format!("{} x ", js::stringify(quantity)),
                Some(_) => return Err(Stop::Shape),
            };
            let mut words = Vec::new();
            for field in ["itemTitle", "itemSubtitle", "productSummary"] {
                words.extend(text(line, field)?.map(js::trim));
            }
            words.retain(|word| !word.is_empty());
            let product = quantity + &words.join(" - ");
            if !product.is_empty() && !products.contains(&product) {
                products.push(product);
            }
        }
    }
    Ok(cut(&products.join("\n")))
}

/// `disputeNarrative`.
fn narrative(dispute: &Dispute<'_>, shipments: &[(&Shipment, &str)]) -> Result<String, Stop> {
    let after = |words: &str, text: Option<&str>, end: &str| {
        text.map_or_else(String::new, |text| format!("{words}{text}{end}"))
    };
    let mut lines = vec![
        format!(
            "Chase Sets automatically assembled this dispute evidence from platform order and fulfillment records for payment {}.",
            dispute.payment
        ),
        format!(
            "Dispute {}{}{}.",
            dispute.id,
            after(" reason ", dispute.given("disputeReason")?, ""),
            after(" due ", dispute.given("disputeEvidenceDueAt")?, "")
        ),
    ];
    for (shipment, tracking) in shipments {
        lines.push(format!(
            "Order {} shipped via {} tracking {tracking}.{}{}{}",
            shipment.order,
            shipment.carrier.as_deref().unwrap_or("carrier"),
            after(" Dispatched at ", shipment.dispatched_at.as_deref(), "."),
            after(
                " Delivery confirmed at ",
                shipment.delivered_at.as_deref(),
                "."
            ),
            address(shipment)?.map_or(Ok(String::new()), verified)?
        ));
    }
    let payouts = match dispute.data.get("sellerPayouts") {
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(payouts) => payouts.as_array().ok_or(Stop::Shape)?,
    };
    let mut references = Vec::new();
    for payout in payouts {
        let payout = payout.as_object().ok_or(Stop::Shape)?;
        references.push(format!(
            "{}: seller payout {}",
            template(payout, "orderId")?,
            template(payout, "sellerPayoutAmount")?
        ));
    }
    if !references.is_empty() {
        let references = references.join("; ");
        lines.push(format!("Settlement exposure references: {references}."));
    }
    Ok(cut(&lines.join("\n")))
}

/// `addressVerificationNarrative`.
fn verified(address: &Object) -> Result<String, Stop> {
    let verification = match address.get("verification") {
        None | Some(Value::Null) => return Ok(String::new()),
        Some(verification) => verification.as_object().ok_or(Stop::Shape)?,
    };
    let decision = match verification.get("buyerDecision").and_then(Value::as_str) {
        Some("kept-original") => " Buyer confirmed the original unverified shipping address.",
        Some("accepted-suggested") => " Buyer accepted the standardized shipping address.",
        Some("provider-unavailable") => {
            " Address verification provider was unavailable at checkout, so the address was accepted as unverified."
        }
        _ => "",
    };
    Ok(format!(
        " Address verification status: {} via {} at {}.{decision}",
        template(verification, "status")?,
        template(verification, "source")?,
        template(verification, "checkedAt")?
    ))
}

/// `slice(0, 4000)`. A character it would cut in two is sent as the replacement character,
/// as the incumbent's form is.
fn cut(text: &str) -> String {
    let kept: Vec<u16> = text.encode_utf16().take(LONGEST).collect();
    String::from_utf16_lossy(&kept)
}

/// The disputed payment, once its history is known to be one this port can read.
pub fn payment(history: &[Fact]) -> Result<Payment, Stop> {
    // The incumbent refuses a payment that was never created, and only that.
    let created = |fact: &Fact| fact.kind == CREATED || fact.kind == RECORDED;
    if !history.iter().any(created) {
        return Err(Stop::Poison);
    }
    match Payment::read(history) {
        Ok(Some(payment)) => Ok(payment),
        _ => Err(Stop::Shape),
    }
}

/// The last thing recorded of the evidence for a dispute: its event type.
fn recorded<'a>(history: &'a [Fact], dispute: &str) -> Option<&'a str> {
    let own = |fact: &&Fact| {
        [SUBMITTED, UNAVAILABLE].contains(&fact.kind.as_str())
            && fact.payload["providerDisputeId"] == dispute
    };
    history.iter().rfind(own).map(|fact| fact.kind.as_str())
}

/// `RecordPaymentDisputeEvidenceUnavailable`: the event's payload, or none for a dispute
/// something was already recorded of.
pub fn unavailable(
    history: &[Fact],
    dispute: &str,
    summary: Value,
    at: &str,
) -> Result<Option<Value>, Stop> {
    let payment = payment(history)?;
    let dispute = required(dispute)?;
    if recorded(history, dispute).is_some() {
        return Ok(None);
    }
    Ok(Some(json!({
        "paymentId": payment.id(),
        "orderIds": payment.orders(),
        "providerDisputeId": dispute,
        "reason": "tracking-unavailable",
        "evidenceSummary": summary,
        "recordedAt": at,
    })))
}

/// `RecordPaymentDisputeEvidenceSubmitted`: the event's payload, or none for a dispute
/// whose evidence was already recorded as sent.
pub fn submitted(
    history: &[Fact],
    (dispute, status): (&str, &str),
    summary: Value,
    at: &str,
) -> Result<Option<Value>, Stop> {
    let payment = payment(history)?;
    let dispute = required(dispute)?;
    if recorded(history, dispute) == Some(SUBMITTED) {
        return Ok(None);
    }
    Ok(Some(json!({
        "paymentId": payment.id(),
        "orderIds": payment.orders(),
        "providerDisputeId": dispute,
        "processorName": payment.processor(),
        "processorPaymentReference": payment.reference(),
        "processorStatus": required(status)?,
        "evidenceSummary": summary,
        "submittedAt": at,
    })))
}

/// `normalizeRequiredText`.
fn required(text: &str) -> Result<&str, Stop> {
    Some(js::trim(text))
        .filter(|text| !text.is_empty())
        .ok_or(Stop::Poison)
}

/// What is recorded of an operation whose dispute ended without evidence.
pub fn closed(status: &str) -> String {
    format!("The dispute closed ({status}) before the processor had any evidence.")
}

/// Whether evidence that Stripe did not confirm holds only its own payment, for an
/// operator. If not, it is sent again and later disputes wait.
pub fn stands(error: Error, recorded_at: &str, now_ms: i64) -> Result<bool, Stop> {
    // Stripe repeats a 500 for the same key, for at least a day.
    if let Error::Refused(status @ 400..=500) = error
        && !matches!(status, 409 | 429)
    {
        return Ok(true);
    }
    match time::parse(recorded_at) {
        Parsed::Ms(recorded) => Ok(now_ms - recorded >= RETRYING_MS),
        _ => Err(Stop::Shape),
    }
}
