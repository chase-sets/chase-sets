//! What Stripe tells of payments by itself: `mapWebhookEvent` and `parseWebhook` of
//! infrastructure/stripe-payments. An event names a charge or a payment method more often than it
//! says what became of it, so some of it has to be asked for.
use super::{
    Error, Stripe,
    methods::{self, Method},
    payments::{Kind, Liability, Returned, liability, reference, returned, text, three_d_secure},
    read_within, take, trim,
};
use serde_json::Value;

/// What has happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Happened {
    Authorized,
    Captured,
    Failed,
    Cancelled,
    Refunded,
    Disputed,
    FraudWarning,
    ReviewOpened,
    ReviewClosed,
    MethodSaved,
    MethodNotSaved,
    MethodDetached,
    TokenUsed,
    TokenDeactivated,
}

impl Happened {
    /// `PaymentProcessorWebhookEvent["kind"]`
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Authorized => "payment-authorized",
            Self::Captured => "payment-captured",
            Self::Failed => "payment-failed",
            Self::Cancelled => "payment-cancelled",
            Self::Refunded => "payment-refunded",
            Self::Disputed => "payment-disputed",
            Self::FraudWarning => "payment-early-fraud-warning",
            Self::ReviewOpened => "payment-fraud-review-opened",
            Self::ReviewClosed => "payment-fraud-review-closed",
            Self::MethodSaved => "saved-payment-setup-succeeded",
            Self::MethodNotSaved => "saved-payment-setup-failed",
            Self::MethodDetached => "saved-payment-method-detached",
            Self::TokenUsed => "shared-payment-token-used",
            Self::TokenDeactivated => "shared-payment-token-deactivated",
        }
    }
}

/// `PaymentProcessorWebhookEvent`, without its id and time. Amounts are in minor units, and only
/// those above zero are told.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub happened: Happened,
    /// What `reference` is at Stripe, by its name.
    pub kind: Kind,
    /// The payment intent, Checkout Session, setup intent, charge or payment method it is about.
    pub reference: String,
    /// The warning, review, token, refund or dispute itself.
    pub object: Option<String>,
    /// The payment it was created for, which Stripe keeps in its metadata.
    pub payment: Option<String>,
    /// Stripe's own word for how it stands.
    pub status: String,
    pub failure_code: Option<String>,
    pub failure_message: Option<String>,
    pub consent: Option<String>,
    pub consent_text: Option<String>,
    /// The Checkout Session that saves a payment method, and its setup intent.
    pub session: Option<String>,
    pub setup: Option<String>,
    pub method: Option<Method>,
    pub liability: Option<Liability>,
    pub returned: Option<Returned>,
    /// The money it names, for a payment that was captured or cancelled. None if it names none, or for a
    /// session that expired.
    pub money: Option<Money>,
    pub charge: Option<String>,
    pub refund: Option<Refund>,
    pub dispute: Option<Dispute>,
    pub suspicion: Option<Suspicion>,
}

/// `reportedMoney`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Money {
    /// In minor units. None if it is no amount of money.
    pub cents: Option<i64>,
    pub is_usd: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Refund {
    /// The refund it was made for, which Stripe keeps in its metadata.
    pub id: Option<String>,
    pub orders: Vec<String>,
    /// Whether there are more orders than Stripe could keep.
    pub is_truncated: bool,
    pub amount: Option<f64>,
    /// All that was refunded of its charge, with this.
    pub total: Option<f64>,
    pub is_usd: bool,
    /// The transaction that gave a failed refund's money back.
    pub given_back: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Dispute {
    pub amount: Option<f64>,
    pub is_usd: bool,
    /// `created`, `updated`, `won` or `lost`.
    pub lifecycle: &'static str,
    pub status: Option<String>,
    pub reason: Option<String>,
    pub fee: Option<i64>,
    /// Whether money was withdrawn for it. None when Stripe does not say.
    pub withdrew: Option<bool>,
    /// Until when evidence counts, as Stripe says it.
    pub due_by: Value,
}

/// A fraud warning or a review.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Suspicion {
    /// The kind of fraud, or why there is a review.
    pub reason: Option<String>,
    pub outcome: Option<String>,
    /// Whether the charge is in dispute. None if nobody was asked.
    pub is_disputed: Option<bool>,
}

fn kind(reference: &str) -> Kind {
    if reference.starts_with("cs_") {
        Kind::Session
    } else {
        Kind::Intent
    }
}

/// `value?.trim()`, which is there also when it is blank.
fn trimmed<'a>(of: &'a Value, field: &str) -> Result<Option<&'a str>, Error> {
    match &of[field] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(trim(text))),
        _ => Err(Error::Unreadable),
    }
}

fn payment_id(object: &Value) -> Result<Option<String>, Error> {
    Ok(text(&object["metadata"], "payment_id")?.map(str::to_owned))
}

/// `minorUnitsToMoney`, still in minor units.
fn amount(of: &Value) -> Option<f64> {
    of.as_f64().filter(|amount| *amount > 0.0)
}

fn is_usd(object: &Value) -> Result<bool, Error> {
    match &object["currency"] {
        Value::Null => Ok(false),
        Value::String(currency) => Ok(currency.to_lowercase() == "usd"),
        _ => Err(Error::Unreadable),
    }
}

/// What a report says of the money in `field`. None if it names no number there.
fn money(object: &Value, field: &str) -> Result<Option<Money>, Error> {
    if !object[field].is_number() {
        return Ok(None);
    }
    Ok(Some(Money {
        cents: amount(&object[field]).map(|cents| cents.round() as i64),
        is_usd: is_usd(object)?,
    }))
}

/// `closedCode`: `^[a-z][a-z0-9_]{0,127}$`
fn is_code(text: &str) -> bool {
    let letter = |byte: u8| byte.is_ascii_lowercase();
    text.len() <= 128
        && text.bytes().next().is_some_and(letter)
        && text
            .bytes()
            .all(|byte| letter(byte) || byte.is_ascii_digit() || byte == b'_')
}

/// `closedReference` of a balance transaction.
fn transaction(of: &Value) -> Option<String> {
    let id = if of.is_object() { &of["id"] } else { of }.as_str()?;
    let name = id.strip_prefix("txn_")?;
    let is_plain =
        (1..=128).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric());
    is_plain.then(|| id.to_owned())
}

/// `disputeLifecycleState`
fn lifecycle(told: &str, status: Option<&str>) -> &'static str {
    match status.map(str::to_lowercase).as_deref() {
        Some("won" | "warning_closed") => "won",
        Some("lost") => "lost",
        _ if told == "charge.dispute.closed" => "lost",
        _ if told == "charge.dispute.created" => "created",
        _ => "updated",
    }
}

/// What the dispute cost by its transactions, if each of them says so in whole cents.
fn fee(transactions: &Value) -> Result<Option<i64>, Error> {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    let Some(transactions) = transactions.as_array() else {
        return Ok(None);
    };
    let mut sum = 0i64;
    for transaction in transactions {
        if transaction.is_null() {
            return Err(Error::Unreadable);
        }
        let fee = transaction["fee"].as_f64();
        let fee = fee.filter(|fee| fee.fract() == 0.0 && fee.abs() <= SAFE);
        let Some(fee) = fee.filter(|_| transaction["currency"] == "usd") else {
            return Ok(None);
        };
        sum = sum.checked_add(fee as i64).ok_or(Error::Unreadable)?;
    }
    // A sum below zero is no amount of money (`centsToMoneyAmount`).
    (sum >= 0).then_some(Some(sum)).ok_or(Error::Unreadable)
}

/// Whether one of the dispute's transactions moved money, or does not say that it moved none.
fn withdrew(transactions: &Value) -> Option<bool> {
    let mut all = transactions.as_array()?.iter();
    Some(all.any(|of| of["amount"].as_f64() != Some(0.0)))
}

/// What an event tells before Stripe is asked for the rest. None for what nobody takes in. An error
/// is an event that has something else where a text belongs.
pub fn read(event: &Value) -> Result<Option<Event>, Error> {
    let object = &event["data"]["object"];
    let is_nothing = match object {
        Value::Null | Value::Bool(false) => true,
        Value::Number(number) => number.as_f64() == Some(0.0),
        Value::String(text) => text.is_empty(),
        _ => false,
    };
    if is_nothing {
        return Ok(None);
    }
    match event["type"].as_str().unwrap_or_default() {
        "radar.early_fraud_warning.created" => warning(object),
        told @ ("review.opened" | "review.closed") => review(object, told),
        told @ ("shared_payment.granted_token.used"
        | "shared_payment.granted_token.deactivated") => token(object, told, &event["id"]),
        told => of_payment(object, told),
    }
}

fn bare(happened: Happened, reference: &str, status: &str) -> Event {
    Event {
        happened,
        kind: kind(reference),
        reference: reference.to_owned(),
        object: None,
        payment: None,
        status: status.to_owned(),
        failure_code: None,
        failure_message: None,
        consent: None,
        consent_text: None,
        session: None,
        setup: None,
        method: None,
        liability: None,
        returned: None,
        money: None,
        charge: None,
        refund: None,
        dispute: None,
        suspicion: None,
    }
}

fn warning(object: &Value) -> Result<Option<Event>, Error> {
    let (warning, charge) = (text(object, "id")?, reference(object, "charge")?);
    let about = reference(object, "payment_intent")?.or(charge);
    let (Some(warning), Some(about)) = (warning, about) else {
        return Ok(None);
    };
    let payment = payment_id(object)?;
    let status = text(object, "status")?.unwrap_or("early_fraud_warning");
    let reason = text(object, "fraud_type")?.map(str::to_owned);
    let is_moot = object["actionable"] == false;
    Ok(Some(Event {
        object: Some(warning.to_owned()),
        payment,
        failure_code: reason.clone(),
        failure_message: is_moot
            .then(|| "Stripe marked the early fraud warning non-actionable.".to_owned()),
        charge: charge.map(str::to_owned),
        suspicion: Some(Suspicion {
            reason,
            outcome: None,
            is_disputed: None,
        }),
        ..bare(Happened::FraudWarning, about, status)
    }))
}

/// Why something was looked at: `reason ?? outcome?.reason`.
fn reason(object: &Value) -> Result<Option<String>, Error> {
    let reason = match &object["reason"] {
        Value::Null => text(&object["outcome"], "reason")?,
        _ => text(object, "reason")?,
    };
    Ok(reason.map(str::to_owned))
}

fn review(object: &Value, told: &str) -> Result<Option<Event>, Error> {
    let (review, charge) = (text(object, "id")?, reference(object, "charge")?);
    let about = reference(object, "payment_intent")?.or(charge);
    let (Some(review), Some(about)) = (review, about) else {
        return Ok(None);
    };
    let outcome = match text(object, "closed_reason")? {
        None => text(&object["outcome"], "type")?,
        closed => closed,
    };
    let status = text(object, "status")?;
    let outcome = outcome.or(status);
    let payment = payment_id(object)?;
    let reason = reason(object)?;
    let happened = match told {
        "review.opened" => Happened::ReviewOpened,
        _ => Happened::ReviewClosed,
    };
    Ok(Some(Event {
        object: Some(review.to_owned()),
        payment,
        failure_code: reason.clone(),
        charge: charge.map(str::to_owned),
        suspicion: Some(Suspicion {
            reason,
            outcome: outcome.map(str::to_owned),
            is_disputed: None,
        }),
        ..bare(happened, about, status.unwrap_or(told))
    }))
}

fn token(object: &Value, told: &str, id: &Value) -> Result<Option<Event>, Error> {
    let token = text(object, "id")?;
    let about = reference(object, "payment_intent")?.or(token);
    let about = about.or(id.as_str()).unwrap_or_default();
    let happened = match told {
        "shared_payment.granted_token.used" => Happened::TokenUsed,
        _ => Happened::TokenDeactivated,
    };
    Ok(Some(Event {
        object: token.map(str::to_owned),
        payment: payment_id(object)?,
        kind: Kind::Intent,
        ..bare(happened, about, text(object, "status")?.unwrap_or(told))
    }))
}

fn of_payment(object: &Value, told: &str) -> Result<Option<Event>, Error> {
    use Happened::{
        Authorized, Cancelled, Captured, Disputed, Failed, MethodDetached, MethodNotSaved,
        MethodSaved, Refunded,
    };
    let Some(id) = text(object, "id")? else {
        return Ok(None);
    };
    let status = match trimmed(object, "payment_status")? {
        None => trimmed(object, "status")?,
        paid => paid,
    };
    let status = status.unwrap_or(told);
    let paid = text(object, "payment_status")?.map(str::to_lowercase);
    let error = &object["last_payment_error"];
    let (code, message) = (text(error, "code")?, text(error, "message")?);
    let (code, message) = (code.map(str::to_owned), message.map(str::to_owned));
    let payment = payment_id(object)?;
    let own = |name| Ok::<_, Error>(text(&object["metadata"], name)?.map(str::to_owned));
    let (consent, consent_text) = (
        own("saved_payment_consent_id")?,
        own("saved_payment_consent_text")?,
    );
    let plain = |happened, reference: &str| Event {
        payment: payment.clone(),
        ..bare(happened, reference, status)
    };
    let failed = |event: Event| Event {
        failure_code: code.clone(),
        failure_message: message.clone(),
        ..event
    };
    let captured = || {
        Ok::<_, Error>(Event {
            money: money(object, "amount_total")?,
            consent: consent.clone(),
            consent_text: consent_text.clone(),
            ..plain(Captured, id)
        })
    };
    let is_setup = object["mode"] == "setup";
    // A Checkout Session names the setup intent it made, and a setup intent is one.
    let of_session = |happened| {
        Ok::<_, Error>(Event {
            kind: Kind::Session,
            session: Some(id.to_owned()),
            setup: text(object, "setup_intent")?.map(str::to_owned),
            ..plain(happened, id)
        })
    };
    let of_setup = |happened| Event {
        kind: Kind::Intent,
        setup: Some(id.to_owned()),
        ..plain(happened, id)
    };
    Ok(Some(match told {
        "checkout.session.completed" | "checkout.session.async_payment_succeeded" if is_setup => {
            of_session(MethodSaved)?
        }
        "checkout.session.completed" if paid.as_deref() != Some("paid") => plain(Authorized, id),
        "checkout.session.completed" | "checkout.session.async_payment_succeeded" => captured()?,
        "checkout.session.async_payment_failed" if is_setup => failed(of_session(MethodNotSaved)?),
        "checkout.session.expired" if is_setup => Event {
            // Its payment status is always the same, which would hide that it expired.
            status: text(object, "status")?.unwrap_or("expired").to_owned(),
            failure_message: Some("Payment method setup expired before confirmation.".to_owned()),
            ..of_session(MethodNotSaved)?
        },
        "checkout.session.expired" => Event {
            failure_message: Some("Payment session expired before confirmation.".to_owned()),
            ..plain(Cancelled, id)
        },
        "payment_intent.processing" | "payment_intent.amount_capturable_updated" => {
            plain(Authorized, id)
        }
        "payment_intent.succeeded" => Event {
            money: money(object, "amount_received")?,
            consent_text: consent_text.clone().filter(|_| consent.is_some()),
            consent: consent.clone(),
            ..plain(Captured, id)
        },
        "payment_intent.canceled" => Event {
            kind: Kind::Intent,
            money: money(object, "amount")?,
            failure_message: Some("Payment intent was canceled by Stripe.".to_owned()),
            ..plain(Cancelled, id)
        },
        "payment_intent.payment_failed" | "checkout.session.async_payment_failed" => {
            failed(plain(Failed, id))
        }
        "setup_intent.succeeded" => of_setup(MethodSaved),
        "setup_intent.setup_failed" => failed(of_setup(MethodNotSaved)),
        "payment_method.detached" => Event {
            kind: Kind::Intent,
            payment: None,
            method: Some(methods::read(object)?),
            ..plain(MethodDetached, id)
        },
        "refund.created" | "refund.failed" | "refund.updated" => Event {
            object: Some(id.to_owned()),
            failure_code: refused(object, status),
            refund: Some(refund(object)?),
            ..plain(Refunded, charged(object, id)?)
        },
        "charge.dispute.created" | "charge.dispute.updated" | "charge.dispute.closed" => {
            let standing = text(object, "status")?;
            Event {
                object: Some(id.to_owned()),
                failure_code: Some(told.to_owned()),
                failure_message: standing.map(str::to_owned),
                charge: reference(object, "charge")?.map(str::to_owned),
                dispute: Some(Dispute {
                    amount: amount(&object["amount"]),
                    is_usd: is_usd(object)?,
                    lifecycle: lifecycle(told, standing),
                    status: standing.map(str::to_owned),
                    reason: reason(object)?,
                    fee: fee(&object["balance_transactions"])?,
                    withdrew: withdrew(&object["balance_transactions"]),
                    due_by: object["evidence_details"]["due_by"].clone(),
                }),
                ..plain(Disputed, charged(object, id)?)
            }
        }
        _ => return Ok(None),
    }))
}

/// What a refund or a dispute is of.
fn charged<'a>(object: &'a Value, id: &'a str) -> Result<&'a str, Error> {
    Ok(match reference(object, "payment_intent")? {
        None => reference(object, "charge")?.unwrap_or(id),
        Some(intent) => intent,
    })
}

/// `refundFailureReason`: Stripe's code for why it did not make a refund.
fn refused(object: &Value, status: &str) -> Option<String> {
    let has_ended = matches!(status, "failed" | "canceled" | "cancelled");
    let reason = object["failure_reason"].as_str().filter(|_| has_ended);
    reason.filter(|code| is_code(code)).map(str::to_owned)
}

fn refund(object: &Value) -> Result<Refund, Error> {
    let metadata = &object["metadata"];
    let orders = text(metadata, "order_ids")?.unwrap_or_default().split(',');
    let orders = orders.map(trim).filter(|order| !order.is_empty());
    Ok(Refund {
        id: text(metadata, "refund_id")?.map(str::to_owned),
        orders: orders.map(str::to_owned).collect(),
        is_truncated: metadata["order_ids_truncated"] == "true",
        amount: amount(&object["amount"]),
        total: amount(&object["amount_refunded"]),
        is_usd: is_usd(object)?,
        given_back: transaction(&object["failure_balance_transaction"]),
    })
}

/// What Stripe tells of a dispute.
const OF_DISPUTES: [&str; 3] = [
    "charge.dispute.created",
    "charge.dispute.updated",
    "charge.dispute.closed",
];
const DISPUTE_PAGES: usize = 5;
/// Each report has the whole dispute in it, with the evidence that was sent.
pub(crate) const LARGEST_DISPUTE_PAGE: usize = 16 << 20;

impl Stripe {
    /// The reports Stripe made of disputes of every payment from one second until another, both included, whether
    /// or not they were delivered (`listDisputeReports`). The newest is first, and only if the second is true
    /// are they all here: the oldest are missing otherwise.
    pub async fn dispute_reports(
        &self,
        from: i64,
        until: i64,
    ) -> Result<(Vec<Value>, bool), Error> {
        let (from, until) = (from.to_string(), until.to_string());
        let mut reports: Vec<Value> = Vec::new();
        for _ in 0..DISPUTE_PAGES {
            let mut query = vec![
                ("limit", "100"),
                ("created[gte]", &*from),
                ("created[lte]", &*until),
            ];
            query.extend(OF_DISPUTES.map(|told| ("types[]", told)));
            let last = match reports.last() {
                Some(last) => Some(text(last, "id")?.ok_or(Error::Unreadable)?),
                None => None,
            };
            query.extend(last.map(|last| ("starting_after", last)));
            let reply = self.ask(self.reading(&["events"], &query)?).await?;
            if !reply.status().is_success() {
                return Err(Error::Refused(reply.status().as_u16()));
            }
            let mut page = read_within(LARGEST_DISPUTE_PAGE, reply).await?;
            let (Some(is_more), Value::Array(told)) =
                (page["has_more"].as_bool(), take(&mut page, "data"))
            else {
                return Err(Error::Unreadable);
            };
            // More of nothing has no end.
            if is_more && told.is_empty() {
                return Err(Error::Unreadable);
            }
            reports.extend(told);
            if !is_more {
                return Ok((reports, true));
            }
        }
        Ok((reports, false))
    }

    /// The event `read` made of `raw`, with what Stripe has to be asked for.
    pub async fn completed(&self, event: Event, raw: &Value) -> Result<Event, Error> {
        let object = &raw["data"]["object"];
        let own = |prefix: &str| {
            let is_one = event.reference.starts_with(prefix);
            is_one.then(|| event.reference.clone())
        };
        match event.happened {
            Happened::FraudWarning | Happened::ReviewOpened | Happened::ReviewClosed => {
                let Some(charge) = event.charge.clone().or_else(|| own("ch_")) else {
                    return Ok(event);
                };
                let known = self.charge(&charge).await?;
                let mut event = placed(event, &known)?;
                event.charge = Some(charge);
                if let Some(suspicion) = &mut event.suspicion {
                    suspicion.is_disputed = Some(known["disputed"] == true);
                }
                Ok(event)
            }
            Happened::MethodSaved => {
                let method = match &event.setup {
                    Some(setup) => self.method_of_setup(setup).await?,
                    None => None,
                };
                Ok(Event { method, ..event })
            }
            Happened::Captured => {
                let intent = reference(object, "payment_intent")?.map(str::to_owned);
                let intent = intent.or_else(|| own("pi_"));
                let charge = match reference(object, "latest_charge")? {
                    None => reference(object, "charge")?,
                    latest => latest,
                };
                let (liability, returned) = match charge {
                    Some(charge) => {
                        let charge = self.charge(charge).await?;
                        let asked = three_d_secure(&object["metadata"])?;
                        (liability(&charge, asked)?, returned(&charge))
                    }
                    None => (liability(object, None)?, None),
                };
                let method = match intent.filter(|_| event.consent.is_some()) {
                    Some(intent) => self.method_of_intent(&intent).await?,
                    None => None,
                };
                Ok(Event {
                    liability,
                    returned,
                    method,
                    ..event
                })
            }
            Happened::Failed => {
                let liability = unproven(object)?;
                if liability.is_some() {
                    return Ok(Event { liability, ..event });
                }
                let intent = match &object["payment_intent"] {
                    Value::String(_) => text(object, "payment_intent")?.map(str::to_owned),
                    _ => own("pi_"),
                };
                let method = match intent {
                    Some(intent) => self.method_of_intent(&intent).await?,
                    None => None,
                };
                Ok(Event { method, ..event })
            }
            Happened::Refunded => {
                let of_charge = own("ch_");
                let charge = reference(object, "charge")?.map(str::to_owned);
                let total = event.refund.as_ref().and_then(|refund| refund.total);
                let is_asked = total.is_none() || of_charge.is_some();
                let Some(charge) = charge.or(of_charge).filter(|_| is_asked) else {
                    return Ok(event);
                };
                let known = self.charge(&charge).await?;
                let mut event = placed(event, &known)?;
                if let Some(refund) = &mut event.refund {
                    refund.total = total.or_else(|| amount(&known["amount_refunded"]));
                }
                Ok(event)
            }
            Happened::Disputed if event.payment.is_none() => match own("ch_") {
                Some(charge) => {
                    let known = self.charge(&charge).await?;
                    placed(event, &known)
                }
                None => Ok(event),
            },
            _ => Ok(event),
        }
    }

    async fn charge(&self, reference: &str) -> Result<Value, Error> {
        let charge = self.read(&["charges", reference]).await?;
        charge
            .is_object()
            .then_some(charge)
            .ok_or(Error::Unreadable)
    }
}

/// An event of a charge, by the payment intent of that charge.
fn placed(event: Event, charge: &Value) -> Result<Event, Error> {
    let intent = reference(charge, "payment_intent")?;
    let payment = match event.payment {
        None => payment_id(charge)?,
        payment => payment,
    };
    Ok(Event {
        kind: if intent.is_some() {
            Kind::Intent
        } else {
            event.kind
        },
        reference: intent.map_or(event.reference, str::to_owned),
        payment,
        ..event
    })
}

/// `liabilityShiftOutcomeFromFailure`: a payment whose buyer could not prove who they are.
fn unproven(object: &Value) -> Result<Option<Liability>, Error> {
    let requested = three_d_secure(&object["metadata"])?;
    let code = text(&object["last_payment_error"], "code")?;
    let is_unproven = code.is_some_and(|code| code.contains("authentication"));
    if requested.is_none() || !is_unproven {
        return Ok(None);
    }
    Ok(Some(Liability {
        requested,
        status: "authentication-failed",
        result: Some("failed".to_owned()),
        risk: text(&object["outcome"], "risk_level")?.map(str::to_owned),
    }))
}
