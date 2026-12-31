//! The requests of `createStripePaymentProcessorGateway` that create a payment for orders.
//!
//! Two of them may be sent again (`replayablePaymentRequest`): a payment with a saved method,
//! confirmed as it is made, and a Checkout Session. A second one is sent with the key and the
//! body of the first, so Stripe answers it with what came of that one. The other two carry
//! what can be used once, a new card or what an agent was granted, and are sent once.
use super::{
    Error, Fault, LATE, Stripe,
    payments::{FORM, Payment, checkout, payment},
    read,
};
use reqwest::{Url, header::CONTENT_TYPE};
use serde_json::Value;
use std::fmt;

const INTENTS: &str = "/v1/payment_intents";
const SESSIONS: &str = "/v1/checkout/sessions";
/// `DEFAULT_STRIPE_STATEMENT_DESCRIPTOR_SUFFIX`.
const DESCRIPTOR: &str = "CHASESETS";
/// `STRIPE_METADATA_VALUE_MAX_LENGTH`, in UTF-16 units.
const LONGEST: usize = 500;

/// `boundedOrderIdsMetadataValue`: the orders that Stripe can keep, joined by commas, and whether those are all.
pub(crate) fn named(orders: &[&str]) -> (String, bool) {
    let mut value = String::new();
    for (told, order) in orders.iter().enumerate() {
        let next = match told {
            0 => (*order).to_owned(),
            _ => format!("{value},{order}"),
        };
        if next.encode_utf16().count() > LONGEST {
            return (value, false);
        }
        value = next;
    }
    (value, true)
}

/// What a payment is created from (`CreateProcessorPaymentInput`).
#[derive(Debug, Clone, Copy)]
pub struct NewPayment<'a> {
    pub payment_id: &'a str,
    pub buyer_account_id: &'a str,
    pub order_ids: &'a [&'a str],
    /// In minor units.
    pub amount: i64,
    pub currency: &'a str,
    /// `card` or `bank-account`.
    pub method: &'a str,
    pub description: &'a str,
    pub return_url: Option<&'a str>,
    pub customer: Option<&'a str>,
    pub ip_collected: bool,
    pub user_agent_collected: bool,
    /// What is asked of 3-D Secure (`any`, `automatic`) and why.
    pub three_d_secure: Option<(&'a str, &'a [&'a str])>,
    /// What is known of the risk of it, each as the text JavaScript writes for it.
    pub risk: &'a [(&'a str, &'a str)],
    pub saved: Option<Saved<'a>>,
    /// The consent to save the method the buyer pays with, and its words.
    pub consent: Option<(&'a str, &'a str)>,
}

/// A saved payment method.
#[derive(Debug, Clone, Copy)]
pub struct Saved<'a> {
    pub id: &'a str,
    pub reference: Option<&'a str>,
    pub customer: Option<&'a str>,
    pub confirmation: &'a str,
    /// `card` or `bank-account`. None for a payment that was recorded before this was, whose
    /// request names no types.
    pub category: Option<&'a str>,
}

/// A request as it goes to Stripe.
#[derive(Clone, PartialEq, Eq)]
pub struct Request {
    pub endpoint: &'static str,
    pub body: String,
}

impl fmt::Debug for Request {
    /// Without the body, which can hold what pays.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Request")
            .field("endpoint", &self.endpoint)
            .finish_non_exhaustive()
    }
}

/// What came of a request to create a payment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Created {
    Made(Box<Payment>),
    /// The card was declined, which makes no payment.
    Declined(Declined),
    /// Stripe did not take this request, and never will. It may still have taken one before it.
    NotTaken {
        /// Whether Stripe says that the request itself is invalid and names no payment
        /// (`isInvalidRequest`).
        invalid: bool,
    },
}

/// What Stripe says of a declined card (`PaymentCreateRejection`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Declined {
    /// The payment intent Stripe kept of it.
    pub reference: String,
    pub code: Option<String>,
    pub message: String,
}

/// The new card or Link account a buyer typed into Checkout's form, as far as a payment
/// needs to know it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Card {
    /// Whether the form took cards only. The payment has to say the same.
    pub(crate) only_cards: bool,
}

impl Stripe {
    /// The card behind Checkout's confirmation token. It is asked for once more after a lost
    /// answer or an error of Stripe's own (`readTwice`), for that changes nothing there. None
    /// when no payment can be made with it, or when Stripe did not say.
    pub async fn card(&self, token: &str, saves: bool) -> Option<Card> {
        let told = match self.card_told(token).await {
            Err(()) => self.card_told(token).await.ok()?,
            Ok(told) => told,
        }?;
        let kind = &told["payment_method_preview"]["type"];
        let to_save = told["setup_future_usage"]
            .as_str()
            .is_some_and(|usage| !usage.is_empty());
        let usable = (kind == "card" || kind == "link") && (saves || !to_save);
        usable.then(|| Card {
            only_cards: told["metadata"]["allowed_payment_method_types"] == "card",
        })
    }

    /// An error if asking again can help, and None if it cannot.
    async fn card_told(&self, token: &str) -> Result<Option<Value>, ()> {
        let Ok(request) = self.reading(&["confirmation_tokens", token], &[]) else {
            return Ok(None);
        };
        let reply = self.ask(request).await.map_err(|_| ())?;
        match reply.status().as_u16() {
            200..=299 => answer(reply).await.map_err(|_| ()),
            500.. => Err(()),
            _ => Ok(None),
        }
    }

    /// Sends a request that pays with a new card. The buyer is not given the secret of the payment, for the card is
    /// confirmed already: with a secret it would look like one whose form is still to be filled in.
    pub async fn create_with_card(&self, request: &Request, key: &str) -> Result<Created, Error> {
        let mut created = self.create(request, key).await?;
        if let Created::Made(made) = &mut created {
            made.client_secret = None;
        }
        Ok(created)
    }

    /// Sends a request that pays with what an agent was granted. An answer that is no payment
    /// says nothing about whether there is one. Nobody is there to follow an address of the bank's.
    pub async fn create_for_agent(&self, request: &Request, key: &str) -> Result<Payment, Error> {
        match self.create(request, key).await? {
            Created::Made(mut made) => {
                made.redirect_url = None;
                Ok(*made)
            }
            Created::Declined(_) => Err(Error::Refused(402)),
            Created::NotTaken { .. } => Err(Error::Refused(400)),
        }
    }

    /// Sends `request`. Only a declined card proves that it made no payment; after any
    /// error it may have. A payment that was made and failed is told without the reason, as
    /// `CreatedProcessorPayment` has none.
    pub async fn create(&self, request: &Request, key: &str) -> Result<Created, Error> {
        let url = self
            .base
            .join(request.endpoint)
            .map_err(|_| Error::Unreadable)?;
        let post = self.client.post(url).header(CONTENT_TYPE, FORM);
        let post = post
            .header("Idempotency-Key", key)
            .body(request.body.clone());
        let reply = self.ask(post).await?;
        match reply.status().as_u16() {
            200..=299 => {
                let made = answer(reply).await?.ok_or(Error::Unreadable)?;
                let made = match request.endpoint {
                    SESSIONS => checkout(&made, None)?,
                    _ => payment(&made)?,
                };
                let mut made = made.ok_or(Error::Unreadable)?;
                (made.failure_code, made.failure_message) = (None, None);
                Ok(Created::Made(Box::new(made)))
            }
            402 => declined(&answer(reply).await?.unwrap_or_default()["error"])
                .map(Created::Declined)
                .ok_or(Error::Refused(402)),
            400 => Ok(Created::NotTaken {
                invalid: is_invalid(&answer(reply).await?.unwrap_or_default()["error"]),
            }),
            status => Err(Error::Refused(status)),
        }
    }
}

/// Reads a reply to its end. None for one that is no JSON or was cut off, which the
/// incumbent reads as nothing, and an error for one that took too long.
async fn answer(reply: reqwest::Response) -> Result<Option<Value>, Error> {
    match read(reply).await {
        Ok(told) => Ok(Some(told)),
        Err(Fault { error, class }) if class == LATE => Err(error),
        Err(_) => Ok(None),
    }
}

/// `classifyPaymentCreateRejection`: what is known of a declined card.
fn declined(error: &Value) -> Option<Declined> {
    let intent = &error["payment_intent"];
    let kept = error["type"] == "card_error" && intent["status"] == "requires_payment_method";
    let reference = intent["id"].as_str().filter(|id| kept && is_intent(id))?;
    let message = error["message"].as_str();
    Some(Declined {
        reference: reference.to_owned(),
        code: error["code"]
            .as_str()
            .filter(|code| is_code(code))
            .map(str::to_owned),
        message: message
            .unwrap_or("Stripe request failed with status 402.")
            .to_owned(),
    })
}

/// `^[a-z][a-z0-9_]{0,127}$`.
fn is_code(code: &str) -> bool {
    code.len() <= 128
        && code.starts_with(|first: char| first.is_ascii_lowercase())
        && code
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

/// `isInvalidRequest`. An error about an earlier request with the same key has another type.
fn is_invalid(error: &Value) -> bool {
    let names_a_payment = match &error["payment_intent"] {
        Value::Null | Value::Bool(false) => false,
        Value::String(id) => !id.is_empty(),
        Value::Number(id) => id.as_f64() != Some(0.0),
        _ => true,
    };
    error["type"] == "invalid_request_error" && !names_a_payment
}

/// Whether `id` can be a confirmation token's (`isPaymentConfirmationTokenId`).
pub fn is_card_token(id: &str) -> bool {
    id.strip_prefix("ctoken_").is_some_and(|id| {
        (1..=200).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

/// Whether `id` is a payment intent's: `^pi_[A-Za-z0-9]{1,253}$`.
pub(crate) fn is_intent(id: &str) -> bool {
    id.strip_prefix("pi_").is_some_and(|id| {
        (1..=253).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

impl NewPayment<'_> {
    /// The request for it with the card behind `token`, which is where the buyer comes back to
    /// after their bank asked them something. None without such a place.
    pub fn with_card(&self, token: &str, card: Card) -> Option<Request> {
        let back = self
            .return_url
            .map(super::trim)
            .filter(|url| !url.is_empty())?;
        let mut form = Form::default();
        form.set("amount", self.amount.to_string());
        form.set("currency", self.currency);
        form.set("capture_method", "automatic");
        form.set("confirm", "true");
        form.set("confirmation_token", token);
        form.set("use_stripe_sdk", "false");
        form.set("return_url", back);
        form.set("description", self.description);
        form.set("statement_descriptor_suffix", DESCRIPTOR);
        form.set("transfer_group", self.group());
        form.given("customer", self.customer);
        self.authentication(&mut form);
        self.metadata("metadata", &mut form);
        form.set("metadata[funds_strategy]", "platform-held");
        self.authentication_metadata("metadata", &mut form);
        self.risk_metadata("metadata", &mut form);
        if let Some((consent, words)) = self.consent {
            form.set("setup_future_usage", "off_session");
            form.set("metadata[saved_payment_consent_id]", consent);
            form.set("metadata[saved_payment_consent_text]", words);
        }
        if card.only_cards {
            form.set("allowed_payment_method_types[0]", "card");
        }
        Some(Request {
            endpoint: INTENTS,
            body: form.text(),
        })
    }

    /// The request for it with `granted`, what an agent was given to pay with
    /// (`createAgenticPaymentSession`).
    pub fn with_grant(&self, granted: &str) -> Request {
        let mut form = Form::default();
        form.set("amount", self.amount.to_string());
        form.set("currency", self.currency);
        form.given("customer", self.customer);
        form.set("shared_payment_granted_token", granted);
        form.set("confirm", "true");
        form.set("description", self.description);
        form.set("statement_descriptor_suffix", DESCRIPTOR);
        form.set("transfer_group", self.group());
        self.authentication(&mut form);
        self.metadata("metadata", &mut form);
        form.set("metadata[funds_strategy]", "platform-held");
        form.set("metadata[transfer_group]", self.group());
        form.set(
            "metadata[ucp_payment_handler]",
            "stripe-shared-payment-token",
        );
        self.authentication_metadata("metadata", &mut form);
        self.risk_metadata("metadata", &mut form);
        Request {
            endpoint: INTENTS,
            body: form.text(),
        }
    }

    fn group(&self) -> String {
        format!("payment:{}", self.payment_id)
    }

    /// The request for it that may be sent again.
    pub fn request(&self) -> Request {
        let mut form = Form::default();
        let known = |saved: Saved<'_>| saved.reference.is_some_and(|known| !known.is_empty());
        let endpoint = match self.saved.filter(|saved| known(*saved)) {
            Some(saved) => {
                self.with_saved(saved, &mut form);
                INTENTS
            }
            None => {
                self.with_session(&mut form);
                SESSIONS
            }
        };
        let body = form.text();
        Request { endpoint, body }
    }

    fn with_saved(&self, saved: Saved<'_>, form: &mut Form) {
        let group = self.group();
        let off_session = match saved.confirmation {
            "off-session-token" => "true",
            _ => "false",
        };
        form.set("amount", self.amount.to_string());
        form.set("currency", self.currency);
        form.given("customer", saved.customer.or(self.customer));
        form.set("payment_method", saved.reference.unwrap_or_default());
        if let Some(category) = saved.category {
            form.allow(category);
        }
        form.set("confirm", "true");
        form.set("off_session", off_session);
        form.set("description", self.description);
        form.set("statement_descriptor_suffix", DESCRIPTOR);
        form.set("transfer_group", &*group);
        self.authentication(form);
        self.metadata("metadata", form);
        form.given("metadata[funds_strategy]", Some("platform-held"));
        form.given("metadata[transfer_group]", Some(&group));
        form.given("metadata[saved_checkout_instrument_id]", Some(saved.id));
        let confirmation = "metadata[saved_checkout_instrument_confirmation]";
        form.given(confirmation, Some(saved.confirmation));
        self.authentication_metadata("metadata", form);
        self.risk_metadata("metadata", form);
    }

    fn with_session(&self, form: &mut Form) {
        const INNER: &str = "payment_intent_data[metadata]";
        let group = self.group();
        let back = self.return_url.map(str::trim).filter(|url| !url.is_empty());
        form.set("mode", "payment");
        form.set("ui_mode", "elements");
        form.set(
            "return_url",
            back.unwrap_or("http://localhost/account/payments"),
        );
        form.allow(self.method);
        form.set("client_reference_id", self.payment_id);
        form.set("line_items[0][quantity]", "1");
        form.set("line_items[0][price_data][currency]", self.currency);
        let amount = self.amount.to_string();
        form.set("line_items[0][price_data][unit_amount]", amount);
        let name = "line_items[0][price_data][product_data][name]";
        form.set(name, self.description);
        form.set("payment_intent_data[transfer_group]", &*group);
        let descriptor = "payment_intent_data[statement_descriptor_suffix]";
        form.set(descriptor, DESCRIPTOR);
        form.given("customer", self.customer);
        self.method_options(form);
        self.metadata(INNER, form);
        self.authentication_metadata(INNER, form);
        self.saved_metadata(INNER, form);
        if let (Some((consent, words)), Some(customer)) = (self.consent, self.customer) {
            form.set("customer", customer);
            form.set("payment_intent_data[setup_future_usage]", "off_session");
            form.set(format!("{INNER}[saved_payment_consent_id]"), consent);
            form.set("metadata[saved_payment_consent_id]", consent);
            form.set("metadata[saved_payment_consent_text]", words);
        }
        self.risk_metadata(INNER, form);
        self.metadata("metadata", form);
        self.authentication_metadata("metadata", form);
        self.saved_metadata("metadata", form);
        let yes = |collected: bool| if collected { "true" } else { "false" };
        form.set("metadata[funds_strategy]", "platform-held");
        form.set("metadata[transfer_group]", &*group);
        form.set("metadata[client_ip_collected]", yes(self.ip_collected));
        let agent = yes(self.user_agent_collected);
        form.set("metadata[user_agent_collected]", agent);
        self.risk_metadata("metadata", form);
    }

    /// `orderMethodOptions`: an order takes only a bank account that is confirmed at once.
    fn method_options(&self, form: &mut Form) {
        if self.method == "bank-account" {
            form.set(
                "payment_method_options[us_bank_account][verification_method]",
                "instant",
            );
        } else {
            self.authentication(form);
        }
    }

    /// `cardAuthenticationEntries`.
    fn authentication(&self, form: &mut Form) {
        if let Some(("any", _)) = self.three_d_secure {
            form.set(
                "payment_method_options[card][request_three_d_secure]",
                "any",
            );
        }
    }

    /// `paymentMetadataEntries`, without the purpose no payment for an order has.
    fn metadata(&self, prefix: &str, form: &mut Form) {
        let (orders, is_whole) = named(self.order_ids);
        let count = self.order_ids.len();
        form.set(format!("{prefix}[payment_id]"), self.payment_id);
        form.set(format!("{prefix}[buyer_account_id]"), self.buyer_account_id);
        form.set(format!("{prefix}[order_ids]"), orders);
        form.set(format!("{prefix}[order_count]"), count.to_string());
        if !is_whole {
            form.set(format!("{prefix}[order_ids_truncated]"), "true");
        }
        form.set(format!("{prefix}[payment_method_category]"), self.method);
        let selected = format!("{prefix}[explicit_payment_method_selection]");
        form.set(selected, "true");
    }

    /// `cardAuthenticationMetadataEntries`.
    fn authentication_metadata(&self, prefix: &str, form: &mut Form) {
        let Some((asked, reasons)) = self.three_d_secure else {
            return;
        };
        form.set(format!("{prefix}[three_d_secure_requested]"), asked);
        if !reasons.is_empty() {
            let codes = format!("{prefix}[three_d_secure_reason_codes]");
            form.set(codes, reasons.join(","));
        }
    }

    fn saved_metadata(&self, prefix: &str, form: &mut Form) {
        if let Some(saved) = self.saved {
            form.set(format!("{prefix}[saved_checkout_instrument_id]"), saved.id);
            let confirmation = format!("{prefix}[saved_checkout_instrument_confirmation]");
            form.set(confirmation, saved.confirmation);
        }
    }

    /// `marketplaceRiskMetadataEntries`.
    fn risk_metadata(&self, prefix: &str, form: &mut Form) {
        for (key, value) in self.risk {
            let mut name = String::new();
            let mut gap = false;
            for letter in key.trim().to_lowercase().chars() {
                if !matches!(letter, 'a'..='z' | '0'..='9' | '_') {
                    gap = true;
                    continue;
                }
                if std::mem::take(&mut gap) {
                    name.push('_');
                }
                name.push(letter);
            }
            let units: Vec<u16> = value.trim().encode_utf16().take(LONGEST).collect();
            let name = name.trim_matches('_');
            if !name.is_empty() && !units.is_empty() {
                form.set(
                    format!("{prefix}[{name}]"),
                    String::from_utf16_lossy(&units),
                );
            }
        }
    }
}

/// A form whose fields are written as `toFormBody` writes an object's: one set again keeps
/// its place and takes the new value.
#[derive(Default)]
struct Form(Vec<(String, String)>);

impl Form {
    fn set(&mut self, name: impl Into<String>, value: impl Into<String>) {
        let (name, value) = (name.into(), value.into());
        match self.0.iter_mut().find(|(known, _)| *known == name) {
            Some((_, known)) => *known = value,
            None => self.0.push((name, value)),
        }
    }

    /// Sets a field to a text without the space around it, unless there is none.
    fn given(&mut self, name: &str, value: Option<&str>) {
        if let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) {
            self.set(name, value);
        }
    }

    /// `allowedMethodTypes`: what an order can be paid with, by category.
    fn allow(&mut self, category: &str) {
        let types: &[&str] = match category {
            "bank-account" => &["us_bank_account"],
            _ => &["card", "link"],
        };
        for (at, kind) in types.iter().enumerate() {
            self.set(format!("allowed_payment_method_types[{at}]"), *kind);
        }
    }

    fn text(&self) -> String {
        let mut url = Url::parse("http://form/").expect("the address is valid");
        url.query_pairs_mut().extend_pairs(&self.0);
        url.query().unwrap_or_default().to_owned()
    }
}
