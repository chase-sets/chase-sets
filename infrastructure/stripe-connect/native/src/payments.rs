//! What `createStripePaymentProcessorGateway` asks Stripe about a payment and a saved
//! payment method, and how it has Stripe end one. Nothing is asked twice: what came of a
//! request whose answer did not come is the caller's to look up.
use super::{Error, LIMIT, Stripe, creation::is_intent, refunds::request_id, take, trim, whole};
use reqwest::{
    RequestBuilder, Url,
    header::{CONTENT_LENGTH, CONTENT_TYPE},
};
use serde_json::Value;
use std::{fmt, time::Instant};

/// The most pages of a list that are read.
const PAGES: usize = 10;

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
    /// Where its buyer goes to complete it.
    pub redirect_url: Option<Hidden>,
    pub client_secret: Option<Hidden>,
    /// Whether it is what `create` calls declined.
    pub declined: bool,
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

/// Text that lets whoever holds it go on with a payment. It is never shown.
#[derive(Clone, PartialEq, Eq)]
pub struct Hidden(pub String);

impl fmt::Debug for Hidden {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("(hidden)")
    }
}

/// The small deposits its buyer has to confirm before a bank account pays (`ProcessorBankDepositConfirmation`).
#[derive(Debug, Clone, PartialEq)]
pub struct Deposits {
    /// `amounts` or `descriptor-code`.
    pub kind: &'static str,
    /// When they should be at the bank, in seconds.
    pub arrive: Option<f64>,
    /// Where the buyer confirms them.
    pub url: Hidden,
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

    /// `standing`, with the deposits Stripe waits for its buyer to confirm.
    pub async fn standing_and_deposits(
        &self,
        reference: &str,
    ) -> Result<Option<(Payment, Option<Deposits>)>, Error> {
        let Some(both) = self.both(reference).await? else {
            return Ok(None);
        };
        let Some(standing) = both.payment()? else {
            return Ok(None);
        };
        let Some(intent) = &both.intent else {
            return Ok(Some((standing, None)));
        };
        let deposits = deposits(intent)?;
        let standing = self.borne(Some(standing), intent).await?;
        Ok(standing.map(|standing| (standing, deposits)))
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
        self.send(self.commanding(path)?).await.map(drop)
    }

    /// Cancels the payment intent `reference` and says how it stands then
    /// (`cancelPayment`). It carries no key, as the incumbent sends it: Stripe refuses to
    /// cancel what it has cancelled or collected.
    pub async fn cancel(&self, reference: &str) -> Result<Payment, Error> {
        if !reference.starts_with("pi_") {
            return Err(Error::Unreadable);
        }
        let path = ["payment_intents", reference, "cancel"];
        payment(&self.send(self.commanding(&path)?).await?)?.ok_or(Error::Unreadable)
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

    /// The only Checkout Session created for `payment_id` from one time until another, in
    /// seconds, both included. Unlike a search, a list shows what was just made. Two of them
    /// are an error.
    pub async fn session_for(
        &self,
        payment_id: &str,
        from: i64,
        until: i64,
    ) -> Result<Option<Payment>, Error> {
        let (from, until) = (from.to_string(), until.to_string());
        let query = [("created[gte]", &*from), ("created[lte]", &*until)];
        let (sessions, _) = self.list(&["checkout", "sessions"], &query).await?;
        let own = |session: &&Value| {
            session["client_reference_id"] == payment_id
                || session["metadata"]["payment_id"] == payment_id
        };
        let mut own = sessions.iter().filter(own);
        match (own.next(), own.next()) {
            (None, _) => Ok(None),
            (Some(session), None) => checkout(session, None)?.map(Some).ok_or(Error::Unreadable),
            _ => Err(Error::Unreadable),
        }
    }

    /// The payment intent of the Checkout Session `reference`, once it has one.
    pub async fn intent_of(&self, reference: &str) -> Result<Option<String>, Error> {
        let session = self.read(&["checkout", "sessions", reference]).await?;
        if session_reference(&session) != Some(reference) {
            return Err(Error::Unreadable);
        }
        Ok(intent_in(&session)?.map(str::to_owned))
    }

    /// Whether the payment method `reference` still belongs to a customer
    /// (`retrieveSavedPaymentMethod`).
    pub async fn attached(&self, reference: &str) -> Result<bool, Error> {
        attached(&self.read(&["payment_methods", reference]).await?)
    }

    /// Takes the payment method `reference` from its customer
    /// (`detachSavedPaymentMethod`). Whether it still belongs to one. Its owner's own removal has no key: it is
    /// never sent again.
    pub async fn detach(
        &self,
        reference: &str,
        idempotency_key: Option<&str>,
    ) -> Result<bool, Error> {
        let mut detach = self.commanding(&["payment_methods", reference, "detach"])?;
        if let Some(key) = idempotency_key {
            detach = detach.header("Idempotency-Key", key);
        }
        attached(&self.send(detach).await?)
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

    pub(crate) async fn read(&self, path: &[&str]) -> Result<Value, Error> {
        self.send(self.reading(path, &[])?).await
    }

    /// All that a list has, and Stripe's id of the request for its last page. An error if it
    /// cannot be read to its end.
    pub(crate) async fn list(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
    ) -> Result<(Vec<Value>, Option<String>), Error> {
        let started = Instant::now();
        let mut all: Vec<Value> = Vec::new();
        let mut last: Option<String> = None;
        for _ in 0..PAGES {
            if started.elapsed() >= LIMIT {
                return Err(Error::Unreachable);
            }
            let mut query = query.to_vec();
            query.push(("limit", "100"));
            query.extend(last.as_deref().map(|last| ("starting_after", last)));
            let reply = self.ask(self.reading(path, &query)?).await?;
            if !reply.status().is_success() {
                return Err(Error::Refused(reply.status().as_u16()));
            }
            let evidence = request_id(reply.headers());
            let mut page = whole(reply).await?;
            let (Some(more), Value::Array(things)) =
                (page["has_more"].as_bool(), take(&mut page, "data"))
            else {
                return Err(Error::Unreadable);
            };
            all.extend(things);
            if !more {
                return Ok((all, evidence));
            }
            let next = all.last().and_then(|thing| thing["id"].as_str());
            if next.is_none() || next == last.as_deref() {
                return Err(Error::Unreadable);
            }
            last = next.map(str::to_owned);
        }
        Err(Error::Unreadable)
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

    /// A write that says nothing but its path, and says so, as the incumbent's client does.
    fn commanding(&self, path: &[&str]) -> Result<RequestBuilder, Error> {
        Ok(self.writing(path)?.header(CONTENT_LENGTH, 0))
    }

    fn at(&self, path: &[&str]) -> Result<Url, Error> {
        self.address(&[&["v1"], path].concat())
    }

    /// The address of a path whose every part is one segment.
    pub(crate) fn address(&self, path: &[&str]) -> Result<Url, Error> {
        if path.iter().any(|part| matches!(*part, "" | "." | "..")) {
            return Err(Error::Unreadable);
        }
        let mut url = self.base.clone();
        url.path_segments_mut()
            .map_err(|()| Error::Unreadable)?
            .pop_if_empty()
            .extend(path);
        Ok(url)
    }
}

pub(crate) const FORM: &str = "application/x-www-form-urlencoded";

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

/// Whether an address is one a buyer may be sent to.
fn is_secure(url: &&str) -> bool {
    let scheme = url.get(..8);
    scheme.is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
}

/// `bankDepositAction`
fn deposits(intent: &Value) -> Result<Option<Deposits>, Error> {
    let action = &intent["next_action"];
    if intent["status"] != "requires_action" || action["type"] != "verify_with_microdeposits" {
        return Ok(None);
    }
    let told = &action["verify_with_microdeposits"];
    let url = text(told, "hosted_verification_url")?.filter(is_secure);
    let Some(url) = hidden(url) else {
        return Ok(None);
    };
    Ok(Some(Deposits {
        kind: match told["microdeposit_type"].as_str() {
            Some("descriptor_code") => "descriptor-code",
            _ => "amounts",
        },
        arrive: told["arrival_date"].as_f64().filter(|at| *at > 0.0),
        url,
    }))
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
    let next = text(&intent["next_action"]["redirect_to_url"], "url")?.filter(is_secure);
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
        redirect_url: hidden(next),
        client_secret: hidden(text(intent, "client_secret")?),
        declined: outcome == Outcome::Failed
            && error["type"] == "card_error"
            && is_intent(reference),
        liability: None,
        returned: None,
    }))
}

/// `mapCheckoutSessionReconciliationResult`, with the session's payment intent if it was
/// asked for. None for anything but a Checkout Session.
pub(crate) fn checkout(session: &Value, intent: Option<&Value>) -> Result<Option<Payment>, Error> {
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
        redirect_url: hidden(text(session, "url")?),
        client_secret: hidden(text(session, "client_secret")?),
        declined: false,
        liability: None,
        returned: None,
    }))
}

fn hidden(text: Option<&str>) -> Option<Hidden> {
    text.map(|text| Hidden(text.to_owned()))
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
pub(crate) fn three_d_secure(metadata: &Value) -> Result<Option<&'static str>, Error> {
    Ok(match text(metadata, "three_d_secure_requested")? {
        Some("any") => Some("any"),
        Some("automatic") => Some("automatic"),
        _ => None,
    })
}

/// `liabilityShiftOutcomeFromCharge`. `asked` is what the payment asked of 3-D Secure.
pub(crate) fn liability(
    charge: &Value,
    asked: Option<&'static str>,
) -> Result<Option<Liability>, Error> {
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
pub(crate) fn returned(charge: &Value) -> Option<Returned> {
    if charge["disputed"] == true {
        Some(Returned::Some)
    } else if charge["refunded"] == true {
        Some(Returned::All)
    } else {
        let part = charge["amount_refunded"].as_i64().is_some_and(|of| of != 0);
        part.then_some(Returned::Some)
    }
}

/// Whether a payment method belongs to a customer.
pub(crate) fn attached(method: &Value) -> Result<bool, Error> {
    text(method, "id")?.ok_or(Error::Unreadable)?;
    Ok(match &method["customer"] {
        Value::Null => false,
        Value::String(customer) => !customer.is_empty(),
        _ => true,
    })
}

/// `normalizeOptionalText`: a field's text without the space around it. None when it is
/// absent, null or blank.
pub(crate) fn text<'a>(of: &'a Value, field: &str) -> Result<Option<&'a str>, Error> {
    match &of[field] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(trim(text)).filter(|text| !text.is_empty())),
        _ => Err(Error::Unreadable),
    }
}

/// `stripeObjectReference`: the name of another object, which may be there as a whole.
pub(crate) fn reference<'a>(of: &'a Value, field: &str) -> Result<Option<&'a str>, Error> {
    match &of[field] {
        Value::String(_) => text(of, field),
        whole => text(whole, "id"),
    }
}
