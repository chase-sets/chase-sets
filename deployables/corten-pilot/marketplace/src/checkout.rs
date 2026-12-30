//! The buy checkout page (`/checkout/buy/session/{id}`) for a signed-in buyer or a guest checkout:
//! the session the Checkout API keeps, the buyer's saved addresses and payment methods, the wallet,
//! and Payments' quote for the payable total; Update totals (the review writes) and Pay now. A
//! guest has no saved address, payment method or wallet, so every step is a form and Pay now
//! refuses a saved method (`GUEST_SAVED_PAYMENT_UNAVAILABLE`); its payment page is
//! `/checkout/payments/{id}`.
//!
//! A purchase intent (an offer's checkout, `source_type` `offer-intent`, marketplace's
//! `isOfferIntent`) makes no order and takes no payment, and an accepted offer always ships standard,
//! so its steps are contact, delivery and review. Contact and delivery start from the buyer's saved
//! address and email, as rows, like any signed-in checkout; the email is optional, the summary prices
//! each line at its offer and says No payment today, and Submit offer confirms it. The Checkout API
//! submits the offer; the page then shows it, read after the write. The wallet, saved methods and
//! Payments' quote are not read for it, since nothing is paid.
//!
//! A guest's contact is what Auth holds for the checkout (`GET /api/auth/guest-checkout/contact`,
//! with the internal capability): a guest enters a name and an email, and Update totals or Pay now
//! saves them to Auth (`POST .../contact`) before the checkout writes anything. A saved contact
//! shows as a row nobody can edit; an email that already has an account asks the guest to sign
//! in; and while Auth cannot be read the contact is neither shown nor asked for and Pay now is
//! off, as on marketplace's page (`settleGuestContactBeforeWrite`).
//!
//! Every step is a form field of one POST form, so the page works without a script; a step that
//! is ready shows as a row whose Edit is a link (`?edit=delivery`, marketplace's `edit`). The
//! payment starts when the buyer presses Pay now, never as the page loads, as on marketplace's
//! page. Payments quotes the fee (`/account/checkout/preview-status`), as marketplace's loader
//! reads it.
//!
//! Checkout received (`/checkout/buy/session/{id}/confirmation`) is where Pay now with a saved card
//! that needs no secure step lands; any other Pay now comes back to the checkout page. It shows the
//! started payment's references, total and status, and Continue to payment, the pilot's payment
//! page (`payment`).
use std::time::SystemTime;

use corten::{
    ClientIp,
    http::{HeaderMap, StatusCode},
    i18n::parse_timestamp,
    prelude::*,
};
use platform::{
    auth::{call_internal, read_internal},
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    api::{
        ApiError, AuthenticityChoice, CheckoutSession, CheckoutSessions as _, ConfirmBody, ConfirmRefusal, DeliveryEstimate,
        FulfillmentPreview, PaymentPreview, PaymentStart, PaymentSummary, SavedAddress, SavedInstrument, SessionAddress,
        ConsentCalls as _, IDENTITY, ReasonDetail, ShortLine, Wallet,
    },
    app::{ACCOUNTS_VIEW, GUEST_CHECKOUT, ORDERS_MANAGE, PAYOUTS_VIEW, Shared, sign_in, sign_in_back_to, url},
    auth::{CheckoutBuyer, Viewer},
    email_verification::{self, Purpose},
    printing::{Printings, named},
    payment_start::{ACCEPT_TERMS, terms_reason},
    text::{CheckoutMsg, PaymentStartMsg, Pilot},
    views::{self, Layout},
};

/// A saved address picked, or `__manual` for the one typed into the form.
pub const MANUAL: &str = "__manual";
/// No saved payment method: the buyer enters a new one, though the account has some saved.
pub const NEW_METHOD: &str = "__new";
/// The payment methods Payments quotes, in its order.
pub const METHODS: [&str; 3] = ["card", "bank-account", "platform-credit"];
/// The shipping options, in the form's order.
pub const SHIPPING: [&str; 3] = ["standard", "expedited", "priority"];

/// The page's address: the write it reads after, the payment method on screen and the saved one
/// picked for it (or `__new`), what the last write did (`review=updated`, `quote=required`) and the step opened for editing.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub after_write: Option<String>,
    pub payment_method_category: Option<String>,
    pub saved_checkout_instrument_id: Option<String>,
    pub review: Option<String>,
    pub quote: Option<String>,
    pub edit: Option<String>,
}

impl Place {
    /// The page after a write: read after `receipt`, with `paying`, how the form says to pay.
    fn after(receipt: Option<&Receipt>, paying: &Place) -> Place {
        Place {
            after_write: receipt.map(Receipt::param),
            payment_method_category: paying.payment_method_category.clone(),
            saved_checkout_instrument_id: paying.saved_checkout_instrument_id.clone(),
            ..Place::default()
        }
    }

    /// The page for a session just started, read after its start's receipt.
    pub fn started(receipt: Option<&Receipt>) -> Place {
        Place { after_write: receipt.map(Receipt::param), ..Place::default() }
    }

    /// The page after the review was written again: it says so, and that the total changed
    /// when Payments asked for a new quote.
    fn reviewed(receipt: Option<&Receipt>, paying: &Place, quote: bool) -> Place {
        Place { review: Some("updated".into()), quote: quote.then(|| "required".into()), ..Place::after(receipt, paying) }
    }

    pub fn edit(&self) -> Option<Edit> {
        match self.edit.as_deref() {
            Some("contact") => Some(Edit::Contact),
            Some("delivery") => Some(Edit::Delivery),
            Some("shipping") => Some(Edit::Shipping),
            Some("payment") => Some(Edit::Payment),
            _ => None,
        }
    }

    /// The same page with `step` open for editing.
    pub fn editing(&self, step: Edit) -> Place {
        Place { edit: Some(step.key().into()), after_write: None, review: None, quote: None, ..self.clone() }
    }
}

/// A step that is ready, opened again (`CheckoutEditSection`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Edit {
    Contact,
    Delivery,
    Shipping,
    Payment,
}

impl Edit {
    pub fn key(self) -> &'static str {
        match self {
            Edit::Contact => "contact",
            Edit::Delivery => "delivery",
            Edit::Shipping => "shipping",
            Edit::Payment => "payment",
        }
    }
}

/// The form's fields, named as marketplace's form names them.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckoutForm {
    pub intent: String,
    pub shipping_address_id: String,
    /// The saved address the fields below were drawn with.
    pub shipping_drawn_address_id: String,
    pub shipping_name: String,
    pub shipping_company: String,
    pub shipping_line1: String,
    pub shipping_line2: String,
    pub shipping_city: String,
    pub shipping_state: String,
    pub shipping_postal_code: String,
    pub shipping_country: String,
    pub shipping_phone: String,
    pub shipping_email: String,
    /// A guest's name for its contact, entered beside the email until Auth holds both.
    pub contact_name: String,
    pub shipping_option: String,
    pub authenticity_check_opt_in: String,
    pub authenticity_check_opt_in_quote_fingerprint: String,
    /// The method the form shows.
    pub preview_payment_method_category: String,
    /// The method the shown quote is for.
    pub payment_method_category: String,
    pub saved_checkout_instrument_id: String,
    pub save_payment_method_for_future: String,
    /// The card the page's card entry turned into Stripe's confirmation token as Pay now was
    /// pressed (`ctoken_..`); empty without one.
    pub confirmation_token_id: String,
    pub requested_balance_credit_amount: String,
    pub marketplace_checkout_fee_quote_fingerprint: String,
    pub fulfillment_preview_revision: String,
    pub acknowledged_material_changes: String,
    pub reviewed_shipping_option: String,
    pub reviewed_shipping_address_signature: String,
    /// `true` when Pay now uses a saved card that needs no secure step: it lands on Checkout
    /// received.
    pub accelerated_saved_payment: String,
}

fn text(value: &str) -> Option<String> {
    Some(value.trim().to_owned()).filter(|v| !v.is_empty())
}

impl CheckoutForm {
    /// The address as typed (`shippingAddressFromForm`).
    fn typed(&self) -> SessionAddress {
        SessionAddress {
            shipping_address_id: None,
            name: self.shipping_name.trim().to_owned(),
            company: text(&self.shipping_company),
            line1: self.shipping_line1.trim().to_owned(),
            line2: text(&self.shipping_line2),
            city: self.shipping_city.trim().to_owned(),
            state: self.shipping_state.trim().to_uppercase(),
            postal_code: self.shipping_postal_code.trim().to_owned(),
            country: text(&self.shipping_country).map_or_else(|| "US".to_owned(), |c| c.to_uppercase()),
            phone: text(&self.shipping_phone),
            email: text(&self.shipping_email),
        }
    }

    /// The address the session is given (`resolveCheckoutShippingAddress` for "use for this
    /// checkout"): a saved address picked is used as saved, with the email of the Contact step, as
    /// most saved addresses have none; otherwise, or when its fields were typed over, the typed one.
    fn address(&self, saved: &[SavedAddress]) -> SessionAddress {
        let picked = text(&self.shipping_address_id).filter(|id| id != MANUAL && !self.typed_over(id));
        match picked.as_deref().and_then(|id| saved.iter().find(|a| a.shipping_address_id == id)) {
            Some(address) => {
                let saved = from_saved(address);
                SessionAddress { email: text(&self.shipping_email).or(saved.email), ..saved }
            }
            None => SessionAddress { shipping_address_id: None, ..self.typed() },
        }
    }

    /// Whether the fields drawn with the saved address `id` were changed since. The email is the
    /// Contact step's, and the page offers only one country, so neither counts.
    fn typed_over(&self, id: &str) -> bool {
        let fields = |signature: &str| {
            let mut fields: [String; 10] = serde_json::from_str(signature).ok()?;
            fields[7].clear();
            fields[9].clear();
            Some(fields)
        };
        self.shipping_drawn_address_id.trim() == id
            && fields(&self.reviewed_shipping_address_signature)
                .is_some_and(|drawn| fields(&signature(&self.typed())) != Some(drawn))
    }

    fn shipping_option(&self) -> &str {
        let option = self.shipping_option.trim();
        if SHIPPING.contains(&option) { option } else { "standard" }
    }

    fn opted_in(&self) -> bool {
        self.authenticity_check_opt_in == "true"
    }

    fn quote(&self) -> Option<&str> {
        Some(self.authenticity_check_opt_in_quote_fingerprint.trim()).filter(|q| !q.is_empty())
    }

    /// The method on screen, and the one its quote is for.
    fn methods(&self) -> (&str, &str) {
        let quoted = Some(self.payment_method_category.trim()).filter(|m| !m.is_empty()).unwrap_or("card");
        let visible = Some(self.preview_payment_method_category.trim()).filter(|m| !m.is_empty()).unwrap_or(quoted);
        (visible, quoted)
    }
}

/// A saved address as the session takes it (`shippingAddressFromSavedAddress`).
pub fn from_saved(address: &SavedAddress) -> SessionAddress {
    SessionAddress {
        shipping_address_id: Some(address.shipping_address_id.clone()),
        name: address.recipient_name.clone(),
        company: address.company.clone(),
        line1: address.line1.clone(),
        line2: address.line2.clone(),
        city: address.city.clone(),
        state: address.state.clone(),
        postal_code: address.postal_code.clone(),
        country: address.country.clone(),
        phone: address.phone.clone(),
        email: address.email.clone(),
    }
}

/// What the review was drawn for, to tell whether the address changed since
/// (`normalizedAddressSignature`): the normalized fields as a JSON array, printable in an
/// attribute and unambiguous.
pub fn signature(address: &SessionAddress) -> String {
    let field = |value: Option<&String>| value.map_or("", |v| v.trim()).to_owned();
    let fields = [
        address.name.trim().to_owned(),
        field(address.company.as_ref()),
        address.line1.trim().to_owned(),
        field(address.line2.as_ref()),
        address.city.trim().to_owned(),
        address.state.trim().to_uppercase(),
        address.postal_code.trim().to_owned(),
        address.country.trim().to_uppercase(),
        field(address.phone.as_ref()),
        field(address.email.as_ref()).to_lowercase(),
    ];
    serde_json::to_string(&fields).unwrap_or_default()
}

/// Everything a delivery needs (`addressIsComplete`).
pub fn complete(address: &SessionAddress) -> bool {
    [&address.name, &address.line1, &address.city, &address.state, &address.postal_code, &address.country]
        .iter()
        .all(|v| !v.trim().is_empty())
}

/// The wallet, when the buyer may see payouts.
pub enum WalletRead {
    NotAsked,
    Read(Wallet),
    Unavailable,
}

/// The page's one notice, by marketplace's priority (`buildCheckoutNoticeCandidates`).
#[derive(Clone, Debug, PartialEq)]
pub enum Notice {
    /// Lines the preview cannot fulfill: review the buy cart.
    CartReview(usize),
    /// The items a seller no longer has enough of, which Pay now just found out.
    Short(Vec<String>),
    /// What changed since the last preview, in the API's words.
    FulfillmentChanged(Option<String>),
    QuoteRequired,
    ReviewUpdated,
    /// The orders exist and only the payment is left.
    AwaitingPayment,
    /// A saved address and a saved method that pays in one step.
    FastCheckout {
        address: String,
        method: String,
    },
    /// A saved address and a saved method that needs its secure step.
    SavedPayment {
        address: String,
        method: String,
    },
    SavedAddress(String),
}

/// The steps: which are ready, and which show their form.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Steps {
    pub contact: bool,
    pub delivery: bool,
    pub shipping: bool,
    pub payment: bool,
    pub show_contact: bool,
    pub show_delivery: bool,
    pub show_shipping: bool,
    pub show_payment: bool,
    /// A guest's delivery and shipping keep their form open once they are given, since nothing folds
    /// them into a row. The progress above the form still says they are done.
    pub guest_delivery: bool,
    pub guest_shipping: bool,
}

impl Steps {
    pub fn rows(&self) -> bool {
        self.contact || self.delivery || self.shipping || self.payment
    }
}

/// A guest's contact as Auth reported it (`GuestContactAuthority`). Only Auth's answer makes it
/// bound; `Unavailable` is a read Auth refused or never answered, which says nothing either way.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GuestContact {
    Bound { email: String, name: String },
    Unbound,
    Unavailable,
}

/// Why a guest's contact was not saved (`GuestContactAttempt.problem`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContactProblem {
    /// The email already has an account: sign in, or enter another email.
    SignInRequired,
    /// No name, or no valid email.
    Invalid,
    /// Auth's limiter refused the save, or its outcome is unknown; the values are kept.
    RetryLater,
}

/// What a guest last entered as contact, kept in the form, and why it was not saved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContactAttempt {
    pub email: String,
    pub name: String,
    pub problem: ContactProblem,
}

/// Where saving a guest's contact stopped a write before it wrote anything.
#[derive(Clone, Debug, PartialEq, Eq)]
enum ContactStop {
    /// The save failed; the form shows what was entered and why.
    Attempt(ContactAttempt),
    /// The contact as Auth holds it; `locked` when the write tried to change a saved one.
    Shown { contact: GuestContact, locked: bool },
}

/// Auth's guest contact (the read and the save answer alike): both parts null until bound. Both
/// must be present, each a string or null, as Auth always sends them; an answer without one is not
/// read as unbound but refused, so the page shows the contact as unavailable.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContactBody {
    #[serde(deserialize_with = "present")]
    contact_email: Option<String>,
    #[serde(deserialize_with = "present")]
    contact_name: Option<String>,
}

/// A part of Auth's contact that must be present, though it may be null. `deserialize_with`
/// without `default` makes serde refuse a missing field rather than read it as `None`.
fn present<'de, D: serde::Deserializer<'de>>(part: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(part)
}

impl ContactBody {
    fn contact(self) -> GuestContact {
        let part = |p: Option<String>| p.map(|p| p.trim().to_owned()).filter(|p| !p.is_empty());
        match (part(self.contact_email), part(self.contact_name)) {
            (Some(email), Some(name)) => GuestContact::Bound { email, name },
            _ => GuestContact::Unbound,
        }
    }
}

/// How a guest's contact save ended (`GuestContactBindResult`); only `Bound` lets the write go on.
#[derive(Debug, PartialEq, Eq)]
enum Bind {
    Bound,
    Locked,
    Problem(ContactProblem),
}

/// The guest checkout's own contact, read from Auth (`readGuestContactAuthorityThroughAuth`). The
/// read has limiters of its own, so the page's renders spend none of the claim flow's.
async fn guest_contact(caller: &platform::api::Caller<'_>, client: Option<ClientIp>) -> GuestContact {
    match read_internal::<ContactBody>(caller, client, "/api/auth/guest-checkout/contact").await {
        Ok(body) => body.contact(),
        Err(error) => {
            tracing::warn!("a guest checkout's contact could not be read: {error}");
            GuestContact::Unavailable
        }
    }
}

/// Saves a guest's contact through Auth (`bindGuestContactThroughAuth`). Auth spends its contact
/// limiter before it checks the body, so a missing name or email is refused here without a call.
async fn bind_contact(caller: &platform::api::Caller<'_>, client: Option<ClientIp>, email: &str, name: &str) -> Bind {
    let (email, name) = (email.trim().to_lowercase(), name.trim());
    if email.is_empty() || name.is_empty() || !email.contains('@') {
        return Bind::Problem(ContactProblem::Invalid);
    }
    let body = json!({ "email": email, "displayName": name });
    match call_internal::<ContactBody>(caller, client, "/api/auth/guest-checkout/contact", body).await {
        Ok((body, _)) => match body.contact() {
            GuestContact::Bound { .. } => Bind::Bound,
            _ => Bind::Problem(ContactProblem::RetryLater),
        },
        Err(error) => match (error.status(), error.code()) {
            (Some(StatusCode::CONFLICT), Some("account_sign_in_required")) => Bind::Problem(ContactProblem::SignInRequired),
            (Some(StatusCode::CONFLICT), Some("guest_contact_locked")) => Bind::Locked,
            (Some(StatusCode::BAD_REQUEST), _) => Bind::Problem(ContactProblem::Invalid),
            // A limiter refusal, or a save whose outcome is unknown: the guest keeps the values
            // and tries again; an identical retry is idempotent in Auth.
            _ => {
                tracing::warn!("a guest checkout's contact could not be saved: {error}");
                Bind::Problem(ContactProblem::RetryLater)
            }
        },
    }
}

/// Saves a guest's contact before a write (`settleGuestContactBeforeWrite`): `None` when Auth holds
/// it and the write can go on, else what the page shows instead.
async fn settle_contact(
    caller: &platform::api::Caller<'_>,
    client: Option<ClientIp>,
    form: &CheckoutForm,
) -> Option<ContactStop> {
    let known = guest_contact(caller, client).await;
    let (email, name) = (form.shipping_email.trim(), form.contact_name.trim());
    match &known {
        GuestContact::Unavailable => Some(ContactStop::Shown { contact: known, locked: false }),
        GuestContact::Bound { email: bound_email, name: bound_name } => {
            let changed = (!name.is_empty() && name != bound_name) || (!email.is_empty() && email.to_lowercase() != *bound_email);
            if !changed {
                return None;
            }
            match bind_contact(caller, client, email, name).await {
                Bind::Bound => None,
                _ => Some(ContactStop::Shown { contact: known, locked: true }),
            }
        }
        GuestContact::Unbound => match bind_contact(caller, client, email, name).await {
            Bind::Bound => None,
            // Another save bound this contact first. One read shows what Auth holds; a locked
            // contact that reads as unbound contradicts itself, so it is shown as unavailable.
            Bind::Locked => Some(match guest_contact(caller, client).await {
                bound @ GuestContact::Bound { .. } => ContactStop::Shown { contact: bound, locked: true },
                _ => ContactStop::Shown { contact: GuestContact::Unavailable, locked: false },
            }),
            Bind::Problem(problem) => {
                Some(ContactStop::Attempt(ContactAttempt { email: email.to_owned(), name: name.to_owned(), problem }))
            }
        },
    }
}

/// When an order is expected, over all its sellers.
#[derive(Debug, PartialEq, Eq)]
pub struct Arrival<'a> {
    pub earliest: &'a str,
    pub latest: &'a str,
    pub packages: u64,
    pub signature: bool,
}

/// The page, worked out from the reads (`useCheckoutSessionModel` for a signed-in buyer).
pub struct Screen {
    pub session: CheckoutSession,
    /// A purchase intent: an offer for sellers to accept, not orders and a payment.
    pub offer: bool,
    pub preview: Option<FulfillmentPreview>,
    /// A session that creates orders but recorded no preview yet.
    pub preview_missing: bool,
    /// Its orders exist and wait for payment: the page shows what they were made with and offers
    /// no change Checkout would refuse.
    pub settled: bool,
    pub payment: Option<PaymentPreview>,
    pub recorded_payment: Option<PaymentSummary>,
    pub wallet: Option<Wallet>,
    pub wallet_unavailable: bool,
    /// Payments' quote has not caught up with the terms the buyer just accepted.
    pub wallet_pending: bool,
    pub addresses: Vec<SavedAddress>,
    pub address: SessionAddress,
    pub methods: Vec<String>,
    pub method: String,
    pub instrument: Option<SavedInstrument>,
    pub instruments: Vec<SavedInstrument>,
    pub can_save_payment: bool,
    /// A guest checkout, not an account.
    pub guest: bool,
    /// A guest buy checkout's contact as Auth holds it; `None` for an account or an offer.
    pub guest_contact: Option<GuestContact>,
    /// What a guest last entered as contact and why it was not saved.
    pub contact_attempt: Option<ContactAttempt>,
    /// A write tried to change the guest's saved contact.
    pub contact_locked: bool,
    /// Sign in, back to this checkout, for a guest whose email already has an account.
    pub contact_sign_in: Option<String>,
    /// This page's query without its one-shot receipt: the form posts to it, so a write's answer
    /// and its sign-in return keep what the buyer was looking at, as marketplace's page does.
    pub shown: Place,
    pub accelerated: bool,
    pub steps: Steps,
    pub can_confirm: bool,
    pub needs_quote: bool,
    /// The preview revision Pay now posts: the live preview's, else the one the orders kept.
    pub confirm_revision: Option<String>,
    /// The material-change acknowledgement Pay now posts.
    pub confirm_acknowledged: bool,
    pub notice: Option<Notice>,
    pub expired: bool,
    /// The buyer cancelled it: the page says so and has nothing left to send.
    pub cancelled: bool,
    pub error: Option<String>,
    /// Pay now may have reached Checkout, but one read of the session showed neither a payment
    /// nor an offer: Pay now is off until the buyer refreshes (`confirmationAmbiguous`).
    pub ambiguous: bool,
    /// Where the buyer verifies their email while Auth withholds `orders.manage` pending it:
    /// Pay now becomes this link, as Checkout would refuse the payment (`paymentVerifyEmailHref`).
    pub verify_email: Option<String>,
    /// The card entry the payment step draws, while Pay now would pay a new card.
    pub card: Option<DeferredCard>,
    /// Add funds for what the balance is short of paying the order alone, while the account can.
    pub add_funds: Option<crate::add_funds::Place>,
    pub place: Place,
}

/// What the payment step's card entry mounts with: Stripe's publishable key, what the provider
/// charges in cents and its currency, the quote it is for (another quote mounts new fields), and
/// the buyer's details Stripe's fields start with.
#[derive(Clone, Debug, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct DeferredCard {
    pub publishable_key: String,
    pub amount: i64,
    pub currency: String,
    pub quote: String,
    pub defaults: Option<crate::payment::Defaults>,
}

/// Stripe's publishable key, when one is set: Pay now with a new card then confirms the card the
/// page took (`deferredCardPublishableKey`).
fn card_key(config: &Shared) -> Option<&str> {
    config.stripe_publishable_key.as_deref().filter(|key| key.starts_with("pk_"))
}

/// A confirmation token Stripe made from a card entered on the page
/// (`isPaymentConfirmationTokenId`): `ctoken_` and up to 200 letters, digits or underscores.
pub(crate) fn confirmation_token(value: &str) -> Option<&str> {
    let rest = value.strip_prefix("ctoken_")?;
    let valid = !rest.is_empty() && rest.len() <= 200 && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    valid.then_some(value)
}

/// The card entry the page draws (marketplace's `cardQuote`): a quote with something to charge,
/// a card with no saved method chosen, nothing started, and Pay now not held back.
fn deferred_card(screen: &Screen, key: &str) -> Option<DeferredCard> {
    let payment = screen.payment.as_ref()?;
    let quote = &payment.marketplace_checkout_fee;
    let amount = platform::money::cents(&quote.processor_amount).filter(|cents| *cents > 0)?;
    let currency = payment.currency_code.trim().to_lowercase();
    let open = screen.method == "card"
        && screen.instrument.is_none()
        && !screen.offer
        && screen.can_confirm
        && screen.session.payment_id.is_none()
        && !screen.expired
        && !screen.cancelled
        && !screen.ambiguous
        && screen.verify_email.is_none()
        && !currency.is_empty();
    open.then(|| DeferredCard {
        publishable_key: key.to_owned(),
        amount,
        currency,
        quote: format!("{}:{}", screen.session.session_id, quote.quote_fingerprint),
        defaults: screen
            .session
            .shipping_address
            .as_ref()
            .and_then(|_| card_defaults(&screen.address))
            .or_else(|| screen.bound_contact().map(contact_defaults)),
    })
}

/// What the buyer's balance is short of `total`, the order before any card fee, while Pay now would
/// still take their balance.
fn balance_short(screen: &Screen, total: Option<&str>) -> Option<i64> {
    let balance = platform::money::cents(screen.wallet.as_ref()?.balance())?;
    let withheld = screen.payment.as_ref().is_none_or(|payment| !payment.unavailable_reason_details.is_empty());
    let open = !withheld
        && !screen.offer
        && !screen.guest
        && screen.session.payment_id.is_none()
        && !screen.expired
        && !screen.ambiguous
        && screen.verify_email.is_none();
    let short = platform::money::cents(total?)? - balance.max(0);
    (open && short > 0).then_some(short)
}

/// What Stripe's fields start with: the contact and delivery address
/// (`paymentElementDefaultValues`); none without an email.
fn card_defaults(address: &SessionAddress) -> Option<crate::payment::Defaults> {
    use crate::payment::{BillingAddress, BillingDetails, Defaults};
    let email = address.email.as_deref().map(str::trim).filter(|e| !e.is_empty())?;
    Some(Defaults {
        billing_details: Some(BillingDetails {
            email: email.to_owned(),
            name: Some(address.name.clone()),
            address: Some(BillingAddress {
                line1: address.line1.clone(),
                line2: address.line2.clone().filter(|l| !l.is_empty()),
                city: address.city.clone(),
                state: address.state.clone(),
                postal_code: address.postal_code.clone(),
                country: address.country.clone(),
            }),
        }),
    })
}

/// What Stripe's fields start with for a guest whose session has no email yet: Auth's contact.
fn contact_defaults((email, name): (&str, &str)) -> crate::payment::Defaults {
    use crate::payment::{BillingDetails, Defaults};
    Defaults { billing_details: Some(BillingDetails { email: email.to_owned(), name: Some(name.to_owned()), address: None }) }
}

/// Whether the balance Payments applies leaves nothing to pay another way.
fn balance_covers(quote: &PaymentPreview) -> bool {
    let cents = |amount: &str| platform::money::cents(amount);
    cents(&quote.wallet_credit.applied_amount).is_some_and(|c| c > 0) && cents(&quote.wallet_credit.external_amount) == Some(0)
}

/// What the reads found, before the page is worked out.
pub struct Reads {
    pub session: CheckoutSession,
    pub wallet: WalletRead,
    /// The quote was read without the acceptance the address names, which it has not caught up with.
    pub wallet_pending: bool,
    pub addresses: Vec<SavedAddress>,
    pub instruments: Vec<SavedInstrument>,
    pub payment: Option<PaymentPreview>,
    pub recorded_payment: Option<PaymentSummary>,
    pub can_save_payment: bool,
    pub guest: bool,
    /// A guest's contact as Auth holds it; read only for a guest's buy checkout.
    pub contact: Option<GuestContact>,
    /// The signed-in buyer's own email; read only when the address the form starts from has none.
    pub account_email: Option<String>,
    pub expired: bool,
}

/// The saved address the form starts from: the session's, else the default one, else the first.
fn starting_saved<'a>(session: &CheckoutSession, addresses: &'a [SavedAddress]) -> Option<&'a SavedAddress> {
    addresses
        .iter()
        .find(|a| Some(&a.shipping_address_id) == session.shipping_address_id.as_ref())
        .or_else(|| addresses.iter().find(|a| a.is_default))
        .or_else(|| addresses.first())
}

/// The address the form starts from: the session's, else the saved one. Orders already made have
/// the session's alone.
fn starting_address(session: &CheckoutSession, saved: Option<&SavedAddress>) -> SessionAddress {
    match (&session.shipping_address, saved) {
        (Some(address), _) => address.clone(),
        (None, Some(saved)) if !settled(session) => from_saved(saved),
        _ => SessionAddress { country: "US".into(), ..SessionAddress::default() },
    }
}

fn lacks_email(address: &SessionAddress) -> bool {
    address.email.as_deref().is_none_or(|email| email.trim().is_empty())
}

/// Whether the session's handoff expired before it made orders (`isExpiredCheckoutHandoff`).
pub fn expired(session: &CheckoutSession, now: SystemTime) -> bool {
    session.order_ids.is_empty() && session.handoff_expires_at.as_deref().and_then(parse_timestamp).is_some_and(|at| at <= now)
}

/// Whether the session made anything a review must not change (`hasCommittedCheckoutSideEffects`).
fn committed(session: &CheckoutSession) -> bool {
    session.payment_id.is_some() || session.submitted_offer_id.is_some() || !session.order_ids.is_empty()
}

/// Whether the session made its orders and no payment started: Checkout refuses every shipping,
/// address, preview and authenticity change from then on, but how to pay can still change.
fn settled(session: &CheckoutSession) -> bool {
    needs_payment_start(session) && !session.order_ids.is_empty()
}

/// Why a buyer cannot start a payment (`CheckoutPaymentStartRefusalCode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PaymentStartRefusal {
    /// Auth withholds `orders.manage` until the email is verified: the buyer can lift it.
    EmailVerification,
    /// The role never pays.
    Authority,
}

/// Why this buyer cannot start a payment, or none: Payments starts one only for `orders.manage`
/// or `guest-checkout.manage` (`checkoutPaymentStartRefusalCode`).
fn payment_start_refusal(actor: &platform::api::Actor) -> Option<PaymentStartRefusal> {
    if actor.can(ORDERS_MANAGE) || actor.can(GUEST_CHECKOUT) {
        return None;
    }
    Some(if email_verification::awaits(actor, ORDERS_MANAGE) {
        PaymentStartRefusal::EmailVerification
    } else {
        PaymentStartRefusal::Authority
    })
}

/// Whether Pay now on this session would still start a payment (`checkoutConfirmationNeedsPaymentStart`).
fn needs_payment_start(session: &CheckoutSession) -> bool {
    session.source_type != "offer-intent"
        && session.payment_id.is_none()
        && session.submitted_offer_id.is_none()
        && session.cancelled_at.is_none()
}

/// The quote Pay now is priced from once the orders exist and no payment started: the session's
/// last recorded quote, only when its revision is the one the orders kept
/// (`loadCommittedOrderPaymentPreview`).
fn committed_quote(session: &CheckoutSession) -> Option<&FulfillmentPreview> {
    if session.payment_id.is_some() || session.order_ids.is_empty() {
        return None;
    }
    let quote = session.last_recorded_quote.as_ref()?;
    let kept = session.fulfillment_preview_revision.as_deref()?;
    (quote.revision.as_deref() == Some(kept)).then_some(quote)
}

/// The method the address asks for, or the default saved method's, or a card.
fn asked_method(place: &Place, instruments: &[SavedInstrument]) -> String {
    let ready = |i: &&SavedInstrument| i.readiness == "ready";
    place
        .payment_method_category
        .clone()
        .or_else(|| instruments.iter().filter(ready).find(|i| i.is_default).map(|i| i.payment_method_category.clone()))
        .or_else(|| instruments.iter().find(ready).map(|i| i.payment_method_category.clone()))
        .unwrap_or_else(|| "card".into())
}

impl Screen {
    pub fn new(reads: Reads, place: Place, error: Option<String>) -> Screen {
        let Reads {
            session,
            wallet,
            wallet_pending,
            addresses,
            instruments,
            payment,
            recorded_payment,
            can_save_payment,
            guest,
            contact: guest_contact,
            account_email,
            expired,
        } = reads;
        let offer = session.source_type == "offer-intent";
        let cancelled = session.cancelled_at.is_some();
        let guest_contact = guest_contact.filter(|_| guest && !offer);
        let creates_orders = !offer;
        let settled = settled(&session);
        let live = session.fulfillment_preview_snapshot.as_ref().filter(|_| !expired && creates_orders);
        // Once the orders exist the live preview is gone, and the quote they kept says what they cost.
        let preview = live.or_else(|| committed_quote(&session).filter(|_| settled)).cloned();
        let preview_missing = !expired && !cancelled && creates_orders && preview.is_none();
        let instruments = if offer { Vec::new() } else { instruments };
        let wallet_unavailable = matches!(wallet, WalletRead::Unavailable);
        let wallet = match wallet {
            WalletRead::Read(wallet) => Some(wallet),
            _ => None,
        };
        let has_payment = session.payment_id.is_some();
        let payment = if wallet_unavailable || has_payment { None } else { payment };

        // The methods Payments quoted, else card and bank account; the one asked for when quoted. The
        // balance alone only when it pays all of the order: Payments refuses it for less.
        let covered = payment.as_ref().is_some_and(balance_covers);
        let mut methods: Vec<String> = Vec::new();
        for quote in payment.iter().flat_map(|p| &p.payment_method_quotes) {
            let offered = covered || quote.payment_method_category != "platform-credit";
            if offered && !methods.contains(&quote.payment_method_category) {
                methods.push(quote.payment_method_category.clone());
            }
        }
        if methods.is_empty() {
            methods = vec!["card".into(), "bank-account".into()];
        }
        let asked = asked_method(&place, &instruments);
        let asked = if METHODS.contains(&asked.as_str()) { asked } else { "card".into() };
        let selected = if methods.contains(&asked) { asked } else { methods[0].clone() };
        let ready: Vec<SavedInstrument> =
            instruments.into_iter().filter(|i| i.readiness == "ready" && methods.contains(&i.payment_method_category)).collect();
        // The saved one picked for that method, else its default. One saved for another method stands
        // in only while no method was asked for: a buyer who picks a bank account is not put back
        // on a saved card.
        let picked = place.saved_checkout_instrument_id.as_deref();
        let for_selected = || ready.iter().filter(|i| i.payment_method_category == selected);
        let any = || ready.iter().filter(|_| place.payment_method_category.is_none());
        let instrument = for_selected()
            .find(|i| picked == Some(i.instrument_id.as_str()))
            .or_else(|| for_selected().find(|i| i.is_default))
            .or_else(|| for_selected().next())
            .or_else(|| any().find(|i| i.is_default))
            .or_else(|| any().next())
            .filter(|_| picked != Some(NEW_METHOD))
            .cloned();
        let method = instrument.as_ref().map_or(selected.clone(), |i| i.payment_method_category.clone());
        let instruments: Vec<SavedInstrument> = ready.into_iter().filter(|i| i.payment_method_category == method).collect();

        let saved = starting_saved(&session, &addresses);
        let mut address = starting_address(&session, saved);
        // A buyer who signed in is not asked for an email Chase Sets already has.
        if !guest && lacks_email(&address) {
            address.email = account_email;
        }

        let edit = place.edit();
        let first_group = preview.as_ref().and_then(|p| p.seller_groups.first()).is_some();
        // A guest's steps other than its contact are never rows (`signedInBuyCheckout`), and its
        // contact cannot be opened again (`canEditCollapsedContact`). A purchase intent has no
        // shipping or payment step. Once the orders exist everyone's address and shipping are rows,
        // with nothing to open.
        let rows = settled || !guest;
        // Only Auth's answer, never a shipping value, makes a guest's contact ready.
        let contact = match &guest_contact {
            Some(held) => matches!(held, GuestContact::Bound { .. }),
            None => rows && !lacks_email(&address),
        };
        let delivery = rows && complete(&address);
        let guest_delivery = guest && !offer && !settled && session.shipping_address.as_ref().is_some_and(complete);
        let guest_shipping = guest_delivery && first_group;
        let first_group = rows && (first_group || settled);
        let payment_ready = rows && instrument.is_some();
        let steps = Steps {
            contact,
            delivery,
            shipping: first_group,
            payment: payment_ready,
            show_contact: if settled { guest && !contact } else { !contact || (!guest && edit == Some(Edit::Contact)) },
            show_delivery: !settled && (!delivery || edit == Some(Edit::Delivery)),
            show_shipping: !offer && !settled && (!first_group || edit == Some(Edit::Shipping)),
            show_payment: !offer && (!payment_ready || edit == Some(Edit::Payment)),
            guest_delivery,
            guest_shipping,
        };

        let lines = session.lines.len();
        let ready_count = preview.as_ref().map_or(lines, |p| p.ready_line_keys.len());
        let unavailable = preview.as_ref().map_or(0, |p| p.unavailable_lines.len().max(p.unavailable_line_keys.len()));
        let unavailable = if settled { 0 } else { unavailable };
        let can_confirm = if offer || settled { lines > 0 } else { ready_count > 0 && unavailable == 0 };
        let needs_quote = !offer && !has_payment && payment.is_none();
        let changed = match (live, &session.fulfillment_preview_revision) {
            (Some(p), Some(recorded)) => p.revision.as_ref().is_some_and(|r| r != recorded),
            _ => false,
        };
        let reasons = live.map(|p| p.material_change_reasons.join(" ")).filter(|r| !r.is_empty());
        let acknowledged = reasons.is_some() || changed;
        // While orders wait for payment, Pay now posts the revision and acknowledgement they were
        // bound to, as the session kept them (`confirmationPreviewRevision`,
        // `confirmationAcknowledgedMaterialChanges`).
        let waiting = !has_payment && !session.order_ids.is_empty();
        let confirm_revision = preview
            .as_ref()
            .and_then(|p| p.revision.clone())
            .or_else(|| if waiting { session.fulfillment_preview_revision.clone() } else { None });
        let confirm_acknowledged = match session.order_acknowledged_material_changes {
            Some(kept) if waiting => kept,
            _ => acknowledged,
        };
        let fast = !offer && saved.is_some() && instrument.is_some() && !has_payment;
        let accelerated = fast
            && !wallet_unavailable
            && payment.is_some()
            && instrument.as_ref().is_some_and(|i| i.confirmation_experience == "off-session-token");
        let label = saved.map(|a| a.label.clone()).unwrap_or_default();
        let method_label = instrument.as_ref().map_or_else(|| method.replace('-', " "), |i| i.display_label.clone());
        let notice = if offer || cancelled {
            None
        } else if unavailable > 0 {
            Some(Notice::CartReview(unavailable))
        } else if settled {
            Some(Notice::AwaitingPayment)
        } else if acknowledged {
            Some(Notice::FulfillmentChanged(reasons))
        } else if place.quote.as_deref() == Some("required") {
            Some(Notice::QuoteRequired)
        } else if place.review.as_deref() == Some("updated") {
            Some(Notice::ReviewUpdated)
        } else if steps.rows() {
            None
        } else if accelerated {
            Some(Notice::FastCheckout { address: label, method: method_label })
        } else if fast {
            Some(Notice::SavedPayment { address: label, method: method_label })
        } else if saved.is_some() && instrument.is_none() && !has_payment {
            Some(Notice::SavedAddress(label))
        } else {
            None
        };

        Screen {
            session,
            offer,
            preview,
            preview_missing,
            settled,
            payment,
            recorded_payment,
            wallet,
            wallet_unavailable,
            wallet_pending,
            addresses,
            address,
            methods,
            method,
            instrument,
            instruments,
            can_save_payment,
            guest,
            guest_contact,
            contact_attempt: None,
            contact_locked: false,
            contact_sign_in: None,
            shown: Place::default(),
            accelerated,
            steps,
            can_confirm,
            needs_quote,
            confirm_revision,
            confirm_acknowledged,
            notice,
            expired,
            cancelled,
            error,
            ambiguous: false,
            verify_email: None,
            card: None,
            add_funds: None,
            place,
        }
    }

    /// A guest's saved contact: its email and name.
    pub fn bound_contact(&self) -> Option<(&str, &str)> {
        match &self.guest_contact {
            Some(GuestContact::Bound { email, name }) => Some((email, name)),
            _ => None,
        }
    }

    /// Auth could not be read: the guest's contact is neither shown nor asked for, and nothing
    /// can be confirmed until it can (`guestContactUnavailable`).
    pub fn contact_unavailable(&self) -> bool {
        self.guest_contact == Some(GuestContact::Unavailable)
    }

    /// Pay now found `lines` short of stock: names each item once, and holds Pay now back, since
    /// the same choices would be refused again.
    fn run_short(&mut self, lines: &[ShortLine]) {
        let mut items = Vec::new();
        for line in lines {
            let is_line = |key: &Option<String>| key.as_deref() == Some(line.line_key.as_str());
            let own = self.session.lines.iter().find(|own| is_line(&own.cart_line_id) || is_line(&own.listing_id));
            let subtitle = own.and_then(|own| own.item_subtitle.as_deref()).map(str::trim).filter(|s| !s.is_empty());
            let title = line.item_title.trim();
            let item = subtitle.map_or_else(|| title.to_owned(), |subtitle| format!("{title} \u{b7} {subtitle}"));
            let item = named(&item, own.and_then(|own| own.card_variant.as_deref()));
            if !title.is_empty() && !items.contains(&item) {
                items.push(item);
            }
        }
        self.can_confirm = false;
        self.notice = Some(Notice::Short(items));
    }

    /// The item Buy now is for. It was never in the cart, so a line that cannot be bought is
    /// looked for again rather than fixed there.
    pub fn buy_now(&self) -> Option<&str> {
        let line = self.session.lines.first().filter(|_| self.session.source_type == "buy-now")?;
        Some(line.item_title.trim()).filter(|title| !title.is_empty())
    }

    /// Pay now holds stock for this session and ordered nothing, so cancelling it lets the stock go.
    /// Not while a Pay now that may have arrived could still be placing the orders.
    pub fn holds_stock(&self) -> bool {
        !self.cancelled
            && !self.ambiguous
            && !committed(&self.session)
            && self.session.checkout_reservations.iter().any(|held| held.status == "active")
    }

    /// Going to the cart to fix a line must let go of what this session holds: until then its own
    /// stock would look sold out to the buyer's next checkout. A refusal for one line may have held
    /// the others, which the session read here may not show yet.
    pub fn releases_for_cart(&self) -> bool {
        !self.expired && self.buy_now().is_none() && (self.holds_stock() || matches!(self.notice, Some(Notice::Short(_))))
    }

    /// The email the contact step shows: Auth's, else what the guest last entered, else the
    /// session's.
    pub fn contact_email(&self) -> &str {
        self.bound_contact()
            .map(|(email, _)| email)
            .or_else(|| self.contact_attempt.as_ref().map(|a| a.email.as_str()))
            .unwrap_or_else(|| self.address.email.as_deref().unwrap_or(""))
    }

    /// When the whole order is expected, across every seller: the first package's earliest day to
    /// the last one's latest, how many packages, and whether any of them must be signed for.
    pub fn arrival(&self) -> Option<Arrival<'_>> {
        let groups = &self.preview.as_ref()?.seller_groups;
        let days = |day: fn(&DeliveryEstimate) -> &str| {
            groups.iter().map(move |g| day(&g.delivery_estimate)).filter(|day| !day.trim().is_empty())
        };
        (!groups.is_empty()).then(|| Arrival {
            // The API sends days as `2026-11-04`, which sort as they fall.
            earliest: days(|e| &e.earliest_date).min().unwrap_or(""),
            latest: days(|e| &e.latest_date).max().unwrap_or(""),
            packages: groups.iter().map(|g| g.delivery_estimate.package_count).sum(),
            signature: groups.iter().any(|g| g.postage_requirements.signature_required),
        })
    }

    /// Why Payments keeps the buyer's balance out of this payment until they accept the current
    /// terms, while Pay now has yet to start one.
    pub fn balance_awaits_terms(&self) -> Option<&ReasonDetail> {
        let positive = self.wallet.as_ref().and_then(|w| platform::money::cents(w.balance())).is_some_and(|c| c > 0);
        let open = positive && !self.offer && !self.expired && !self.cancelled && self.session.payment_id.is_none();
        self.payment.as_ref().filter(|_| open).and_then(terms_reason)
    }

    /// Only Payments quotes the payable total. Fulfillment's preview excludes the checkout fee.
    pub fn quoted_total(&self) -> Option<&str> {
        self.payment.as_ref().map(|p| p.marketplace_checkout_fee.total_amount.as_str())
    }

    /// The authenticity check is offered, and chosen.
    pub fn authenticity(&self) -> (bool, bool) {
        let eligible = self.preview.as_ref().and_then(|p| p.authenticity_check_offer.as_ref()).is_some_and(|o| o.eligible);
        let selected = self.session.authenticity_check_opt_in.as_ref().is_some_and(|o| o.selected);
        (eligible, eligible && selected)
    }
}

/// The session's reference for support (`buyCheckoutSupportReference`): the split group's, or a
/// fulfillment group's from the cart's readiness.
pub fn support_reference(session: &CheckoutSession) -> Option<String> {
    let trimmed = |v: &serde_json::Value| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    session.split_group_handoff.as_ref().and_then(|h| h.get("supportReference")).and_then(trimmed).or_else(|| {
        session
            .cart_readiness_snapshot
            .as_ref()
            .and_then(|s| s.get("fulfillmentGroups"))
            .and_then(|g| g.as_array())
            .and_then(|groups| groups.iter().filter_map(|g| g.get("supportReference")).find_map(trimmed))
    })
}

fn ended(error: &ApiError) -> bool {
    error.status() == Some(StatusCode::UNAUTHORIZED)
}

/// A page that is not the checkout: a session that is not there, someone else's, one whose
/// write the API has not caught up to, or one asked for by no one signed in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recovery {
    NotFound,
    WrongAccount,
    Preparing,
    Unavailable,
    /// The cart is no longer the one the checkout was started from (an old tab, Back, a change made
    /// meanwhile), so Checkout answers nothing about it any more: answered 409, with the cart.
    CartChanged,
    /// No one is signed in and no guest checkout is running in this browser (marketplace's
    /// `access-required`): it is answered 401 with a way to browse and a way to sign in.
    AccessRequired,
}

/// Checkout refuses a cart's session once its cart, or how it ships, is not what the session was
/// started from (`assertCurrentCartReadinessForUncommittedSession`). It asks only while nothing was
/// ordered or paid.
fn cart_changed(error: &ApiError) -> bool {
    matches!(error.code(), Some("readiness_snapshot_stale" | "split_group_handoff_stale" | "unresolved_fulfillment"))
}

async fn recovery(req: &Req, viewer: Option<&Viewer>, kind: Recovery) -> HtmlResult {
    let t: CheckoutMsg = req.t();
    let status = match kind {
        Recovery::NotFound => StatusCode::NOT_FOUND,
        Recovery::WrongAccount => StatusCode::FORBIDDEN,
        Recovery::Preparing => StatusCode::ACCEPTED,
        Recovery::Unavailable => StatusCode::BAD_GATEWAY,
        Recovery::CartChanged => StatusCode::CONFLICT,
        Recovery::AccessRequired => StatusCode::UNAUTHORIZED,
    };
    let sign_in = sign_in_back_to(req.path()).map_or_else(|| "/sign-in".to_owned(), |to| to.to_string());
    let head = html! {
        <meta name="robots" content="noindex">
        {(kind == Recovery::Preparing).then_some(ReadAgain { after: std::time::Duration::from_secs(2) })}
    };
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={viewer} title={t.route_checkout_marketplace()} head={head}>
                <views::CheckoutRecovery t={t} p={req.t()} kind={kind} sign_in={&sign_in} />
            </Layout>
        },
    )
}

/// What a write left for the page to say at its top.
enum Answer {
    Nothing,
    /// The page's status and what the write was refused for.
    Refused(StatusCode, String),
    /// Pay now ordered nothing: a seller no longer has enough stock for these lines.
    Short(Vec<ShortLine>),
    /// Pay now may have reached Checkout and one read could not tell.
    Ambiguous,
    /// A guest's contact was not saved, so the write wrote nothing.
    Contact(ContactStop),
}

/// Reads the session and what the page shows with it, then draws it with `answer`.
#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    id: &str,
    place: Place,
    answer: Answer,
) -> HtmlResult {
    let receipt = Receipt::from_param(place.after_write.as_deref());
    // Accepting the terms is Identity's write, which only Payments' quote waits for.
    let accepted = receipt.as_ref().filter(|r| r.has_source(IDENTITY));
    let receipt = receipt.as_ref().filter(|_| accepted.is_none());
    let waiting = config.platform.caller(headers, config.proto, receipt);
    let caller = config.platform.caller(headers, config.proto, None);
    let mut session = match waiting.checkout_session(id).await {
        Ok(session) => session,
        Err(error) if ended(&error) => return sign_in(req),
        Err(error) if receipt.is_some() && error.catching_up() => {
            return recovery(req, Some(viewer), Recovery::Preparing).await;
        }
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => {
            return recovery(req, Some(viewer), Recovery::NotFound).await;
        }
        // A guest whose checkout is no longer its own starts again (the loader's 403 for a guest).
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) && viewer.guest() => {
            return req.redirect(&url::CheckoutStart);
        }
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => {
            return recovery(req, Some(viewer), Recovery::WrongAccount).await;
        }
        // Unless Pay now may have arrived: the page then does not say that nothing was paid.
        Err(error) if cart_changed(&error) && !matches!(answer, Answer::Ambiguous) => {
            return recovery(req, Some(viewer), Recovery::CartChanged).await;
        }
        Err(error) => {
            tracing::warn!("the checkout session could not be read: {error}");
            return recovery(req, Some(viewer), Recovery::Unavailable).await;
        }
    };
    if let Some(offer) = &session.submitted_offer_id {
        return req.redirect(&submitted_offer(offer, receipt));
    }
    let offer = session.source_type == "offer-intent";
    let expired = expired(&session, SystemTime::now());
    let actor = &viewer.actor;
    let guest = viewer.guest();
    // A guest's contact as Auth holds it, unless the write just read it. The payment below is
    // followed only once Auth says whose contact it is; both are read together, so the guest
    // waits for the slower of the two rather than for both in turn.
    let contact = async {
        if offer || !guest {
            return None;
        }
        Some(match &answer {
            Answer::Contact(ContactStop::Shown { contact, .. }) => contact.clone(),
            _ => guest_contact(&caller, client).await,
        })
    };
    // Pay now with a card the page took records the payment before the session names it: once
    // orders wait for payment, Payments says whether one started. Its page when it did, unless a
    // guest's contact cannot be read: the page then says so and offers no payment; Pay now held
    // back while Payments cannot tell (marketplace's loader, `paymentStartAmbiguous`).
    let asks_start = card_key(config).is_some()
        && !expired
        && session.payment_id.is_none()
        && session.cancelled_at.is_none()
        && !session.order_ids.is_empty();
    let start = async {
        if !asks_start {
            return None;
        }
        Some(caller.checkout_payment_start(id).await)
    };
    let (contact, start) = tokio::join!(contact, start);
    let mut start_ambiguous = false;
    match start {
        Some(Ok(PaymentStart::Recorded { payment_id })) if contact != Some(GuestContact::Unavailable) => {
            return to_payment(req, guest, &payment_id, None);
        }
        Some(Ok(PaymentStart::Recorded { .. })) | Some(Ok(PaymentStart::NotStarted)) | None => {}
        Some(Ok(PaymentStart::Ambiguous)) => start_ambiguous = true,
        Some(Err(error)) => {
            tracing::warn!("Payments could not say whether the session's payment started: {error}");
            start_ambiguous = true;
        }
    }
    let wallet = async {
        if offer || guest || session.payment_id.is_some() || !actor.can(PAYOUTS_VIEW) {
            return WalletRead::NotAsked;
        }
        match caller.wallet().await {
            Ok(w) if platform::money::decimal(w.balance()).is_some() && w.currency_code.trim().len() == 3 => {
                WalletRead::Read(Wallet { currency_code: w.currency_code.trim().to_lowercase(), ..w })
            }
            Ok(_) => WalletRead::Unavailable,
            Err(error) => {
                tracing::warn!("the wallet could not be read: {error}");
                WalletRead::Unavailable
            }
        }
    };
    let addresses = async {
        if guest || !actor.can(ACCOUNTS_VIEW) {
            return Vec::new();
        }
        caller.checkout_addresses().await.unwrap_or_else(|error| {
            tracing::warn!("the saved addresses could not be read: {error}");
            Vec::new()
        })
    };
    let instruments = async {
        if offer || guest {
            return Vec::new();
        }
        caller.checkout_instruments().await.unwrap_or_else(|error| {
            tracing::warn!("the saved payment methods could not be read: {error}");
            Vec::new()
        })
    };
    let recorded = async {
        let id = session.payment_id.as_deref()?;
        recorded_payment(&caller, id).await
    };
    let funds = async {
        let open = !offer && !guest && !expired && session.payment_id.is_none();
        open && crate::add_funds::offered(config, headers, actor).await
    };
    // Only while there is nothing but the review: an order says what it was placed with.
    let printings =
        async { if committed(&session) { Printings::default() } else { Printings::of(config, &session.lines).await } };
    let (wallet, addresses, instruments, recorded_payment, funds, printings) =
        tokio::join!(wallet, addresses, instruments, recorded, funds, printings);
    printings.fill(&mut session.lines);
    // Payments' quote for the preview's total, the wallet's balance applied (`loadPaymentPreview`),
    // or once the orders exist for the quote they were bound to.
    let total = session
        .fulfillment_preview_snapshot
        .as_ref()
        .or_else(|| committed_quote(&session))
        .and_then(|p| p.totals.total_amount.clone());
    let mut wallet_pending = false;
    let payment = match (&total, &wallet, expired || session.payment_id.is_some()) {
        (Some(_), WalletRead::Unavailable, _) | (None, _, _) | (_, _, true) => None,
        (Some(total), wallet, false) => {
            let (currency, credit) = match wallet {
                WalletRead::Read(w) => (w.currency_code.as_str(), w.balance()),
                _ => ("usd", "0.00"),
            };
            let method = asked_method(&place, &instruments);
            let after_terms = config.platform.caller(headers, config.proto, accepted);
            let read = match after_terms.payment_preview(total, currency, credit, &method).await {
                Err(error) if accepted.is_some() && error.catching_up() => {
                    wallet_pending = true;
                    caller.payment_preview(total, currency, credit, &method).await
                }
                read => read,
            };
            // A balance that does not cover the order is not offered alone, so the page shows a card's
            // fee, not the balance's.
            let short = method == "platform-credit" && read.as_ref().is_ok_and(|quote| !balance_covers(quote));
            let read = if short { caller.payment_preview(total, currency, credit, "card").await } else { read };
            read.map_err(|error| tracing::warn!("the payment quote could not be read: {error}"))
                .ok()
        }
    };
    let can_save_payment = !offer && !guest && actor.can(ORDERS_MANAGE);
    let asks_email = !guest && lacks_email(&starting_address(&session, starting_saved(&session, &addresses)));
    let account_email = if asks_email { crate::account_home::own_email(&caller).await } else { None };
    let reads = Reads {
        session,
        wallet,
        wallet_pending,
        addresses,
        instruments,
        payment,
        recorded_payment,
        can_save_payment,
        guest,
        contact,
        account_email,
        expired,
    };
    let (status, error) = match &answer {
        Answer::Refused(status, error) => (*status, Some(error.clone())),
        Answer::Short(_) => (StatusCode::CONFLICT, None),
        Answer::Contact(ContactStop::Attempt(_)) => (StatusCode::UNPROCESSABLE_ENTITY, None),
        Answer::Contact(ContactStop::Shown { locked: true, .. }) => (StatusCode::CONFLICT, None),
        Answer::Contact(ContactStop::Shown { .. }) => (StatusCode::SERVICE_UNAVAILABLE, None),
        Answer::Nothing | Answer::Ambiguous => (StatusCode::OK, None),
    };
    let shown = Place { after_write: None, ..place.clone() };
    let mut screen = Screen::new(reads, place, error);
    screen.ambiguous = matches!(answer, Answer::Ambiguous) || start_ambiguous;
    // A payment may already have started, so the page does not say the orders wait for one.
    screen.notice = screen.notice.take().filter(|n| !screen.ambiguous || !matches!(n, Notice::AwaitingPayment));
    match answer {
        Answer::Short(lines) => screen.run_short(&lines),
        Answer::Contact(ContactStop::Attempt(attempt)) => screen.contact_attempt = Some(attempt),
        Answer::Contact(ContactStop::Shown { locked, .. }) => {
            screen.contact_locked = locked && screen.bound_contact().is_some();
        }
        Answer::Nothing | Answer::Refused(..) | Answer::Ambiguous => {}
    }
    screen.contact_sign_in = (screen.guest && !screen.offer)
        .then(|| url::SignIn { ask: crate::sign_in::Ask::back_to(&url::BuyCheckout { id, place: shown.clone() }.href()) }.href());
    screen.shown = shown;
    // Auth withholds payment until the buyer verifies their email; Pay now would be refused.
    screen.verify_email = (!screen.offer && email_verification::awaits(actor, ORDERS_MANAGE)).then(|| {
        email_verification::sign_in_href(&url::BuyCheckout { id, place: Place::default() }.href(), Purpose::PayCheckout)
    });
    screen.card = card_key(config).and_then(|key| deferred_card(&screen, key));
    let short = balance_short(&screen, total.as_deref()).filter(|_| funds);
    screen.add_funds = short.map(|short| crate::add_funds::Place::checkout(id, short));
    let t: CheckoutMsg = req.t();
    let description = if screen.session.payment_id.is_some() {
        t.confirmation_summary_description()
    } else if screen.offer {
        t.page_confirm_shipping_place_purchase_intent()
    } else {
        t.route_enter_contact_delivery_shipping_payment()
    };
    let head = html! {
        <meta name="description" content={description}>
        <meta name="robots" content="noindex">
    };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.route_checkout_marketplace()} head={head}>
            <views::CheckoutPage t={t} p={req.t()} pm={req.t()} ps={req.t()} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// Checkout received's address: the receipt of the Pay now it reads after.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmationPlace {
    pub after_write: Option<String>,
}

/// Checkout received: the session's orders and support reference, the started payment, its
/// summary when Payments has one, and marketplace's payment page for it.
#[derive(Serialize, ToJson)]
pub struct ConfirmationScreen {
    pub session_id: String,
    pub order_ids: Vec<String>,
    pub payment_id: String,
    pub support_reference: Option<String>,
    pub payment: Option<PaymentSummary>,
    #[serde(skip)]
    pub payment_href: String,
}

/// A started payment must never be repriced from the buyer's current wallet or selected method.
async fn recorded_payment(caller: &crate::api::Caller<'_>, id: &str) -> Option<PaymentSummary> {
    if id.trim().is_empty() {
        return None;
    }
    caller.checkout_payment_summary(id).await.ok().filter(|summary| {
        summary.payment_id == id
            && matches!(
                summary.status.as_str(),
                "pending-confirmation" | "captured" | "failed" | "cancelled" | "refunded" | "partially-refunded" | "disputed"
            )
    })
}

/// Checkout received (marketplace's confirmation loader): the session read after Pay now's
/// receipt, a submitted offer's page for an offer's checkout, the checkout page while no payment
/// has started, else the payment's references and Continue to payment.
pub(crate) async fn confirmation(
    req: Req,
    Caller(CheckoutBuyer(viewer)): Caller<CheckoutBuyer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::checkout::BuyConfirmation<'_>>,
) -> HtmlResult {
    let (id, place) = (route.id, route.place);
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let waiting = config.platform.caller(&headers, config.proto, receipt.as_ref());
    let session = match waiting.checkout_session(&id).await {
        Ok(session) => session,
        Err(error) if ended(&error) => return sign_in(&req),
        Err(error) if receipt.is_some() && error.catching_up() => {
            return recovery(&req, Some(&viewer), Recovery::Preparing).await;
        }
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => {
            return recovery(&req, Some(&viewer), Recovery::NotFound).await;
        }
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => {
            return recovery(&req, Some(&viewer), Recovery::WrongAccount).await;
        }
        Err(error) if cart_changed(&error) => {
            return recovery(&req, Some(&viewer), Recovery::CartChanged).await;
        }
        Err(error) => {
            tracing::warn!("the checkout session could not be read: {error}");
            return recovery(&req, Some(&viewer), Recovery::Unavailable).await;
        }
    };
    if let Some(offer) = &session.submitted_offer_id {
        return req.redirect(&submitted_offer(offer, receipt.as_ref()));
    }
    let Some(payment_id) = session.payment_id.clone() else {
        return req.redirect(&url::BuyCheckout { id: &id, place: Place::default() });
    };
    // Best effort, as marketplace's: a failed summary is Pending and Preparing payment.
    let caller = config.platform.caller(&headers, config.proto, None);
    let payment = recorded_payment(&caller, &payment_id).await;
    let after_write = place.after_write.clone().filter(|a| !a.is_empty());
    let payment_href = payment_href(viewer.guest(), &payment_id, after_write);
    let screen = ConfirmationScreen {
        support_reference: support_reference(&session),
        session_id: session.session_id,
        order_ids: session.order_ids,
        payment_id,
        payment,
        payment_href,
    };
    let t: CheckoutMsg = req.t();
    let view = html! { <views::BuyConfirmationPage t={t} p={req.t()} screen={&screen} /> };
    let head = html! { <meta name="description" content={t.confirmation_summary_description()}> };
    req.screen(
        &screen,
        html! {
            <Layout req={&req} viewer={Some(&viewer)} title={t.confirmation_route_title()} head={head}>{view}</Layout>
        },
    )
}

/// The payment's page, read after `after_write`: an account's, or a guest checkout's
/// (`paymentPathForActor`).
pub fn payment_href(guest: bool, id: &str, after_write: Option<String>) -> String {
    if guest {
        url::GuestPayment { id, place: crate::payment::GuestPlace { after_write, ..Default::default() } }.href()
    } else {
        url::BuyerPayment { id, place: crate::payment::Place { after_write } }.href()
    }
}

/// The offer a purchase intent became, read after `receipt`.
fn submitted_offer<'a>(id: &'a str, receipt: Option<&Receipt>) -> url::SubmittedOffer<'a> {
    url::SubmittedOffer {
        id,
        place: crate::submitted_offers::OfferPlace { after_write: receipt.map(Receipt::param), policy: None },
    }
}

pub(crate) async fn page(
    req: Req,
    buyer: Option<Caller<CheckoutBuyer>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::checkout::BuyCheckout<'_>>,
) -> HtmlResult {
    // No one signed in and no guest checkout here: marketplace's loader reads the session as no one,
    // and the API's 401 is its access-required recovery, not a trip to the sign-in. An Auth that
    // cannot say whose the session is still refuses (`Option<Caller<..>>` keeps that refusal).
    let Some(Caller(CheckoutBuyer(viewer))) = buyer else {
        return recovery(&req, None, Recovery::AccessRequired).await;
    };
    let (id, place) = (route.id, route.place);
    render(&req, &viewer, &config, &headers, client, &id, place, Answer::Nothing).await
}

/// What a review write was refused for, in the page's words: an address or shipping option the
/// API cannot deliver to opens its step again (`deliveryCorrectionActionData`).
fn correction(t: CheckoutMsg, error: &ApiError) -> Option<(String, Edit)> {
    let (message, step) = match error.code()? {
        "shipping_address_required" => (t.route_delivery_address_required(), Edit::Delivery),
        "shipping_address_unsupported" => (t.route_delivery_address_unsupported(), Edit::Delivery),
        "shipping_address_restricted" => (t.route_delivery_address_restricted(), Edit::Delivery),
        "shipping_option_unavailable" => (t.route_shipping_option_unavailable(), Edit::Shipping),
        _ => return None,
    };
    Some((message.to_owned(), step))
}

/// A field the form sent, unless it is empty.
fn reviewed(value: &str) -> Option<&str> {
    Some(value.trim()).filter(|v| !v.is_empty())
}

/// The receipt the next read waits for, of every write that sent one.
fn latest(receipts: impl IntoIterator<Item = Option<Receipt>>) -> Option<Receipt> {
    receipts.into_iter().flatten().reduce(Receipt::later)
}

/// The issuer's authentication page Payments handed back, when it is Stripe's hosted check: the
/// one origin besides marketplace's that the checkout page's `form-action` allows, so a browser
/// would stop Pay now's redirect anywhere else.
fn authentication(url: &str) -> Option<corten::http::Uri> {
    let hooks = crate::app::STRIPE_HOOKS.strip_prefix("https://").unwrap_or_default();
    url.parse::<corten::http::Uri>()
        .ok()
        .filter(|uri| uri.scheme_str() == Some("https") && uri.authority().is_some_and(|at| at.as_str() == hooks))
}

/// The payment's page, an account's or a guest checkout's, read after `after_write`.
fn to_payment(req: &Req, guest: bool, id: &str, after_write: Option<String>) -> HtmlResult {
    if guest {
        req.redirect(&url::GuestPayment { id, place: crate::payment::GuestPlace { after_write, ..Default::default() } })
    } else {
        req.redirect(&url::BuyerPayment { id, place: crate::payment::Place { after_write } })
    }
}

/// Update totals and Pay now (marketplace's action's `refresh-checkout-preview` and
/// `confirm-checkout`), and Retry wallet balance, which reads the page again.
pub(crate) async fn write(
    req: Req,
    Caller(CheckoutBuyer(viewer)): Caller<CheckoutBuyer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::checkout::BuyCheckout<'_>>,
    Form(form): Form<CheckoutForm>,
) -> HtmlResult {
    // Lent to each answer that draws the page, the refusals' closures among them.
    let id = route.id;
    let t: CheckoutMsg = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let (visible, quoted) = form.methods();
    let (visible, quoted) = (visible.to_owned(), quoted.to_owned());
    let picked = reviewed(&form.saved_checkout_instrument_id);
    // How the form says to pay, kept in the address of every page that follows.
    let paying = Place {
        payment_method_category: Some(visible.clone()).filter(|m| !m.is_empty()),
        saved_checkout_instrument_id: picked.map(str::to_owned),
        ..Place::default()
    };
    let back = |place: Place| req.redirect(&url::BuyCheckout { id: &id, place });
    if form.intent == "retry-wallet-balance" {
        return back(Place::after(None, &paying));
    }
    // Accept Terms of Service: Identity records it, and the page is read again after its write. An
    // answer that does not confirm the write is the page again, saying so.
    if form.intent == ACCEPT_TERMS {
        match caller.accept_terms().await {
            Ok(Some(accepted)) => return back(Place::after(Some(&accepted), &paying)),
            Ok(None) => tracing::warn!("Identity did not confirm accepting the Terms of Service"),
            Err(error) if ended(&error) => return sign_in(&req),
            Err(error) => tracing::warn!("accepting the Terms of Service failed: {error}"),
        }
        let said = req.t::<PaymentStartMsg>().terms_accept_failed().to_owned();
        let place = Place::after(None, &paying);
        let answer = Answer::Refused(StatusCode::UNPROCESSABLE_ENTITY, said);
        return render(&req, &viewer, &config, &headers, client, &id, place, answer).await;
    }
    // The cart is where the buyer goes on, whatever came of letting the stock go: a hold that was
    // not released ends by itself.
    if form.intent == "review-cart" {
        return match caller.cancel_checkout(&id).await {
            Err(error) if ended(&error) => sign_in(&req),
            answer => {
                if let Err(error) = answer {
                    tracing::warn!("the checkout's held stock was not released: {error}");
                }
                req.redirect(&url::Cart::default())
            }
        };
    }
    let saved = if viewer.actor.can(ACCOUNTS_VIEW) && text(&form.shipping_address_id).is_some_and(|id| id != MANUAL) {
        caller.checkout_addresses().await.unwrap_or_default()
    } else {
        Vec::new()
    };
    let address = form.address(&saved);
    let option = form.shipping_option().to_owned();
    let refused = |error: ApiError, place: Place| {
        let config = config.clone();
        let (req, viewer, headers, id) = (&req, &viewer, &headers, &id);
        async move {
            if ended(&error) {
                return sign_in(req);
            }
            let (message, place) = match correction(t, &error) {
                Some((message, step)) => (message, Place { edit: Some(step.key().into()), ..place }),
                None => (error.refusal().unwrap_or(t.route_request_failed()).to_owned(), place),
            };
            tracing::warn!("a checkout write was refused: {error}");
            render(req, viewer, &config, headers, client, id, place, Answer::Refused(StatusCode::UNPROCESSABLE_ENTITY, message))
                .await
        }
    };
    // The page the form was posted from, without its receipt and with how it says to pay.
    let here = Place {
        edit: route.place.edit.clone(),
        review: route.place.review.clone(),
        quote: route.place.quote.clone(),
        ..paying.clone()
    };
    match form.intent.as_str() {
        "cancel-checkout" => match caller.cancel_checkout(&id).await {
            Ok(receipt) => back(Place::after(receipt.as_ref(), &paying)),
            Err(error) => refused(error, here).await,
        },
        "refresh-checkout-preview" => {
            // A guest's contact is saved to Auth before Update totals or Pay now writes anything.
            if viewer.guest()
                && let Some(stop) = settle_contact(&caller, client, &form).await
            {
                return render(&req, &viewer, &config, &headers, client, &id, here, Answer::Contact(stop)).await;
            }
            let session = match caller.checkout_session(&id).await {
                Ok(session) => session,
                Err(error) => return refused(error, here).await,
            };
            // Checkout refuses these writes once anything was made from the review. The page read
            // again still prices the payment method chosen here.
            if committed(&session) {
                return back(Place::after(None, &paying));
            }
            let writes = async {
                let a = select_shipping_option(&caller, &session, &option).await?;
                let b = caller.select_shipping_address(&id, &address).await?;
                let c = select_authenticity_check(&caller, &session, &form).await?;
                Ok::<_, ApiError>([a, b, c])
            };
            match writes.await {
                Ok(receipts) => {
                    let preview = record_preview(&caller, &session, &option, &address).await;
                    back(Place::after(latest(receipts.into_iter().chain([preview])).as_ref(), &paying))
                }
                Err(error) => refused(error, here).await,
            }
        }
        // A guest has no saved payment method and cannot save one (`GUEST_SAVED_PAYMENT_UNAVAILABLE`).
        "confirm-checkout" if viewer.guest() && (picked.is_some() || form.save_payment_method_for_future == "true") => {
            let p: Pilot = req.t();
            let refused = Answer::Refused(StatusCode::UNPROCESSABLE_ENTITY, p.guest_saved_payment_unavailable().to_owned());
            render(&req, &viewer, &config, &headers, client, &id, here, refused).await
        }
        "confirm-checkout" => {
            if viewer.guest()
                && let Some(stop) = settle_contact(&caller, client, &form).await
            {
                return render(&req, &viewer, &config, &headers, client, &id, here, Answer::Contact(stop)).await;
            }
            let session = match caller.checkout_session(&id).await {
                Ok(session) => session,
                Err(error) => return refused(error, here).await,
            };
            if expired(&session, SystemTime::now()) {
                let message = t.recovery_checkout_handoff_expired_description().to_owned();
                return render(
                    &req,
                    &viewer,
                    &config,
                    &headers,
                    client,
                    &id,
                    here,
                    Answer::Refused(StatusCode::CONFLICT, message),
                )
                .await;
            }
            // A cancelled session is final: a confirm sent again sends nothing and shows it as it is.
            if session.cancelled_at.is_some() {
                return back(here);
            }
            // A buyer who cannot start a payment is refused before the session is written, as
            // Checkout refuses Pay now before any owner write (`checkoutPaymentStartRefusalCode`);
            // a stale or hand-sent form gets here though the page offers no Pay now.
            if needs_payment_start(&session)
                && let Some(refusal) = payment_start_refusal(&viewer.actor)
            {
                let message = match refusal {
                    PaymentStartRefusal::EmailVerification => t.payment_email_verification_required(),
                    PaymentStartRefusal::Authority => t.payment_authority_required(),
                };
                let refused = Answer::Refused(StatusCode::FORBIDDEN, message.to_owned());
                return render(&req, &viewer, &config, &headers, client, &id, here, refused).await;
            }
            // Without a script the form can show another payment method than the one its total is for:
            // it is priced first, as a review not yet ordered is.
            if settled(&session) && visible != quoted {
                return back(Place::after(None, &paying));
            }
            let committed = committed(&session);
            // A guest's confirm can still be refused for its contact after the save above, so a
            // guest's last choices go with confirm, which writes them only past its contact guard.
            let choices_go_with_confirm = viewer.guest();
            let mut receipts = Vec::new();
            if !committed && !choices_go_with_confirm {
                let writes = async {
                    let a = select_shipping_option(&caller, &session, &option).await?;
                    let b = select_authenticity_check(&caller, &session, &form).await?;
                    Ok::<_, ApiError>([a, b])
                };
                match writes.await {
                    Ok(written) => receipts.extend(written),
                    Err(error) => return refused(error, here).await,
                }
            }
            // A purchase intent has no totals to refresh first (`shouldRefreshReviewBeforeConfirm`).
            let offer = session.source_type == "offer-intent";
            let review_changed = !offer
                && (visible != quoted
                    || reviewed(&form.reviewed_shipping_option).is_some_and(|o| o != option)
                    || reviewed(&form.reviewed_shipping_address_signature).is_some_and(|s| s != signature(&address)));
            let fingerprint = reviewed(&form.marketplace_checkout_fee_quote_fingerprint).map(str::to_owned);
            let needs_quote =
                !session.source_type.is_empty() && !offer && fingerprint.is_none() && session.payment_id.is_none() && !committed;
            if (review_changed && !committed) || needs_quote {
                // Refreshing the review starts no payment, so a guest's choices are written here.
                if choices_go_with_confirm {
                    let writes = async {
                        let a = select_shipping_option(&caller, &session, &option).await?;
                        let b = select_authenticity_check(&caller, &session, &form).await?;
                        Ok::<_, ApiError>([a, b])
                    };
                    match writes.await {
                        Ok(written) => receipts.extend(written),
                        Err(error) => return refused(error, here).await,
                    }
                }
                match caller.select_shipping_address(&id, &address).await {
                    Ok(receipt) => receipts.push(receipt),
                    Err(error) => return refused(error, here).await,
                }
                receipts.push(record_preview(&caller, &session, &option, &address).await);
                return back(Place::reviewed(latest(receipts).as_ref(), &paying, needs_quote));
            }
            let instrument = picked.filter(|i| *i != NEW_METHOD).map(str::to_owned);
            // With Stripe's key set, a new card is the one the page took: Pay now without its token
            // is refused before anything is sent, as is a token that is not one.
            let token = confirmation_token(form.confirmation_token_id.trim()).map(str::to_owned);
            let new_card = card_key(&config).is_some()
                && !session.source_type.is_empty()
                && !offer
                && quoted == "card"
                && instrument.is_none()
                && session.payment_id.is_none()
                && !fingerprint.as_deref().is_some_and(|f| f.ends_with("|0.00"));
            if (new_card || reviewed(&form.confirmation_token_id).is_some()) && token.is_none() {
                let refused = Answer::Refused(StatusCode::UNPROCESSABLE_ENTITY, t.route_payment_details_required().to_owned());
                return render(&req, &viewer, &config, &headers, client, &id, here, refused).await;
            }
            let body = ConfirmBody {
                requested_balance_credit_amount: reviewed(&form.requested_balance_credit_amount).map(str::to_owned),
                payment_method_category: quoted.clone(),
                marketplace_checkout_fee_quote_fingerprint: fingerprint,
                confirmation_token_id: token.clone(),
                save_payment_method_for_future: form.save_payment_method_for_future == "true" && instrument.is_none(),
                saved_checkout_instrument_id: instrument,
                fulfillment_preview_revision: reviewed(&form.fulfillment_preview_revision).map(str::to_owned),
                acknowledged_material_changes: form.acknowledged_material_changes == "true",
                shipping_address: address,
                shipping_option: (choices_go_with_confirm && !committed && !offer).then(|| option.clone()),
                authenticity_check_opt_in: (choices_go_with_confirm && !committed && !offer).then(|| AuthenticityChoice {
                    selected: form.opted_in(),
                    quote_fingerprint: form.quote().map(str::to_owned),
                }),
            };
            let (confirmed, started, short) = match caller.confirm_checkout(&id, &body, client).await {
                Ok(confirmed) => (Ok(confirmed), None, Vec::new()),
                Err(ConfirmRefusal { error, started, short }) => (Err(error), started, short),
            };
            match confirmed {
                Ok((confirmed, receipt)) => {
                    receipts.push(receipt);
                    match (confirmed.offer_id, confirmed.payment_id) {
                        (Some(offer), _) => req.redirect(&submitted_offer(&offer, latest(receipts).as_ref())),
                        // A card the page took: the issuer's authentication when it asks for one,
                        // else the payment's page, read after the write.
                        (None, Some(payment)) if token.is_some() => {
                            let asked = confirmed.payment_authentication_url.as_deref();
                            let followed = asked.and_then(authentication);
                            if asked.is_some() && followed.is_none() {
                                tracing::warn!(
                                    "Pay now's payment asked for authentication at an address other than Stripe's hosted check; showing the payment's page instead"
                                );
                            }
                            match followed {
                                Some(to) => req.redirect(&to),
                                None => to_payment(&req, viewer.guest(), &payment, latest(receipts).as_ref().map(Receipt::param)),
                            }
                        }
                        // The page drew this for the saved method it showed; without a script the
                        // form can send a new one instead, which still has its details to enter.
                        (None, Some(_))
                            if form.accelerated_saved_payment == "true" && body.saved_checkout_instrument_id.is_some() =>
                        {
                            let place = ConfirmationPlace { after_write: latest(receipts).as_ref().map(Receipt::param) };
                            req.redirect(&url::BuyConfirmation { id: &id, place })
                        }
                        (None, Some(_)) => back(Place::after(latest(receipts).as_ref(), &paying)),
                        (None, None) => {
                            tracing::warn!("Pay now answered without a payment or an offer");
                            render(
                                &req,
                                &viewer,
                                &config,
                                &headers,
                                client,
                                &id,
                                here,
                                Answer::Refused(StatusCode::BAD_GATEWAY, t.route_request_failed().to_owned()),
                            )
                            .await
                        }
                    }
                }
                // Payments asked for a new quote, or the payment is still starting: the page again,
                // read after what was written (marketplace's refresh paths). Each is read after the
                // writes Confirm made when its refusal names them (a guest's choices go with
                // Confirm), else after the page's own writes; a payment still starting waits for
                // the order (`paymentStartRefreshPath`).
                Err(error)
                    if error.status() == Some(StatusCode::CONFLICT)
                        && matches!(error.code(), Some("payment_quote_required" | "fee_quote_stale")) =>
                {
                    back(Place::reviewed(started.or_else(|| latest(receipts)).as_ref(), &paying, true))
                }
                Err(error) if error.status() == Some(StatusCode::CONFLICT) && error.code() == Some("payment_start_pending") => {
                    back(Place::reviewed(started.or_else(|| latest(receipts)).as_ref(), &paying, false))
                }
                // A seller no longer has enough stock, so nothing was ordered: the page again,
                // naming the items, with the way to fix them in place of Pay now.
                Err(error)
                    if error.status() == Some(StatusCode::CONFLICT)
                        && error.code() == Some("checkout_reservation_unavailable") =>
                {
                    render(&req, &viewer, &config, &headers, client, &id, here, Answer::Short(short)).await
                }
                // Checkout refuses Pay now before any order for a buyer who cannot start a payment:
                // the page again with its words, and Verify your email where Auth withheld it
                // (`isPaymentStartRefused`).
                Err(error)
                    if error.status() == Some(StatusCode::FORBIDDEN)
                        && matches!(error.code(), Some("email_verification_required" | "authorization_forbidden")) =>
                {
                    let message = error.refusal().unwrap_or(t.route_request_failed()).to_owned();
                    render(&req, &viewer, &config, &headers, client, &id, here, Answer::Refused(StatusCode::FORBIDDEN, message))
                        .await
                }
                // Checkout orders and pays for a guest only once Auth holds its contact: the page
                // again, which reads the contact and asks for it.
                Err(error) if error.status() == Some(StatusCode::CONFLICT) && error.code() == Some("guest_contact_required") => {
                    let refused = Answer::Refused(StatusCode::CONFLICT, t.guest_contact_required().to_owned());
                    render(&req, &viewer, &config, &headers, client, &id, here, refused).await
                }
                // The session already started with other order or payment details: nothing new was
                // sent, and the page shows it as it is now.
                Err(error)
                    if error.status() == Some(StatusCode::CONFLICT) && error.code() == Some("checkout_confirmation_changed") =>
                {
                    let changed = Answer::Refused(StatusCode::CONFLICT, t.route_confirmation_changed().to_owned());
                    render(&req, &viewer, &config, &headers, client, &id, here, changed).await
                }
                // A card the page took may have been charged though the answer was lost or Payments
                // could not tell: Payments' record of the session's payment decides, and anything
                // but a recorded payment holds Pay now back (the action's `payment_start_ambiguous`).
                Err(error)
                    if token.is_some()
                        && (crate::checkout_entry::possible_send_loss(&error)
                            || error.code() == Some("payment_start_ambiguous")) =>
                {
                    tracing::warn!("Pay now with a new card may have started a payment, so Payments is asked: {error}");
                    match caller.checkout_payment_start(&id).await {
                        Ok(PaymentStart::Recorded { payment_id }) => to_payment(&req, viewer.guest(), &payment_id, None),
                        _ => render(&req, &viewer, &config, &headers, client, &id, here, Answer::Ambiguous).await,
                    }
                }
                // Pay now may have reached Checkout: it is never sent again. One read decides; a
                // started payment or a submitted offer is its first result, anything else stays
                // ambiguous (`settleConfirmAfterPossibleSendLoss`).
                Err(error) if crate::checkout_entry::possible_send_loss(&error) => {
                    tracing::warn!("Pay now may not have arrived, so the session is read once: {error}");
                    match caller.checkout_session(&id).await {
                        Ok(read) if read.submitted_offer_id.is_some() => {
                            let offer = read.submitted_offer_id.unwrap_or_default();
                            req.redirect(&submitted_offer(&offer, latest(receipts).as_ref()))
                        }
                        Ok(read) if read.payment_id.is_some() => back(Place::after(latest(receipts).as_ref(), &paying)),
                        _ => render(&req, &viewer, &config, &headers, client, &id, here, Answer::Ambiguous).await,
                    }
                }
                Err(error) => refused(error, here).await,
            }
        }
        _ => back(here),
    }
}

/// Writes the shipping option, except for a purchase intent: an accepted offer always ships standard.
async fn select_shipping_option(
    caller: &crate::api::Caller<'_>,
    session: &CheckoutSession,
    option: &str,
) -> Result<Option<Receipt>, ApiError> {
    if session.source_type == "offer-intent" {
        return Ok(None);
    }
    caller.select_shipping_option(&session.session_id, option).await
}

/// Writes the authenticity check choice, except for a purchase intent, which Checkout refuses it
/// for; marketplace's action skips it for one too (chase-sets/chase-sets#10821).
async fn select_authenticity_check(
    caller: &crate::api::Caller<'_>,
    session: &CheckoutSession,
    form: &CheckoutForm,
) -> Result<Option<Receipt>, ApiError> {
    if session.source_type == "offer-intent" {
        return Ok(None);
    }
    caller.select_authenticity_check(&session.session_id, form.opted_in(), form.quote()).await
}

/// Records the preview the buyer reviewed (`recordReviewedFulfillmentPreview`), for a session
/// that makes orders; a failure only means no receipt.
async fn record_preview(
    caller: &crate::api::Caller<'_>,
    session: &CheckoutSession,
    option: &str,
    address: &SessionAddress,
) -> Option<Receipt> {
    if session.source_type == "offer-intent" {
        return None;
    }
    caller.record_fulfillment_preview(&session.session_id, option, address).await.unwrap_or_else(|error| {
        tracing::warn!("the reviewed fulfillment preview was not recorded: {error}");
        None
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{AuthenticityOffer, FeeQuote, PostageRequirements, PreviewLine, PreviewTotals, SellerGroup};

    #[test]
    fn pay_now_follows_only_stripes_hosted_check() {
        let hosted = "https://hooks.stripe.com/3d_secure_2/hosted?merchant=acct_1&payment_intent=pi_1";
        assert_eq!(authentication(hosted).map(|uri| uri.to_string()).as_deref(), Some(hosted));
        for refused in [
            "http://hooks.stripe.com/3d_secure_2/hosted",
            "https://hooks.stripe.com.example/3d_secure_2/hosted",
            "https://acs.issuer.example/challenge",
            "https://user@hooks.stripe.com/3d_secure_2/hosted",
            "https://hooks.stripe.com:8443/3d_secure_2/hosted",
            "/checkout/payments/pay_1",
        ] {
            assert!(authentication(refused).is_none(), "{refused}");
        }
    }

    fn session() -> CheckoutSession {
        CheckoutSession {
            session_id: "chk_1".into(),
            source_type: "buy-now".into(),
            shipping_option: Some("standard".into()),
            lines: vec![crate::api::SessionLine { quantity: 1, item_title: "Lugia".into(), ..Default::default() }],
            fulfillment_preview_snapshot: Some(FulfillmentPreview {
                revision: Some("r1".into()),
                totals: PreviewTotals { total_amount: Some("620.00".into()), ..Default::default() },
                seller_groups: vec![SellerGroup {
                    lines: vec![PreviewLine { line_key: "l1".into(), ..Default::default() }],
                    ..Default::default()
                }],
                ready_line_keys: vec!["l1".into()],
                authenticity_check_offer: Some(AuthenticityOffer {
                    eligible: true,
                    fee_amount: "20.40".into(),
                    quote_fingerprint: "q".into(),
                }),
                ..Default::default()
            }),
            fulfillment_preview_revision: Some("r1".into()),
            ..Default::default()
        }
    }

    fn home() -> SavedAddress {
        SavedAddress {
            shipping_address_id: "adr_home".into(),
            label: "Home".into(),
            recipient_name: "Demo Collector".into(),
            line1: "42 Binder Lane".into(),
            city: "Evanston".into(),
            state: "IL".into(),
            postal_code: "60201".into(),
            country: "US".into(),
            email: Some("collector@chasesets.test".into()),
            is_default: true,
            ..Default::default()
        }
    }

    fn quote(method: &str, total: &str) -> FeeQuote {
        FeeQuote {
            payment_method_category: method.into(),
            total_amount: total.into(),
            quote_fingerprint: format!("fp-{method}"),
            ..Default::default()
        }
    }

    fn reads(addresses: Vec<SavedAddress>, payment: bool) -> Reads {
        Reads {
            session: session(),
            wallet: WalletRead::NotAsked,
            wallet_pending: false,
            addresses,
            instruments: Vec::new(),
            payment: payment.then(|| PaymentPreview {
                marketplace_checkout_fee: quote("card", "638.83"),
                payment_method_quotes: vec![quote("card", "638.83"), quote("bank-account", "623.12")],
                ..Default::default()
            }),
            recorded_payment: None,
            can_save_payment: true,
            guest: false,
            contact: None,
            account_email: None,
            expired: false,
        }
    }

    /// A guest's reads with the contact Auth answered, the session carrying a typed email.
    fn guest(contact: GuestContact) -> Screen {
        let mut reads = reads(vec![home()], true);
        reads.session.shipping_address = Some(from_saved(&home()));
        reads.guest = true;
        reads.contact = Some(contact);
        Screen::new(reads, Place::default(), None)
    }

    #[test]
    fn only_auths_answer_makes_a_guests_contact_ready() {
        let unbound = guest(GuestContact::Unbound);
        assert!(!unbound.steps.contact && unbound.steps.show_contact, "a shipping email alone is not a saved contact");
        assert!(!unbound.contact_unavailable());

        let bound = guest(GuestContact::Bound { email: "guest@example.test".into(), name: "Guest Buyer".into() });
        assert!(bound.steps.contact && !bound.steps.show_contact);
        assert_eq!(bound.bound_contact(), Some(("guest@example.test", "Guest Buyer")));
        assert_eq!(bound.contact_email(), "guest@example.test");
        assert!(bound.steps.guest_delivery && bound.steps.guest_shipping, "the address is given and quoted");
        assert!(bound.steps.show_delivery && !bound.steps.delivery, "and its form stays open");

        let unavailable = guest(GuestContact::Unavailable);
        assert!(!unavailable.steps.contact && unavailable.contact_unavailable());

        let mut offer = reads(Vec::new(), false);
        offer.session.source_type = "offer-intent".into();
        offer.guest = true;
        offer.contact = Some(GuestContact::Unavailable);
        assert_eq!(Screen::new(offer, Place::default(), None).guest_contact, None, "an offer has no guest contact");
    }

    #[test]
    fn a_saved_address_fills_the_steps_and_the_quote_sets_the_total_and_methods() {
        let screen = Screen::new(reads(vec![home()], true), Place::default(), None);
        assert!(screen.steps.contact && screen.steps.delivery && screen.steps.shipping);
        assert!(!screen.steps.show_contact && !screen.steps.show_delivery && !screen.steps.show_shipping);
        assert!(screen.steps.show_payment, "no saved method: the payment step shows");
        assert_eq!(screen.address.shipping_address_id.as_deref(), Some("adr_home"));
        assert_eq!(screen.quoted_total(), Some("638.83"));
        assert_eq!(screen.methods, ["card", "bank-account"]);
        assert!(screen.can_confirm && !screen.needs_quote);
        assert_eq!(screen.authenticity(), (true, false));
        assert_eq!(screen.notice, None, "the saved rows say it, so no notice");
    }

    #[test]
    fn an_offer_starts_from_the_saved_address_and_a_buyer_without_one_types_it() {
        let offer = |addresses: Vec<SavedAddress>, email: Option<&str>| {
            let mut reads = reads(addresses, false);
            reads.session.source_type = "offer-intent".into();
            reads.session.fulfillment_preview_snapshot = None;
            reads.account_email = email.map(str::to_owned);
            Screen::new(reads, Place::default(), None)
        };
        let saved = offer(vec![home()], None);
        assert_eq!(saved.address.shipping_address_id.as_deref(), Some("adr_home"));
        assert!(saved.steps.contact && saved.steps.delivery && !saved.steps.show_contact && !saved.steps.show_delivery);
        assert!(!saved.steps.shipping && !saved.steps.show_shipping && !saved.steps.payment && !saved.steps.show_payment);
        assert!(saved.can_confirm && saved.notice.is_none());

        let new = offer(Vec::new(), Some("collector@chasesets.test"));
        assert!(new.steps.show_delivery && !new.steps.delivery);
        assert_eq!(new.contact_email(), "collector@chasesets.test", "nobody types an email Chase Sets already has");
    }

    #[test]
    fn without_a_quote_the_page_asks_to_update_totals_and_a_new_buyer_sees_every_form() {
        let screen = Screen::new(reads(Vec::new(), false), Place::default(), None);
        assert!(screen.needs_quote);
        assert_eq!(screen.preview.as_ref().unwrap().totals.total_amount.as_deref(), Some("620.00"));
        assert_eq!(screen.quoted_total(), None, "the fulfillment preview is not the payable total");
        assert!(deferred_card(&screen, "test").is_none());
        assert!(screen.steps.show_contact && screen.steps.show_delivery && !screen.steps.show_shipping);
        assert_eq!(screen.address.country, "US");
    }

    #[test]
    fn card_entry_uses_only_the_processor_amount_after_wallet_credit() {
        let mut buyer = reads(vec![home()], true);
        let payment = buyer.payment.as_mut().unwrap();
        payment.currency_code = "usd".into();
        payment.wallet_credit.applied_amount = "25.00".into();
        payment.marketplace_checkout_fee.processor_amount = "613.83".into();
        let screen = Screen::new(buyer, Place::default(), None);
        assert_eq!(screen.quoted_total(), Some("638.83"));
        let card = deferred_card(&screen, "test").unwrap();
        assert_eq!(card.amount, 61_383);
        assert_eq!(card.quote, "chk_1:fp-card");
    }

    #[test]
    fn the_address_asks_for_a_step_and_a_method_and_says_what_the_last_write_did() {
        let place = Place {
            edit: Some("delivery".into()),
            payment_method_category: Some("bank-account".into()),
            review: Some("updated".into()),
            ..Place::default()
        };
        let screen = Screen::new(reads(vec![home()], true), place, None);
        assert!(screen.steps.show_delivery);
        assert_eq!(screen.method, "bank-account");
        assert_eq!(screen.notice, Some(Notice::ReviewUpdated));
        let place = Place { payment_method_category: Some("cash".into()), ..Place::default() };
        assert_eq!(Screen::new(reads(vec![home()], true), place, None).method, "card");
    }

    #[test]
    fn the_delivery_estimate_covers_every_seller() {
        let group = |earliest: &str, latest: &str, packages, signature_required| SellerGroup {
            delivery_estimate: DeliveryEstimate {
                earliest_date: earliest.into(),
                latest_date: latest.into(),
                package_count: packages,
            },
            postage_requirements: PostageRequirements { signature_required },
            ..Default::default()
        };
        let mut r = reads(vec![home()], true);
        let preview = r.session.fulfillment_preview_snapshot.as_mut().unwrap();
        preview.seller_groups = vec![
            group("2026-11-04", "2026-11-09", 1, false),
            group("2026-11-02", "2026-11-06", 2, true),
            group("", "", 0, false),
        ];
        let screen = Screen::new(r, Place::default(), None);
        assert_eq!(
            screen.arrival(),
            Some(Arrival { earliest: "2026-11-02", latest: "2026-11-09", packages: 3, signature: true })
        );
    }

    #[test]
    fn unavailable_lines_block_pay_now_and_a_changed_preview_says_so() {
        let mut r = reads(vec![home()], true);
        if let Some(p) = r.session.fulfillment_preview_snapshot.as_mut() {
            p.unavailable_line_keys = vec!["l2".into()];
        }
        let screen = Screen::new(r, Place::default(), None);
        assert!(!screen.can_confirm);
        assert_eq!(screen.notice, Some(Notice::CartReview(1)));
        let mut r = reads(vec![home()], true);
        if let Some(p) = r.session.fulfillment_preview_snapshot.as_mut() {
            p.revision = Some("r2".into());
        }
        let screen = Screen::new(r, Place::default(), None);
        assert!(screen.confirm_acknowledged);
        assert_eq!(screen.notice, Some(Notice::FulfillmentChanged(None)));
    }

    #[test]
    fn a_picked_saved_address_is_sent_as_saved_and_a_typed_one_as_typed() {
        let form =
            CheckoutForm { shipping_address_id: "adr_home".into(), shipping_name: "Someone Else".into(), ..Default::default() };
        let sent = form.address(&[home()]);
        assert_eq!(sent.name, "Demo Collector");
        assert_eq!(sent.shipping_address_id.as_deref(), Some("adr_home"));
        let form = CheckoutForm {
            shipping_address_id: MANUAL.into(),
            shipping_name: " Ada ".into(),
            shipping_line1: "1 Main".into(),
            shipping_city: "Chicago".into(),
            shipping_state: "il".into(),
            shipping_postal_code: "60601".into(),
            ..Default::default()
        };
        let sent = form.address(&[home()]);
        assert_eq!((sent.name.as_str(), sent.state.as_str(), sent.country.as_str()), ("Ada", "IL", "US"));
        assert!(complete(&sent) && sent.shipping_address_id.is_none());
        assert_eq!(signature(&sent), signature(&SessionAddress { state: "il".into(), ..sent.clone() }));
    }

    #[test]
    fn a_saved_address_typed_over_is_the_address_typed() {
        let drawn = from_saved(&home());
        // The form as the page drew it: the saved address picked and its fields filled in.
        let form = || CheckoutForm {
            shipping_address_id: "adr_home".into(),
            shipping_drawn_address_id: "adr_home".into(),
            reviewed_shipping_address_signature: signature(&drawn),
            shipping_name: drawn.name.clone(),
            shipping_company: drawn.company.clone().unwrap_or_default(),
            shipping_line1: drawn.line1.clone(),
            shipping_line2: drawn.line2.clone().unwrap_or_default(),
            shipping_city: drawn.city.clone(),
            shipping_state: drawn.state.clone(),
            shipping_postal_code: drawn.postal_code.clone(),
            shipping_country: "US".into(),
            shipping_phone: drawn.phone.clone().unwrap_or_default(),
            ..Default::default()
        };
        let id = |form: CheckoutForm| form.address(&[home()]).shipping_address_id;
        // Left alone, or with only the email changed, it is the saved one.
        assert_eq!(id(form()).as_deref(), Some("adr_home"));
        let mailed = CheckoutForm { shipping_email: "other@example.test".into(), ..form() };
        assert_eq!(id(mailed).as_deref(), Some("adr_home"));
        // The page draws one country, so another country saved is not a change the buyer made.
        let abroad = from_saved(&SavedAddress { country: "CA".into(), ..home() });
        let abroad = CheckoutForm { reviewed_shipping_address_signature: signature(&abroad), ..form() };
        assert_eq!(id(abroad).as_deref(), Some("adr_home"));
        let typed = CheckoutForm { shipping_line2: "Unit 9".into(), ..form() }.address(&[home()]);
        assert_eq!((typed.shipping_address_id.as_deref(), typed.line2.as_deref()), (None, Some("Unit 9")));
        assert_eq!(typed.line1, "42 Binder Lane");
        // Another saved address picked is that one, though the fields still show the first.
        let work = SavedAddress { shipping_address_id: "adr_work".into(), line1: "1 Office Park".into(), ..home() };
        let picked = CheckoutForm { shipping_address_id: "adr_work".into(), ..form() }.address(&[home(), work]);
        assert_eq!((picked.shipping_address_id.as_deref(), picked.line1.as_str()), (Some("adr_work"), "1 Office Park"));
        // A page opened before this field existed sends the saved one, as it did.
        let old = CheckoutForm { shipping_drawn_address_id: String::new(), shipping_line2: "Unit 9".into(), ..form() };
        assert_eq!(id(old).as_deref(), Some("adr_home"));
    }

    #[test]
    fn a_saved_address_without_an_email_takes_the_contacts() {
        let quiet = || SavedAddress { email: None, ..home() };
        let picked = |email: &str| CheckoutForm {
            shipping_address_id: "adr_home".into(),
            shipping_email: email.into(),
            ..Default::default()
        };
        let sent = picked(" typed@example.test ").address(&[quiet()]);
        assert_eq!(sent.email.as_deref(), Some("typed@example.test"));
        assert_eq!((sent.shipping_address_id.as_deref(), sent.line1.as_str()), (Some("adr_home"), "42 Binder Lane"));
        // The email the page shows is the one sent, over the address's own; without one, its own.
        assert_eq!(picked("typed@example.test").address(&[home()]).email.as_deref(), Some("typed@example.test"));
        assert_eq!(picked(" ").address(&[home()]).email.as_deref(), Some("collector@chasesets.test"));

        // The page asks for an email only when the account's is not known either.
        let asked = Screen::new(reads(vec![quiet()], true), Place::default(), None);
        assert!(!asked.steps.contact && asked.steps.show_contact);
        let known = Reads { account_email: Some("mine@example.test".into()), ..reads(vec![quiet()], true) };
        let known = Screen::new(known, Place::default(), None);
        assert!(known.steps.contact && !known.steps.show_contact);
        assert_eq!(known.contact_email(), "mine@example.test");
        // What the page posts back is what it was reviewed with, so Pay now does not ask twice.
        assert_eq!(signature(&picked(known.contact_email()).address(&[quiet()])), signature(&known.address));
        // An address with its own email keeps it.
        let own = Reads { account_email: Some("mine@example.test".into()), ..reads(vec![home()], true) };
        assert_eq!(Screen::new(own, Place::default(), None).contact_email(), "collector@chasesets.test");
    }

    #[test]
    fn a_handoff_past_its_time_without_orders_is_expired() {
        let mut s = session();
        s.handoff_expires_at = Some("2026-01-01T00:00:00Z".into());
        assert!(expired(&s, SystemTime::now()));
        s.order_ids = vec!["ord_1".into()];
        assert!(!expired(&s, SystemTime::now()));
    }
}
