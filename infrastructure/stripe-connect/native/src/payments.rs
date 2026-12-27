//! What `createStripePaymentProcessorGateway` asks Stripe about a payment, and how it has
//! Stripe end one. Nothing is asked twice: what came of a request whose answer did not come
//! is the caller's to look up.
use super::{Error, Stripe};
use reqwest::{RequestBuilder, Url, header::CONTENT_TYPE};
use serde_json::Value;

/// How a payment stands (`ProcessorPaymentReconciliationResult`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payment {
    pub kind: Kind,
    pub reference: String,
    pub outcome: Outcome,
    /// Stripe's own word for it.
    pub status: String,
    /// The payment it was created for, which Stripe keeps in its metadata.
    pub payment_id: Option<String>,
    /// What it is to collect or, once captured, collected, in minor units.
    pub amount: Option<i64>,
    pub currency: Option<String>,
    /// Why its last attempt failed.
    pub failure_code: Option<String>,
    pub failure_message: Option<String>,
    /// Asked for by `standing` and `standing_for` only, as is the next.
    pub liability: Option<Liability>,
    /// What of the money it collected is no longer there.
    pub returned: Option<Returned>,
}

/// How much of a payment was refunded or is disputed (`ProcessorReturnedMoney`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Returned {
    Some,
    All,
}

/// Whether a payment can still be completed (`closePayment`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Closure {
    /// Neither its buyer nor Stripe can go on with it, and nothing was collected.
    pub closed: bool,
    pub payment: Payment,
    /// Whether `close` would end it.
    pub closable: bool,
}

/// What a payment is at Stripe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Intent,
    /// A Checkout Session, which makes a payment intent once its buyer pays.
    Session,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Intent => "payment-intent",
            Self::Session => "checkout-session",
        }
    }
}

/// Who bears a dispute of a payment, by its 3-D Secure check
/// (`ProcessorLiabilityShiftOutcome`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Liability {
    /// `any` or `automatic`.
    pub requested: Option<&'static str>,
    pub status: &'static str,
    /// The check's own result.
    pub result: Option<String>,
    pub risk: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Authorized,
    Captured,
    Failed,
    Cancelled,
    Pending,
    Unknown,
}

impl Stripe {
    /// How the payment intent or Checkout Session `reference` stands and who bears a
    /// dispute of it (`retrievePaymentResult`). None if Stripe answered with another, or,
    /// for a session, with something that is none.
    pub async fn standing(&self, reference: &str) -> Result<Option<Payment>, Error> {
        let Some(both) = self.both(reference).await? else {
            return Ok(None);
        };
        let standing = both.payment()?;
        match &both.intent {
            Some(intent) => self.borne(standing, intent).await,
            None => Ok(standing),
        }
    }

    /// Whether the payment intent or Checkout Session `reference` can still be completed.
    /// None as for `standing`, and it does not say who bears a dispute of it or what was
    /// returned.
    pub async fn closure(&self, reference: &str) -> Result<Option<Closure>, Error> {
        let Some(both) = self.both(reference).await? else {
            return Ok(None);
        };
        let payment = both.payment()?;
        Ok(payment
            .filter(|payment| payment.reference == reference)
            .map(|payment| both.closure(payment)))
    }

    /// Ends the payment that `closure` says can be: Stripe expires a session and cancels a
    /// payment intent. Whether it did is `closure`'s to say once more, whatever came of
    /// this. It carries no key, as the incumbent sends it.
    pub async fn close(&self, closure: &Closure) -> Result<(), Error> {
        let reference = closure.payment.reference.as_str();
        let session = ["checkout", "sessions", reference, "expire"];
        let intent = ["payment_intents", reference, "cancel"];
        let path = match closure.payment.kind {
            _ if !closure.closable => return Err(Error::Unreadable),
            Kind::Session => &session[..],
            Kind::Intent => &intent[..],
        };
        self.send(self.writing(path)?).await.map(drop)
    }

    /// Cancels the payment intent `reference` and says how it stands then
    /// (`cancelPayment`). It carries no key, as the incumbent sends it: Stripe refuses to
    /// cancel what it has cancelled or collected.
    pub async fn cancel(&self, reference: &str) -> Result<Payment, Error> {
        if !reference.starts_with("pi_") {
            return Err(Error::Unreadable);
        }
        let path = ["payment_intents", reference, "cancel"];
        payment(&self.send(self.writing(&path)?).await?)?.ok_or(Error::Unreadable)
    }

    /// `standing` of the payment intent created for `payment_id`, if Stripe's search finds
    /// one (`retrievePaymentResultByPaymentId`). The search can be a minute behind, so
    /// finding none does not mean that none was made. Only an empty list says it found none.
    pub async fn standing_for(&self, payment_id: &str) -> Result<Option<Payment>, Error> {
        let literal = payment_id.replace('\\', r"\\").replace('\'', r"\'");
        let query = format!("metadata['payment_id']:'{literal}'");
        let query = [("query", query.as_str()), ("limit", "1")];
        let request = self.reading(&["payment_intents", "search"], &query)?;
        let found = self.send(request).await?;
        let Some(intent) = found["data"].as_array().ok_or(Error::Unreadable)?.first() else {
            return Ok(None);
        };
        let standing = payment(intent)?.ok_or(Error::Unreadable)?;
        self.borne(Some(standing), intent).await
    }

    /// The payment intent `reference`, or the session of that name with its payment intent.
    /// None if Stripe answered with another session or with none.
    async fn both(&self, reference: &str) -> Result<Option<Both>, Error> {
        let read = async |intent: &str| self.read(&["payment_intents", intent]).await;
        if !reference.starts_with("cs_") {
            return Ok(Some(Both {
                session: None,
                intent: Some(read(reference).await?),
            }));
        }
        let session = match self.read(&["checkout", "sessions", reference]).await {
            Err(Error::Unreadable) => return Ok(None),
            session => session?,
        };
        if session_reference(&session) != Some(reference) {
            return Ok(None);
        }
        let intent = match intent_in(&session)? {
            Some(intent) => Some(read(intent).await?),
            None => None,
        };
        Ok(Some(Both {
            session: Some(session),
            intent,
        }))
    }

    /// `standing` with who bears a dispute of it and what was returned, by the payment
    /// intent's last charge (`retrieveChargeFactsForIntent`).
    async fn borne(
        &self,
        standing: Option<Payment>,
        intent: &Value,
    ) -> Result<Option<Payment>, Error> {
        let Some(standing) = standing else {
            return Ok(None);
        };
        let asked = three_d_secure(&intent["metadata"])?;
        let read;
        let charge = match &intent["latest_charge"] {
            Value::Null => return Ok(Some(standing)),
            Value::String(charge) if charge.trim().is_empty() => return Ok(Some(standing)),
            Value::String(charge) => {
                read = self.read(&["charges", charge.trim()]).await?;
                &read
            }
            charge if text(charge, "id")?.is_none() => return Ok(Some(standing)),
            charge => charge,
        };
        Ok(Some(Payment {
            liability: liability(charge, asked)?,
            returned: returned(charge),
            ..standing
        }))
    }

    async fn read(&self, path: &[&str]) -> Result<Value, Error> {
        self.send(self.reading(path, &[])?).await
    }

    pub(crate) fn reading(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
    ) -> Result<RequestBuilder, Error> {
        let mut url = self.at(path)?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        Ok(self.client.get(url).header(CONTENT_TYPE, FORM))
    }

    pub(crate) fn writing(&self, path: &[&str]) -> Result<RequestBuilder, Error> {
        Ok(self.client.post(self.at(path)?).header(CONTENT_TYPE, FORM))
    }

    /// The address of a path under `/v1`, whose every part is one segment.
    fn at(&self, path: &[&str]) -> Result<Url, Error> {
        if path.iter().any(|part| matches!(*part, "" | "." | "..")) {
            return Err(Error::Unreadable);
        }
        let mut url = self.base.clone();
        url.path_segments_mut()
            .map_err(|()| Error::Unreadable)?
            .pop_if_empty()
            .push("v1")
            .extend(path);
        Ok(url)
    }
}

const FORM: &str = "application/x-www-form-urlencoded";

/// What Stripe keeps for one payment: its payment intent, its Checkout Session or both.
struct Both {
    session: Option<Value>,
    intent: Option<Value>,
}

impl Both {
    fn payment(&self) -> Result<Option<Payment>, Error> {
        match (&self.session, &self.intent) {
            (Some(session), intent) => checkout(session, intent.as_ref()),
            (None, Some(intent)) => payment(intent),
            (None, None) => Ok(None),
        }
    }

    fn closure(&self, payment: Payment) -> Closure {
        fn status(of: &Option<Value>) -> Option<&str> {
            of.as_ref()?["status"].as_str()
        }
        let (session, intent) = (status(&self.session), status(&self.intent));
        let waits = matches!(
            intent,
            Some("requires_payment_method" | "requires_confirmation" | "requires_action")
        );
        let over = match session {
            _ if intent == Some("canceled") => true,
            Some("expired") => self.intent.is_none() || waits,
            // Its buyer cannot give a completed session another payment method.
            Some("complete") => intent == Some("requires_payment_method"),
            _ => false,
        };
        let closed = over && payment.outcome != Outcome::Captured;
        let outcome = match payment.outcome {
            Outcome::Failed => Outcome::Failed,
            _ if closed => Outcome::Cancelled,
            outcome => outcome,
        };
        Closure {
            closed,
            // What the intent of a completed session comes to is only Stripe's.
            closable: match payment.kind {
                Kind::Session => session == Some("open"),
                Kind::Intent => waits,
            },
            payment: Payment { outcome, ..payment },
        }
    }
}

/// `mapPaymentIntentReconciliationResult`. None for anything but a payment intent.
pub(crate) fn payment(intent: &Value) -> Result<Option<Payment>, Error> {
    if !intent.is_object() {
        return Err(Error::Unreadable);
    }
    let reference = text(intent, "id")?.filter(|id| id.starts_with("pi_"));
    let kind = text(intent, "object")?.unwrap_or("payment_intent");
    let (Some(reference), "payment_intent") = (reference, kind) else {
        return Ok(None);
    };
    let error = &intent["last_payment_error"];
    let status = text(intent, "status")?;
    let outcome = match status {
        Some("succeeded") => Outcome::Captured,
        Some("requires_capture") => Outcome::Authorized,
        Some("canceled") => Outcome::Cancelled,
        Some("requires_payment_method") if !error.is_null() => Outcome::Failed,
        Some(
            "processing" | "requires_action" | "requires_confirmation" | "requires_payment_method",
        ) => Outcome::Pending,
        _ => Outcome::Unknown,
    };
    let amount = match outcome {
        Outcome::Captured => "amount_received",
        _ => "amount",
    };
    Ok(Some(Payment {
        kind: Kind::Intent,
        reference: reference.to_owned(),
        outcome,
        status: status.unwrap_or("unknown").to_owned(),
        payment_id: text(&intent["metadata"], "payment_id")?.map(str::to_owned),
        amount: intent[amount].as_i64(),
        currency: text(intent, "currency")?.map(str::to_ascii_lowercase),
        failure_code: text(error, "code")?.map(str::to_owned),
        failure_message: text(error, "message")?.map(str::to_owned),
        liability: None,
        returned: None,
    }))
}

/// `mapCheckoutSessionReconciliationResult`, with the session's payment intent if it was
/// asked for. None for anything but a Checkout Session.
fn checkout(session: &Value, intent: Option<&Value>) -> Result<Option<Payment>, Error> {
    let Some(reference) = session_reference(session) else {
        return Ok(None);
    };
    let intent = intent.map_or(Ok(None), payment)?;
    let within = intent.as_ref().map(|intent| intent.outcome);
    let state = text(session, "status")?;
    let paid = text(session, "payment_status")?;
    let outcome = match (state, within) {
        _ if paid == Some("paid") => Outcome::Captured,
        (_, Some(Outcome::Captured)) => Outcome::Captured,
        (Some("expired"), _) => Outcome::Cancelled,
        (_, Some(Outcome::Failed)) => Outcome::Failed,
        (Some("complete"), _) => Outcome::Authorized,
        (Some("open"), _) => Outcome::Pending,
        (_, within) => within.unwrap_or(Outcome::Unknown),
    };
    let (amount, currency) = match &intent {
        Some(intent) if intent.outcome == Outcome::Captured => {
            (intent.amount, intent.currency.clone())
        }
        _ => (
            session["amount_total"].as_i64(),
            text(session, "currency")?.map(str::to_ascii_lowercase),
        ),
    };
    let own = text(&session["metadata"], "payment_id")?.map(str::to_owned);
    let status = paid.or(state).map(str::to_owned);
    let known = intent.as_ref();
    Ok(Some(Payment {
        kind: Kind::Session,
        reference: reference.to_owned(),
        outcome,
        status: status
            .or_else(|| known.map(|intent| intent.status.clone()))
            .unwrap_or_else(|| "unknown".to_owned()),
        payment_id: own.or_else(|| known.and_then(|intent| intent.payment_id.clone())),
        amount,
        currency,
        failure_code: known.and_then(|intent| intent.failure_code.clone()),
        failure_message: known.and_then(|intent| intent.failure_message.clone()),
        liability: None,
        returned: None,
    }))
}

/// `checkoutSessionReference`: `^cs_[A-Za-z0-9_]+$`.
fn session_reference(session: &Value) -> Option<&str> {
    let of_letters =
        |id: &str| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    let own = session["object"] == "checkout.session";
    let id = session["id"].as_str().filter(|_| own);
    id.filter(|id| id.strip_prefix("cs_").is_some_and(of_letters))
}

/// `paymentIntentReferenceFromSession`.
fn intent_in(session: &Value) -> Result<Option<&str>, Error> {
    match &session["payment_intent"] {
        intent @ Value::Object(_) => text(intent, "id"),
        _ => text(session, "payment_intent"),
    }
}

/// `threeDSecureRequestedFromMetadata`.
fn three_d_secure(metadata: &Value) -> Result<Option<&'static str>, Error> {
    Ok(match text(metadata, "three_d_secure_requested")? {
        Some("any") => Some("any"),
        Some("automatic") => Some("automatic"),
        _ => None,
    })
}

/// `liabilityShiftOutcomeFromCharge`. `asked` is what the payment asked of 3-D Secure.
fn liability(charge: &Value, asked: Option<&'static str>) -> Result<Option<Liability>, Error> {
    if !charge.is_object() {
        return Err(Error::Unreadable);
    }
    let checked = &charge["payment_method_details"]["card"]["three_d_secure"];
    let result = text(checked, "result")?;
    let requested = three_d_secure(&charge["metadata"])?.or(asked);
    if requested.is_none() && result.is_none() {
        return Ok(None);
    }
    let status = match result {
        Some("authenticated") => "shifted",
        Some("attempt_acknowledged") => "attempted",
        Some("failed") => "authentication-failed",
        Some("not_supported" | "processing_error" | "data_share_only") => "not-shifted",
        _ if requested == Some("any") => "requested",
        _ => "unknown",
    };
    Ok(Some(Liability {
        requested,
        status,
        result: result.map(str::to_owned),
        risk: text(&charge["outcome"], "risk_level")?.map(str::to_owned),
    }))
}

/// `returnedMoneyFromCharge`.
fn returned(charge: &Value) -> Option<Returned> {
    if charge["disputed"] == true {
        Some(Returned::Some)
    } else if charge["refunded"] == true {
        Some(Returned::All)
    } else {
        let part = charge["amount_refunded"].as_i64().is_some_and(|of| of != 0);
        part.then_some(Returned::Some)
    }
}

/// `normalizeOptionalText`: a field's text without the space around it. None when it is
/// absent, null or blank.
pub(crate) fn text<'a>(of: &'a Value, field: &str) -> Result<Option<&'a str>, Error> {
    match &of[field] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.trim()).filter(|text| !text.is_empty())),
        _ => Err(Error::Unreadable),
    }
}
