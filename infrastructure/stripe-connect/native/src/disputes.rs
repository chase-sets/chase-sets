//! How native code sends Stripe the evidence for a dispute and asks which disputes a payment has, as
//! `submitDisputeEvidence` and `retrievePaymentDisputes` of `createStripePaymentProcessorGateway` do.
use super::{
    Error, LIMIT, Stripe,
    events::{self, LARGEST_DISPUTE_PAGE},
    payments::{reference, text},
    read_within, take, trim,
};
use serde_json::{Value, json};
use std::time::Duration;

/// The longest sending evidence may take, asking what became of it included.
pub const SENDING: Duration = LIMIT.saturating_mul(2);

/// Statuses in which Stripe takes no more evidence.
const OVER: [&str; 4] = ["won", "lost", "warning_closed", "prevented"];

/// Every status Stripe documents for a dispute. One it adds later says nothing here about the money.
const KNOWN: [&str; 9] = [
    "warning_needs_response",
    "warning_under_review",
    "warning_closed",
    "needs_response",
    "under_review",
    "won",
    "lost",
    "prevented",
    "charge_refunded",
];

/// A dispute as it stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Standing {
    pub id: String,
    /// As its own report would say it: `updated`, `won` or `lost`. None for a status nobody knows here.
    pub lifecycle: Option<&'static str>,
    /// In cents, like the fee. None if it is not said, or not in US dollars.
    pub amount: Option<i64>,
    pub fee: Option<i64>,
}

/// What is sent for a dispute. A field of the evidence that is absent or blank is left out,
/// and the space around the others is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Evidence {
    pub dispute: String,
    pub payment_id: String,
    /// What Stripe calls the payment.
    pub payment: String,
    pub charge: Option<String>,
    pub customer_email: Option<String>,
    pub customer_name: Option<String>,
    pub product_description: Option<String>,
    pub shipping_address: Option<String>,
    pub shipping_carrier: Option<String>,
    pub shipping_date: Option<String>,
    pub tracking_number: Option<String>,
    pub text: Option<String>,
    pub idempotency_key: String,
}

/// What came of sending it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sent {
    /// Whether Stripe has evidence. If not, the dispute ended without any.
    pub taken: bool,
    /// What Stripe calls the dispute, exactly as it wrote it. None if it did not say.
    pub dispute: Option<String>,
    /// Stripe's own word for how the dispute stands.
    pub status: String,
}

impl Evidence {
    fn form(&self) -> Vec<(&'static str, &str)> {
        let fields = [
            ("evidence[customer_email_address]", &self.customer_email),
            ("evidence[customer_name]", &self.customer_name),
            ("evidence[product_description]", &self.product_description),
            ("evidence[shipping_address]", &self.shipping_address),
            ("evidence[shipping_carrier]", &self.shipping_carrier),
            ("evidence[shipping_date]", &self.shipping_date),
            ("evidence[shipping_tracking_number]", &self.tracking_number),
            ("evidence[uncategorized_text]", &self.text),
        ];
        let given = fields
            .into_iter()
            .filter_map(|(name, field)| Some((name, trim(field.as_deref()?))))
            .filter(|(_, field)| !field.is_empty());
        let mut form: Vec<_> = given.collect();
        form.extend([
            ("submit", "true"),
            ("metadata[payment_id]", self.payment_id.as_str()),
            ("metadata[processor_payment_reference]", &self.payment),
        ]);
        let charge = self.charge.as_deref().filter(|charge| !charge.is_empty());
        form.extend(charge.map(|charge| ("metadata[provider_charge_reference]", charge)));
        form
    }
}

impl Stripe {
    /// Every dispute of the payment `intent`. An error unless Stripe says all of them, and of that payment.
    pub async fn disputes_of(&self, intent: &str) -> Result<Vec<Standing>, Error> {
        let query = [("payment_intent", intent), ("limit", "100")];
        let reply = self.ask(self.reading(&["disputes"], &query)?).await?;
        if !reply.status().is_success() {
            return Err(Error::Refused(reply.status().as_u16()));
        }
        let mut page = read_within(LARGEST_DISPUTE_PAGE, reply).await?;
        // A payment has a few disputes at most, so a list that goes on is not one to act on.
        let (Some(false), Value::Array(disputes)) =
            (page["has_more"].as_bool(), take(&mut page, "data"))
        else {
            return Err(Error::Unreadable);
        };
        disputes
            .into_iter()
            .map(|dispute| standing(dispute, intent))
            .collect()
    }

    /// Sends the evidence, and says so once Stripe has some, whoever sent it.
    ///
    /// Stripe keeps its first answer to a key, a 500 included, and refuses the key once the
    /// evidence differs. Neither says whether evidence arrived, so the dispute is asked.
    pub async fn submit_evidence(&self, evidence: &Evidence) -> Result<Sent, Error> {
        let path = ["disputes", trim(&evidence.dispute)];
        let request = self
            .writing(&path)?
            .form(&evidence.form())
            .header("Idempotency-Key", trim(&evidence.idempotency_key));
        let refused = match self.send(request).await {
            Ok(dispute) => return sent(&dispute, true),
            Err(refused @ Error::Refused(400 | 500)) => refused,
            Err(error) => return Err(error),
        };
        let dispute = self.send(self.reading(&path, &[])?).await?;
        if !dispute.is_object() {
            return Err(Error::Unreadable);
        }
        if has_evidence(&dispute) {
            return sent(&dispute, true);
        }
        match text(&dispute, "status")? {
            Some(status) if OVER.contains(&status) => sent(&dispute, false),
            _ => Err(refused),
        }
    }
}

/// Whether evidence was ever submitted for it.
fn has_evidence(dispute: &Value) -> bool {
    let count = dispute["evidence_details"]["submission_count"].as_f64();
    count.is_some_and(|count| count != 0.0)
}

fn sent(dispute: &Value, taken: bool) -> Result<Sent, Error> {
    if !dispute.is_object() {
        return Err(Error::Unreadable);
    }
    let named = text(dispute, "id")?.and(dispute["id"].as_str());
    let status = match &dispute["status"] {
        Value::Null => "unknown",
        Value::String(status) => trim(status),
        _ => return Err(Error::Unreadable),
    };
    Ok(Sent {
        taken,
        dispute: named.map(str::to_owned),
        status: status.to_owned(),
    })
}

/// A dispute of the payment `intent`, read as its own report would be.
fn standing(dispute: Value, intent: &str) -> Result<Standing, Error> {
    let id = text(&dispute, "id")?.ok_or(Error::Unreadable)?.to_owned();
    let status = text(&dispute, "status")?.ok_or(Error::Unreadable)?;
    if reference(&dispute, "payment_intent")? != Some(intent) {
        return Err(Error::Unreadable);
    }
    let is_known = KNOWN.contains(&status);
    // Stripe reports these two ends as a closed dispute that was not won.
    let told = match status {
        "prevented" | "charge_refunded" => "charge.dispute.closed",
        _ => "charge.dispute.updated",
    };
    let report = json!({ "id": id, "type": told, "data": { "object": dispute } });
    let told = events::read(&report)?.and_then(|event| event.dispute);
    let told = told.ok_or(Error::Unreadable)?;
    let amount = match told.amount.filter(|_| told.is_usd) {
        Some(cents) if cents.fract() != 0.0 || cents >= 9e15 => return Err(Error::Unreadable),
        cents => cents.map(|cents| cents as i64),
    };
    Ok(Standing {
        id,
        lifecycle: is_known.then_some(told.lifecycle),
        amount,
        fee: told.fee,
    })
}
