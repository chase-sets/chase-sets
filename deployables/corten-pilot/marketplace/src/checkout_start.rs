//! Checkout start (`/checkout/buy/readiness`): where a checkout begins for one listing (Buy now), an
//! offer (a purchase intent) or the cart.
//!
//! The address names the entry (`sourceFromUrl`), and it is the one checkout starts from; a form's
//! fields are read only when the address names none. The page shows the entry and the checkout's
//! summary, and Continue to checkout for someone signed in or a guest checkout already running; a
//! visitor sees Continue as a guest and Sign in (for an offer, Sign in and Create an account).
//! Continue posts to the page's own address:
//!
//! 1. Signed in, or a guest checkout running: the guest cart the browser carries is moved into the
//!    account's (best effort), the session starts (the cart's from a fresh readiness snapshot), and
//!    the buyer goes to the checkout. A guest checkout whose guest access no longer matches gets one
//!    fresh guest identity, handed the same form as in 2. An offer needs an account, so a guest
//!    checkout is asked to sign in, as a visitor is.
//! 2. A visitor: an offer needs an account; an empty guest cart is the page saying so; otherwise
//!    Auth starts a contact-less guest checkout and the answer writes nothing more: a 307 to the
//!    same address with `guestEntry=1`, carrying only the guest's token
//!    (`chase_sets_guest_checkout`) (`startGuestCheckoutEntry`). The browser sends the same form
//!    again, which presents the guest and starts the session as 1. A lost 307 leaves no session;
//!    a followed form whose guest is not there (the cookie refused or expired) says the guest's
//!    access expired and starts no second guest, and a followed form never recovers again.
//!
//! A refusal is the page with marketplace's recovery for it (`checkoutRecoveryForError`). The
//! item and listing pages' Buy and the cart's Check out for a guest or a visitor are this Continue
//! (`buy_as_guest`, `cart_as_guest`), whose 307 goes back to their own address. Each goes on to
//! the pilot's checkout page, which a guest checkout's session reads too.
use std::collections::BTreeMap;

use corten::{
    ClientIp,
    http::{HeaderMap, StatusCode, Uri},
    prelude::*,
    security::cookie,
};
use platform::{api::segment, receipt::Receipt};
use serde_json::{Value, json};

use crate::{
    api::{ApiError, Caller as ApiCaller, Checkout as _, CheckoutStart as _, Decisions, Entry, GuestCheckout, Started},
    app::{Shared, read_failed, sign_in_back_to, url},
    auth::{Session, Viewer},
    cart::{ANONYMOUS_CART_COOKIE, anonymous_cart},
    checkout_entry::{self, Opened},
    items::Raw,
    listing_new::first,
    printing,
    sign_in::GUEST_CHECKOUT_COOKIE,
    text::{CheckoutMsg, Pilot},
    views::{self, Layout},
};

/// The page's address.
pub const PATH: &str = "/checkout/buy/readiness";

/// How long the browser keeps a guest checkout's token when Auth does not say (`ONE_DAY_SECONDS`).
const GUEST_DEFAULT_SECONDS: i64 = 24 * 60 * 60;

/// Name to first value, from an address or a form.
pub type Pairs = BTreeMap<String, String>;

/// An address's query as name to first value (`URLSearchParams.get`).
pub fn query_pairs(query: Option<&str>) -> Pairs {
    let decode = |text: &str| {
        let text = text.replace('+', " ");
        percent_encoding::percent_decode_str(&text).decode_utf8_lossy().into_owned()
    };
    let mut pairs = Pairs::new();
    for part in query.unwrap_or_default().split('&').filter(|p| !p.is_empty()) {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        pairs.entry(decode(key)).or_insert_with(|| decode(value));
    }
    pairs
}

fn form_pairs(raw: &Raw) -> Pairs {
    raw.keys().map(|key| (key.clone(), first(raw, key))).collect()
}

/// What a checkout starts from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    BuyNow,
    OfferIntent,
}

/// A listing or an offer the checkout starts from (`CheckoutStartSource`), as its address or form
/// named it.
#[derive(Clone, Debug)]
pub struct Source {
    pub kind: Kind,
    pairs: Pairs,
    /// The card's printing, for the page to show: read from Discovery by the entry's catalog item,
    /// never taken from the address, and not sent to Checkout.
    pub card_variant: Option<String>,
}

impl printing::Row for Source {
    fn item(&self) -> &str {
        self.text("catalogItemId")
    }
    fn printing(&mut self) -> &mut Option<String> {
        &mut self.card_variant
    }
}

impl Source {
    /// The entry `pairs` name (`source` is `buy-now` or `offer-intent`); `None` is the cart.
    pub fn read(pairs: &Pairs) -> Option<Source> {
        let kind = match pairs.get("source").map(String::as_str) {
            Some("buy-now") => Kind::BuyNow,
            Some("offer-intent") => Kind::OfferIntent,
            _ => return None,
        };
        Some(Source { kind, pairs: pairs.clone(), card_variant: None })
    }

    /// The entry's fields, for Continue's form to send again.
    pub fn fields(&self) -> impl Iterator<Item = (&str, &str)> {
        self.pairs.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }

    fn text(&self, key: &str) -> &str {
        self.pairs.get(key).map_or("", String::as_str)
    }

    /// A value, `None` when empty (`|| null`).
    fn some(&self, key: &str) -> Option<&str> {
        Some(self.text(key)).filter(|v| !v.is_empty())
    }

    /// The first of `keys` that is there at all (`??`).
    fn either(&self, keys: &[&str]) -> &str {
        keys.iter().find_map(|k| self.pairs.get(*k)).map_or("", String::as_str)
    }

    pub fn title(&self) -> &str {
        self.text("itemTitle")
    }

    pub fn subtitle(&self) -> Option<&str> {
        self.some("itemSubtitle").or_else(|| self.some("productSummary"))
    }

    /// `parseQuantity`: a positive number, else 1.
    pub fn quantity(&self) -> f64 {
        let text = match self.kind {
            Kind::OfferIntent => self.either(&["quantity", "quantityRequested"]),
            Kind::BuyNow => self.text("quantity"),
        };
        let text = if text.trim().is_empty() { "1" } else { text.trim() };
        text.parse::<f64>().ok().filter(|q| q.is_finite() && *q > 0.0).unwrap_or(1.0)
    }

    /// The price and its currency: the offer's, or the listing's when the address names one.
    pub fn price(&self) -> Option<(&str, &str)> {
        match self.kind {
            Kind::OfferIntent => Some((
                self.either(&["offerPriceAmount", "priceAmount"]),
                self.either(&["offerPriceCurrencyCode", "priceCurrencyCode"]),
            )),
            Kind::BuyNow => self.some("priceAmount").zip(self.some("priceCurrencyCode")),
        }
    }

    /// The listing's seller; an offer's seller is not known yet.
    pub fn seller(&self) -> Option<&str> {
        (self.kind == Kind::BuyNow).then(|| self.some("sellerName")).flatten()
    }

    /// `parseSelectedOptions`: the `{dimensionId, optionId}` pairs, else none.
    fn options(&self) -> Value {
        let parsed: Value =
            serde_json::from_str(if self.text("selectedOptions").is_empty() { "[]" } else { self.text("selectedOptions") })
                .unwrap_or(Value::Null);
        let as_text = |v: &Value| match v {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        let items = parsed.as_array().map_or(&[][..], Vec::as_slice);
        Value::Array(
            items
                .iter()
                .filter(|s| s.get("dimensionId").is_some() && s.get("optionId").is_some())
                .map(|s| json!({ "dimensionId": as_text(&s["dimensionId"]), "optionId": as_text(&s["optionId"]) }))
                .collect(),
        )
    }

    fn quantity_json(&self) -> Value {
        let q = self.quantity();
        if q.fract() == 0.0 && q < 9.0e15 { json!(q as u64) } else { json!(q) }
    }

    /// The session's `source`, as the Checkout API takes it.
    pub fn session(&self) -> Value {
        let or_null = |v: Option<&str>| v.map_or(Value::Null, |v| json!(v));
        match self.kind {
            Kind::OfferIntent => json!({
                "type": "offer-intent",
                "catalogItemId": self.text("catalogItemId"),
                "productId": self.text("productId"),
                "itemTitle": self.text("itemTitle"),
                "itemSubtitle": or_null(self.some("itemSubtitle")),
                "selectedOptions": self.options(),
                "productSummary": or_null(self.some("productSummary")),
                "offerPriceAmount": self.either(&["offerPriceAmount", "priceAmount"]),
                "offerPriceCurrencyCode": self.either(&["offerPriceCurrencyCode", "priceCurrencyCode"]),
                "quantity": self.quantity_json(),
            }),
            Kind::BuyNow => json!({
                "type": "buy-now",
                "listingId": self.text("listingId"),
                "fulfillmentMode": if self.text("fulfillmentMode") == "locked-listing" { "locked-listing" } else { "optimize" },
                "lockedListingId": or_null(self.some("lockedListingId")),
                "catalogItemId": self.text("catalogItemId"),
                "productId": self.text("productId"),
                "itemTitle": self.text("itemTitle"),
                "itemSubtitle": or_null(self.some("itemSubtitle")),
                "selectedOptions": self.options(),
                "productSummary": or_null(self.some("productSummary")),
                "quantity": self.quantity_json(),
                "priceAmount": or_null(self.some("priceAmount")),
                "priceCurrencyCode": or_null(self.some("priceCurrencyCode")),
                "sellerName": or_null(self.some("sellerName")),
                "availability": or_null(self.some("availability")),
                "fulfillment": or_null(self.some("fulfillment")),
            }),
        }
    }
}

/// Who is starting: an account, a guest checkout already running, or a visitor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Who {
    Account,
    Guest,
    Visitor,
}

fn who(session: Option<&Session>) -> Result<(Who, Option<&Viewer>), corten::Error> {
    match session {
        Some(Session::Account(viewer)) if viewer.guest() => Ok((Who::Guest, Some(viewer))),
        Some(Session::Account(viewer)) => Ok((Who::Account, Some(viewer))),
        Some(Session::Unavailable) => Err(corten::Error::status(StatusCode::BAD_GATEWAY)),
        None => Ok((Who::Visitor, None)),
    }
}

/// Why a checkout did not start, as marketplace's recovery names it (`CheckoutRecoveryKind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recovery {
    AccessRequired,
    /// The entry's key was already used with other details, or the page's key is not one; nothing
    /// was started.
    AttemptChanged,
    CartEmpty,
    /// The cart does not fit in one checkout; it has to be split.
    CartTooLarge,
    Closed,
    /// Checkout failed or did not answer; starting again is safe, since a session orders nothing.
    NotStarted,
    /// Too many guest checkouts were started from the visitor's address.
    TooMany,
    Preparing,
    GuestExpired,
    Validation,
    NotFound,
    WrongAccount,
}

impl Recovery {
    /// `checkoutRecoveryForError`.
    fn of(error: &ApiError, who: Who) -> Option<Recovery> {
        let code = error.code().unwrap_or_default();
        let Some(status) = error.status() else { return Some(Recovery::NotStarted) };
        Some(match status.as_u16() {
            401 if who == Who::Visitor => Recovery::AccessRequired,
            401 => Recovery::GuestExpired,
            403 => match who {
                Who::Guest => Recovery::GuestExpired,
                Who::Visitor => Recovery::AccessRequired,
                Who::Account => Recovery::WrongAccount,
            },
            404 => Recovery::NotFound,
            409 if code == "checkout_attempt_conflict" => Recovery::AttemptChanged,
            429 => Recovery::TooMany,
            503 if code == "checkout_closed" => Recovery::Closed,
            503 if code == "projection_freshness_timeout" => Recovery::Preparing,
            500..=599 => Recovery::NotStarted,
            400 if code == "cart_empty" => Recovery::CartEmpty,
            400 if code == "cart_too_large" => Recovery::CartTooLarge,
            400 if matches!(
                code,
                "readiness_snapshot_stale" | "split_group_handoff_stale" | "unresolved_fulfillment" | "validation_failed"
            ) =>
            {
                Recovery::Validation
            }
            _ => return None,
        })
    }

    /// The page's status with it (`CheckoutRecovery.status`; a refused form's 400 is a 422).
    fn status(self) -> StatusCode {
        match self {
            Recovery::AccessRequired | Recovery::GuestExpired => StatusCode::UNAUTHORIZED,
            Recovery::CartEmpty | Recovery::CartTooLarge | Recovery::Validation => StatusCode::UNPROCESSABLE_ENTITY,
            Recovery::Closed => StatusCode::SERVICE_UNAVAILABLE,
            Recovery::NotStarted => StatusCode::BAD_GATEWAY,
            Recovery::TooMany => StatusCode::TOO_MANY_REQUESTS,
            Recovery::Preparing => StatusCode::ACCEPTED,
            Recovery::NotFound => StatusCode::NOT_FOUND,
            Recovery::AttemptChanged => StatusCode::CONFLICT,
            Recovery::WrongAccount => StatusCode::FORBIDDEN,
        }
    }
}

/// What the cart, the item or the listing says when a checkout started from it got no usable answer.
/// The buyer may press the button again: a session orders nothing.
pub fn not_started(req: &Req, error: &ApiError) -> String {
    tracing::warn!("a checkout did not start: {error}");
    if error.code() == Some("checkout_closed") {
        let t: CheckoutMsg = req.t();
        return t.recovery_checkout_closed_description().to_owned();
    }
    let p: Pilot = req.t();
    p.start_not_started().to_owned()
}

/// What the page says above the form after a refused start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Said {
    /// An offer needs an account.
    SignInRequired,
    Recovery(Recovery),
    /// The entry may have started a session, but neither its answer nor one lookup showed it:
    /// Continue is off, since the page's new key would start a second one.
    EntryAmbiguous,
}

/// The account's cart, when it is what checkout starts from.
pub struct CartState {
    pub ready: bool,
    /// The first thing the buyer may be told about a cart that is not ready.
    pub fact: Option<String>,
}

/// What the page shows.
pub struct StartScreen {
    pub who: Who,
    pub source: Option<Source>,
    pub cart: Option<CartState>,
    pub cart_count: u64,
    /// The key that makes Continue start one session however often it is sent.
    pub entry_key: String,
    /// The page's own address, which Continue posts to.
    pub here: String,
    pub sign_in: String,
    pub register: String,
    pub said: Option<Said>,
    /// Checkout's own words for a refusal that has numbers in it: how much too large the cart is.
    pub refusal: Option<String>,
}

impl StartScreen {
    /// Continue to checkout is offered: someone who can check out, and an entry or a ready cart. An
    /// offer needs an account, so a guest checkout cannot continue one.
    pub fn can_continue(&self) -> bool {
        let able = match self.who {
            Who::Account => true,
            Who::Guest => !self.offer(),
            Who::Visitor => false,
        };
        able && !self.stopped() && (self.source.is_some() || self.cart.as_ref().is_none_or(|c| c.ready))
    }

    /// Continue as a guest is offered: a visitor with something to buy, unless a start was just
    /// refused, whose recovery says what to do instead.
    pub fn can_be_guest(&self) -> bool {
        self.who == Who::Visitor && !self.offer() && self.said.is_none() && !self.nothing_to_buy()
    }

    /// The checkout is for an empty cart.
    pub fn nothing_to_buy(&self) -> bool {
        self.said == Some(Said::Recovery(Recovery::CartEmpty))
    }

    /// No start can work for now: the cart is empty or too large, or checkout is closed.
    fn stopped(&self) -> bool {
        matches!(self.said, Some(Said::Recovery(Recovery::CartEmpty | Recovery::CartTooLarge | Recovery::Closed)))
    }

    /// An account's cart has something to fix before it can be checked out.
    pub fn cart_needs_review(&self) -> bool {
        self.who == Who::Account && self.source.is_none() && self.cart.as_ref().is_some_and(|c| !c.ready)
    }

    pub fn offer(&self) -> bool {
        self.source.as_ref().is_some_and(|s| s.kind == Kind::OfferIntent)
    }

    pub fn entry_ambiguous(&self) -> bool {
        self.said == Some(Said::EntryAmbiguous)
    }
}

fn here(uri: &Uri) -> String {
    uri.path_and_query().map_or(PATH, |p| p.as_str()).to_owned()
}

fn new_entry_key() -> String {
    format!("chkentry_{}", ulid::Ulid::new())
}

#[allow(clippy::too_many_arguments)]
async fn draw(
    req: &Req,
    config: &Shared,
    viewer: Option<&Viewer>,
    uri: &Uri,
    who: Who,
    mut source: Option<Source>,
    cart: Option<CartState>,
    cart_count: u64,
    said: Option<Said>,
    refusal: Option<String>,
    status: StatusCode,
) -> HtmlResult {
    let t: CheckoutMsg = req.t();
    printing::fill(config, source.as_mut_slice()).await;
    let here = if who == Who::Visitor { without_guest_entry(uri) } else { here(uri) };
    let sign_in = sign_in_back_to(&here).map_or_else(|| "/sign-in".to_owned(), |u| u.to_string());
    let register = format!("/register?returnTo={}", segment(&here));
    let screen =
        StartScreen { who, source, cart, cart_count, entry_key: new_entry_key(), here, sign_in, register, said, refusal };
    let head = html! { <meta name="robots" content="noindex"> };
    let page = html! {
        <Layout req={req} viewer={viewer} title={t.start_secure_checkout()} head={head}>
            <views::CheckoutStartPage t={t} p={req.t()} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// The page, for the entry its address names: the cart's readiness for an account, the guest
/// cart's count for a visitor.
pub(crate) async fn page(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
) -> HtmlResult {
    let (who, viewer) = who(session.as_ref().map(|s| &s.0))?;
    let source = Source::read(&query_pairs(uri.query()));
    let caller = config.platform.caller(&headers, config.proto, None);
    let (cart, count) = match (&source, who) {
        (Some(_), _) => (None, 1),
        // With the guest cart this browser carries, which Continue moves into the account's.
        (None, Who::Account) => match caller.cart_readiness(&Decisions::default(), anonymous_cart(&headers)).await {
            Ok(snapshot) => {
                let fact = snapshot.customer_safe_facts.first().cloned();
                (Some(CartState { ready: snapshot.status == "ready", fact }), snapshot.line_count)
            }
            Err(error) => return read_failed(&req, viewer, error, None),
        },
        (None, Who::Guest) => (None, 0),
        (None, Who::Visitor) => match caller.guest_cart_count(anonymous_cart(&headers)).await {
            Ok(count) => (None, count),
            Err(error) => return read_failed(&req, viewer, error, None),
        },
    };
    // Nothing in the cart: the page says so instead of offering a checkout of nothing. A running guest
    // checkout's cart is not read here, so its count stays unknown.
    let empty = source.is_none() && who != Who::Guest && count == 0;
    let said = empty.then_some(Said::Recovery(Recovery::CartEmpty));
    draw(&req, &config, viewer, &uri, who, source, cart, count, said, None, StatusCode::OK).await
}

/// Starts the session with `caller`: the cart's from a fresh readiness snapshot (the guest cart
/// moved in first, best effort) read with the cart page's `decisions`, or the entry's; sent once
/// with the page's `key` (`openCheckoutSessionOnce`).
async fn begin(
    caller: &ApiCaller<'_>,
    source: Option<&Source>,
    key: Option<&str>,
    anonymous: Option<&str>,
    decisions: &Decisions,
) -> Result<Opened, ApiError> {
    let entry = match (source, key) {
        (Some(source), Some(key)) => Entry::source(key, &source.session()),
        // `refused_before_send` keeps a keyless entry from coming here.
        (Some(_), None) => unreachable!("an entry is only sent with its key"),
        (None, key) => {
            if let Some(id) = anonymous
                && let Err(error) = caller.merge_guest_cart(id).await
            {
                tracing::warn!("the guest cart was not merged before checkout: {error}");
            }
            let snapshot = caller.cart_readiness(decisions, anonymous).await?;
            Entry::cart(&snapshot, decisions, anonymous, key)
        }
    };
    checkout_entry::open_once(caller, &entry).await
}

/// Marks the form a guest entry's 307 sent on (marketplace's `guestEntry=1`).
const GUEST_ENTRY: &str = "guestEntry";

/// The page's own address without the mark of a followed form, so a visitor's next Continue starts
/// afresh.
fn without_guest_entry(uri: &Uri) -> String {
    let mark = format!("{GUEST_ENTRY}=1");
    let kept: Vec<_> = uri.query().unwrap_or_default().split('&').filter(|p| !p.is_empty() && *p != mark).collect();
    if kept.is_empty() { uri.path().to_owned() } else { format!("{}?{}", uri.path(), kept.join("&")) }
}

/// Whether the request is a form a guest entry's 307 sent on, presenting the guest it started.
fn followed(at: &Uri) -> bool {
    query_pairs(at.query()).get(GUEST_ENTRY).is_some_and(|v| v == "1")
}

/// `at` with `guestEntry=1`.
fn follow_to(at: &Uri) -> String {
    match at.query().filter(|q| !q.is_empty()) {
        Some(query) => format!("{}?{query}&{GUEST_ENTRY}=1", at.path()),
        None => format!("{}?{GUEST_ENTRY}=1", at.path()),
    }
}

/// One new contact-less guest, and the browser sent the same form to `at` again as that guest
/// (`startGuestCheckoutEntry`): a 307 with only the guest's token (`Req::resend_to`), and no
/// Checkout write here. The start names the visitor's address (`client`).
async fn new_guest_entry(
    req: &Req,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    at: &Uri,
) -> Result<HtmlResult, ApiError> {
    let guest = config.platform.caller(headers, config.proto, None).client(client).start_guest_checkout().await?;
    let hop = || -> HtmlResult {
        let to = corten::Local::parse(&follow_to(at))
            .ok_or_else(|| corten::Error::new("the guest entry is not a path on this site"))?;
        Ok(req.resend_to(&to)?.with_cookie(keep_guest(config, &guest)))
    };
    Ok(hop())
}

/// A cookie as this deployment sends them: `Secure` only over HTTPS.
fn secure(config: &Shared, cookie: cookie::SetCookie) -> cookie::SetCookie {
    if config.proto == "https" { cookie } else { cookie.insecure() }
}

/// Seconds until `expires_at`, at least 0; a day when Auth does not say.
fn guest_seconds(expires_at: &str) -> i64 {
    use time::{OffsetDateTime, format_description::well_known::Rfc3339};
    match OffsetDateTime::parse(expires_at, &Rfc3339) {
        Ok(at) => ((at - OffsetDateTime::now_utc()).as_seconds_f64().ceil() as i64).max(0),
        Err(_) => GUEST_DEFAULT_SECONDS,
    }
}

/// The checkout page of a session that started, read after the start's receipt.
fn session_page<'a>(started: &'a Started, receipt: Option<&Receipt>) -> url::BuyCheckout<'a> {
    url::BuyCheckout { id: &started.session_id, place: crate::checkout::Place::started(receipt) }
}

/// The guest's token, kept for as long as Auth gives it.
fn keep_guest(config: &Shared, guest: &GuestCheckout) -> cookie::SetCookie {
    secure(config, cookie::SetCookie::new(GUEST_CHECKOUT_COOKIE, &guest.guest_token).max_age(guest_seconds(&guest.expires_at)))
}

/// The answer forgetting the guest cart, once it has moved into the checkout.
fn forget_cart(res: corten::HtmlResponse, config: &Shared, anonymous: Option<&str>) -> corten::HtmlResponse {
    match anonymous {
        Some(_) => res.with_cookie(secure(config, cookie::SetCookie::remove(ANONYMOUS_CART_COOKIE))),
        None => res,
    }
}

/// Whether a guest's start refused for its access may start again with a fresh identity
/// (`canRecoverGuestCheckoutMismatch`).
fn may_start_again(source: Option<&Source>, anonymous: Option<&str>) -> bool {
    match source {
        Some(source) => source.kind == Kind::BuyNow,
        None => anonymous.is_some(),
    }
}

fn forbidden(error: &ApiError) -> bool {
    error.status() == Some(StatusCode::FORBIDDEN)
}

/// Continue to checkout: the session started and the buyer at its checkout, or the page with why
/// not.
pub(crate) async fn start(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    uri: Uri,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let posted = form_pairs(&raw);
    start_at(&req, session.as_deref(), &config, &headers, client, &uri, &uri, &posted, &Decisions::default()).await
}

/// A guest's or a visitor's Buy on an item or a listing page: checkout start's Continue for the
/// entry `query` names, sent with the form's entry key, as marketplace's action re-sends the form
/// to checkout start (a 307). The page's address is checkout start's, so a refusal is that page;
/// a new guest's 307 goes back to `at`, the Buy's own address.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn buy_as_guest(
    req: &Req,
    session: Option<&Session>,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    at: &Uri,
    query: &str,
    entry: &str,
) -> HtmlResult {
    let uri: Uri = format!("{PATH}?{query}").parse().map_err(corten::Error::new)?;
    let posted = Pairs::from([("entryAttemptKey".to_owned(), entry.to_owned())]);
    start_at(req, session, config, headers, client, &uri, at, &posted, &Decisions::default()).await
}

/// The cart page's Check out for a guest or a visitor, whose cart has no checkout of its own
/// (marketplace's cart form posts to checkout start): Continue for the cart, with the lower-price
/// offer's `decisions` as the page drew it. A refusal is checkout start's page, at its address; a
/// new guest's 307 goes back to `at`, the Check out's own address.
pub(crate) async fn cart_as_guest(
    req: &Req,
    session: Option<&Session>,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    at: &Uri,
    decisions: &Decisions,
) -> HtmlResult {
    start_at(req, session, config, headers, client, &Uri::from_static(PATH), at, &Pairs::new(), decisions).await
}

/// Starts the checkout the entry at `uri` (or else the posted form) names, for whoever is asking;
/// a cart's with `decisions`. `at` is the request's own address, where a new guest's 307 sends the
/// form. Each session is started as an account the request presents, and sent once: a page whose
/// key is missing or not one sends nothing (an entry other than the cart's needs one), and an
/// answer that may have been lost is looked up once, never sent again.
#[allow(clippy::too_many_arguments)]
async fn start_at(
    req: &Req,
    session: Option<&Session>,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    uri: &Uri,
    at: &Uri,
    posted: &Pairs,
    decisions: &Decisions,
) -> HtmlResult {
    let (who, viewer) = who(session)?;
    let followed = followed(at);
    let source = Source::read(&query_pairs(uri.query())).or_else(|| Source::read(posted));
    let presented = posted.get("entryAttemptKey").map_or("", String::as_str);
    let key = checkout_entry::key(presented);
    let refused_before_send = checkout_entry::refused_before_send(presented, source.is_none());
    let anonymous = anonymous_cart(headers);
    let refused = |who: Who, said: Said, refusal: Option<String>, status: StatusCode| {
        let source = source.clone();
        // A refused start of a cart does not read it, so its count is left out.
        async move { draw(req, config, viewer, uri, who, source, None, 0, Some(said), refusal, status).await }
    };
    let said = |who: Who, said: Said, status: StatusCode| refused(who, said, None, status);
    let refuse = |who: Who, error: ApiError| async move {
        match Recovery::of(&error, who) {
            Some(Recovery::CartTooLarge) => {
                let words = error.refusal().map(str::to_owned);
                refused(who, Said::Recovery(Recovery::CartTooLarge), words, Recovery::CartTooLarge.status()).await
            }
            Some(kind) => said(who, Said::Recovery(kind), kind.status()).await,
            None => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
        }
    };
    let changed = || said(who, Said::Recovery(Recovery::AttemptChanged), Recovery::AttemptChanged.status());
    if who != Who::Account && source.as_ref().is_some_and(|s| s.kind == Kind::OfferIntent) {
        return said(who, Said::SignInRequired, StatusCode::UNAUTHORIZED).await;
    }
    if who != Who::Visitor {
        if refused_before_send {
            return changed().await;
        }
        let caller = config.platform.caller(headers, config.proto, None);
        return match begin(&caller, source.as_ref(), key, anonymous, decisions).await {
            Ok(Opened::Started(started, receipt)) => {
                let res = req.redirect(&session_page(&started, receipt.as_ref()))?;
                Ok(forget_cart(res, config, anonymous))
            }
            Ok(Opened::Ambiguous) => said(who, Said::EntryAmbiguous, StatusCode::OK).await,
            // A guest's access no longer matches: one fresh guest handed the same form. A followed
            // form never recovers again, so a refused new guest cannot loop.
            Err(error) if who == Who::Guest && !followed && forbidden(&error) && may_start_again(source.as_ref(), anonymous) => {
                match new_guest_entry(req, config, headers, client, at).await {
                    Ok(hop) => hop,
                    Err(again) => refuse(who, again).await,
                }
            }
            Err(error) => refuse(who, error).await,
        };
    }
    if refused_before_send {
        return changed().await;
    }
    // A followed form that presents no guest: the browser refused the cookie, or it expired.
    // Starting another could only loop, so none is started.
    if followed {
        return said(who, Said::Recovery(Recovery::GuestExpired), Recovery::GuestExpired.status()).await;
    }
    if source.is_none() {
        let caller = config.platform.caller(headers, config.proto, None);
        match caller.guest_cart_count(anonymous).await {
            Ok(0) => {
                let said = Some(Said::Recovery(Recovery::CartEmpty));
                return draw(req, config, None, uri, who, None, None, 0, said, None, Recovery::CartEmpty.status()).await;
            }
            Ok(_) => {}
            Err(error) => return refuse(who, error).await,
        }
    }
    // A visitor starts as one new guest, handed the same form; nothing is written here.
    match new_guest_entry(req, config, headers, client, at).await {
        Ok(hop) => hop,
        Err(error) => refuse(who, error).await,
    }
}
