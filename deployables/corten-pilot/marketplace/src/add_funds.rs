//! Add funds: a payment into the account's prepaid balance (Payments' wallet funding), reached
//! from the money page, from checkout and from a label review the balance does not cover.
//!
//! The first page takes an amount and shows Payments' exact fee and the total for it. Continue starts
//! the payment under the id that quote carried, so sent twice it is one payment, and starting it
//! charges nothing: the seller confirms the payment on the next page, in Stripe's own fields
//! (`views::payment_page::PaymentEntry`, the payment page's step). That page asks Payments where the
//! payment stands each time it is drawn and says so: to pay, declined, being confirmed, being added,
//! added, closed, or not known. It shows the money as added only once Settlement's prepaid balance
//! holds it.
//!
//! Payments decides whether the account may add funds, and refuses a quote and a payment otherwise.
//! `standing` asks it before another page links here, so nothing offers what would be refused. A
//! checkout or a label review links here only while new money can be spent at once (`pays_now`).
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/desk/money/add?<place>` | the amount, or with one the fee and total to agree to |
//! | `POST /account/desk/money/add?<place>` | starts the payment, then `303` to it; a fee that changed is shown again |
//! | `GET /account/desk/money/add/{id}?<return>` | where the payment stands, with Stripe's fields while it can be paid |
//! | `GET /account/desk/money/add/{id}/status?<watch>` | the same as a patch, read again while it settles |
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use corten::{
    form::Errors,
    http::{HeaderMap, StatusCode},
    i18n::Currency,
    prelude::*,
};
use platform::money::cents;
use serde::Serialize;

use crate::{
    api::{AddedLot, ApiError, Funding, FundingAvailability, FundingCalls as _, MoneyCalls as _},
    app::{ORDERS_MANAGE, ORDERS_VIEW, PAYOUTS_VIEW, Shared, read_failed, url},
    auth::{Actor, Funder, Viewer},
    clock::Clock,
    payment::WatchRoute,
    text::{PaymentMsg, Pilot},
    views::{self, Layout},
};

/// How long a page that only links here waits to hear whether it may.
const OFFER_WAIT: Duration = Duration::from_secs(2);
/// How long this page waits for the same answer.
const PAGE_WAIT: Duration = Duration::from_secs(10);
/// How long a payment that is settling is watched.
const WATCH_FOR: Duration = Duration::from_secs(5 * 60);
/// Marketplace's one currency, in which a typed amount is read.
const USD: Currency = Currency::new("USD");

/// The amount page's address: the amount, what the page that linked here is short, and where to go
/// back to.
#[derive(Clone, Debug, Default, Fields, Route, Serialize)]
#[route(query)]
pub struct Place {
    pub after_write: Option<String>,
    pub amount: Option<String>,
    pub need: Option<String>,
    pub labels: Option<String>,
    pub checkout: Option<String>,
}

/// Where the seller came from: a label review by its attempt, or a checkout session.
#[derive(Clone, Debug, Default, Fields, Route, Serialize)]
#[route(query)]
pub struct Return {
    pub labels: Option<String>,
    pub checkout: Option<String>,
}

/// The status part's address: what the page last showed, when the watch ends (Unix seconds), and
/// where to go back to.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Watch {
    pub since: Option<String>,
    pub until: Option<u64>,
    pub labels: Option<String>,
    pub checkout: Option<String>,
}

/// Continue's form: the quoted payment, its amount and the quote the seller read.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct FundsInput {
    pub funding: String,
    pub method: String,
    pub amount: String,
    pub quote: String,
}

impl Return {
    /// The page to go back to, when the address names one it could have come from.
    fn new(labels: Option<String>, checkout: Option<String>) -> Return {
        let labels = labels.filter(|id| crate::postage::attempt_id(id));
        let checkout = checkout.filter(|id| {
            labels.is_none()
                && (1..=100).contains(&id.len())
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        });
        Return { labels, checkout }
    }
}

impl Place {
    /// The amount page for what a label review is short.
    pub fn labels(attempt: &str, short_cents: i64) -> Place {
        Place { need: Some(text(short_cents)), labels: Some(attempt.to_owned()), ..Place::default() }
    }

    /// The amount page for what a checkout is short.
    pub fn checkout(session: &str, short_cents: i64) -> Place {
        Place { need: Some(text(short_cents)), checkout: Some(session.to_owned()), ..Place::default() }
    }

    pub fn back(&self) -> Return {
        Return { labels: self.labels.clone(), checkout: self.checkout.clone() }
    }

    /// Carry the shortfall and the way back, not an amount already chosen for payment.
    pub fn review_agreement(&self) -> String {
        let need = self.need.as_deref().unwrap_or_default();
        let action = if let Some(id) = &self.labels {
            format!("funds:labels:{id}:{need}")
        } else if let Some(id) = &self.checkout {
            format!("funds:checkout:{id}:{need}")
        } else {
            "funds".to_owned()
        };
        crate::consents::review(&action)
    }

    pub fn after_agreement(action: &str) -> Option<Self> {
        if action == "funds" {
            return Some(Self::default());
        }
        let (kind, rest) = action.strip_prefix("funds:")?.split_once(':')?;
        let (id, need) = rest.split_once(':')?;
        let place = Self {
            labels: (kind == "labels").then(|| id.to_owned()),
            checkout: (kind == "checkout").then(|| id.to_owned()),
            need: Some(need.to_owned()),
            ..Self::default()
        }
        .read();
        (place.labels.is_some() || place.checkout.is_some()).then_some(place)
    }

    /// The address as this page uses it: only what it understands.
    fn read(self) -> Place {
        let Return { labels, checkout } = Return::new(self.labels, self.checkout);
        let need = self.need.filter(|need| cents(need).is_some_and(|c| c > 0) && (labels.is_some() || checkout.is_some()));
        Place { after_write: self.after_write, amount: self.amount.filter(|a| !a.trim().is_empty()), need, labels, checkout }
    }
}

/// Cents as the API takes an amount.
pub fn text(cents: i64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// An amount the API sent, in the request's locale, or as sent when it is not money.
pub fn dollars(p: Pilot, amount: &str) -> String {
    platform::money::decimal(amount).map_or_else(|| amount.to_owned(), |amount| p.money(amount, USD).to_string())
}

/// Whether this member may add funds at all: read the balance, and start and follow a payment.
pub fn may(actor: &Actor) -> bool {
    actor.can(PAYOUTS_VIEW) && actor.can(ORDERS_VIEW) && actor.can(ORDERS_MANAGE)
}

/// Payments' answer for a page that links here or states the limits: none for a member who may not add
/// funds, and none when it did not come in time.
pub(crate) async fn standing(config: &Shared, headers: &HeaderMap, actor: &Actor) -> Option<FundingAvailability> {
    if may(actor) { availability(config, headers).await } else { None }
}

/// Whether the account can add funds now, whoever asks. No answer in time is no.
async fn open(config: &Shared, headers: &HeaderMap) -> bool {
    availability(config, headers).await.is_some_and(|availability| availability.available)
}

/// Whether the account can add funds and spend them at once, so that they help with what it is paying for.
pub(crate) async fn pays_now(config: &Shared, headers: &HeaderMap) -> bool {
    availability(config, headers).await.is_some_and(|a| a.available && a.allows("card") && a.spend_wait_hours.card == 0)
}

async fn availability(config: &Shared, headers: &HeaderMap) -> Option<FundingAvailability> {
    let asked = config.platform.caller(headers, config.proto, None).funding_availability(OFFER_WAIT).await;
    asked.map_err(|error| tracing::warn!("whether the account can add funds could not be read: {error}")).ok()
}

/// What one payment can add now, as the API's amounts.
#[derive(Clone, Debug, Serialize)]
pub struct Limits {
    pub minimum: String,
    pub maximum: String,
}

/// An amount with Payments' fee, waiting for Continue.
#[derive(Clone, Debug, Serialize)]
pub struct Review {
    pub funding: String,
    pub method: String,
    pub amount: String,
    pub fee: String,
    pub total: String,
    pub quote: String,
}

/// What the amount page shows.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Step {
    /// Choose or type an amount; the text to start with, and why the last one was not taken.
    Amount {
        limits: Limits,
        typed: String,
        error: Option<String>,
    },
    Review {
        choices: Vec<Review>,
        changed: bool,
    },
    /// The account cannot add funds now, and whether trying again may help or support must.
    Closed {
        why: String,
        again: bool,
        support: bool,
        review: bool,
        posted: bool,
    },
}

#[derive(Serialize, ToJson)]
pub struct AddFundsScreen {
    pub place: Place,
    pub step: Step,
    /// Payments' answer, for the limits the page states.
    pub standing: Option<FundingAvailability>,
    /// The amount's error, for its field.
    #[serde(skip)]
    pub errors: Errors,
}

/// Why Payments does not let the account add funds, in the page's words.
fn closed(p: Pilot, code: Option<&str>, posted: bool) -> Step {
    let (why, again, support) = match code {
        Some(
            "funding_prepaid_balance_off"
            | "funding_production_not_approved"
            | "funding_account_not_allowlisted"
            | "funding_payments_terms_not_active"
            | "funding_currency_not_allowed"
            | "funding_method_not_allowed",
        ) => (p.add_funds_not_open(), false, false),
        Some("funding_account_not_in_good_standing") => (p.add_funds_standing(), false, true),
        Some("funding_payments_terms_required") => (p.add_funds_terms(), false, true),
        Some("funding_rolling_limit_exceeded") => (p.add_funds_limit(), false, false),
        Some("funding_balance_limit_exceeded") => (p.add_funds_full(), false, false),
        _ => (p.add_funds_unchecked(), true, false),
    };
    Step::Closed { why: why.to_owned(), again, support, review: code == Some("funding_payments_terms_required"), posted }
}

fn limits(availability: &FundingAvailability) -> Option<Limits> {
    let (minimum, maximum) = (cents(&availability.minimum_amount)?, cents(&availability.maximum_amount)?);
    (minimum > 0 && maximum >= minimum).then(|| Limits { minimum: text(minimum), maximum: text(maximum) })
}

/// The amount the page starts with: what the seller came for, within what one payment can add.
fn starting(place: &Place, limits: &Limits) -> String {
    match place.need.as_deref().and_then(cents).zip(cents(&limits.minimum).zip(cents(&limits.maximum))) {
        Some((need, (minimum, maximum))) => text(need.clamp(minimum, maximum)),
        None => String::new(),
    }
}

/// The amount the seller typed, as the API takes it, or why this payment cannot add it.
fn amount(p: Pilot, typed: &str, limits: &Limits) -> Result<String, String> {
    let Some(amount) = p.parse_money(typed.trim(), USD).and_then(|cents| i64::try_from(cents.0).ok()).filter(|cents| *cents > 0)
    else {
        return Err(p.add_funds_invalid().to_owned());
    };
    if cents(&limits.minimum).is_some_and(|minimum| amount < minimum) {
        return Err(p.add_funds_too_little(&dollars(p, &limits.minimum)).to_string());
    }
    if cents(&limits.maximum).is_some_and(|maximum| amount > maximum) {
        return Err(p.add_funds_too_much(&dollars(p, &limits.maximum)).to_string());
    }
    Ok(text(amount))
}

/// A quote or a payment Payments refused.
struct Refused {
    /// The payment it was quoted under, kept when the fee changed.
    funding: Option<String>,
    error: Option<ApiError>,
}

pub(crate) async fn page(
    req: Req,
    Caller(Funder(viewer)): Caller<Funder>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::add_funds::AddFunds>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, route.place.read(), None).await
}

/// The amount page. `refused` is what became of a Continue that started nothing.
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: Place,
    refused: Option<Refused>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let receipt = platform::receipt::Receipt::from_param(place.after_write.as_deref());
    let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
    let posted = refused.is_some();
    let asked = caller.funding_availability(PAGE_WAIT).await;
    let standing = asked.as_ref().ok().cloned();
    let step = match asked {
        Err(error) if denied(&error) => return read_failed(req, Some(viewer), error, None),
        Err(error) => {
            tracing::warn!("whether the account can add funds could not be read: {error}");
            closed(p, None, posted)
        }
        Ok(availability) if !availability.available => closed(p, availability.reason.as_deref(), posted),
        Ok(availability) => match limits(&availability) {
            None => closed(p, None, posted),
            Some(limits) => match step(p, &caller, &place, limits, &availability, refused).await {
                Ok(step) => step,
                Err(error) => return read_failed(req, Some(viewer), error, None),
            },
        },
    };
    let status = match &step {
        Step::Closed { posted: true, .. } => StatusCode::UNPROCESSABLE_ENTITY,
        Step::Review { changed: true, .. } => StatusCode::CONFLICT,
        Step::Amount { error: Some(_), .. } if posted => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::OK,
    };
    let mut errors = Errors::new();
    if let Step::Amount { error: Some(error), .. } = &step {
        errors.add(Place::FIELDS.amount, error);
    }
    let screen = AddFundsScreen { place, step, standing, errors };
    let view = html! { <views::AddFundsPage p={p} clock={Clock::of(req)} screen={&screen} /> };
    let head = html! { <meta name="robots" content="noindex"> };
    let page = html! { <Layout req={req} viewer={Some(viewer)} title={p.add_funds_title()} head={head}>{view}</Layout> };
    if status == StatusCode::OK { req.screen(&screen, page) } else { req.page_with_status(status, page) }
}

/// The amount to choose, or the fee and total for the one in the address.
async fn step(
    p: Pilot,
    caller: &crate::api::Caller<'_>,
    place: &Place,
    limits: Limits,
    availability: &FundingAvailability,
    refused: Option<Refused>,
) -> Result<Step, ApiError> {
    let Some(typed) = place.amount.clone() else {
        return Ok(Step::Amount { typed: starting(place, &limits), limits, error: None });
    };
    let amount = match amount(p, &typed, &limits) {
        Ok(amount) => amount,
        Err(error) => return Ok(Step::Amount { limits, typed, error: Some(error) }),
    };
    let posted = refused.is_some();
    let (funding, error) = refused.map_or((None, None), |refused| (refused.funding, refused.error));
    if let Some(error) = error {
        return Ok(refusal(p, &error, limits, typed, posted));
    }
    // All choices share one id, so two submits cannot start two payments.
    let mut funding = funding;
    let mut choices = Vec::new();
    for method in ["card", "bank-account"].into_iter().filter(|m| availability.allows(m)) {
        let quoted = match caller.quote_funding(funding.as_deref(), &amount, method).await {
            Ok(quoted) if quoted.quote.payment_method_category == method => quoted,
            Ok(_) => return Ok(closed(p, None, posted)),
            Err(error) if denied(&error) => return Err(error),
            Err(error) => return Ok(refusal(p, &error, limits, typed, posted)),
        };
        funding = Some(quoted.funding_id.clone());
        choices.push(Review {
            funding: quoted.funding_id,
            method: method.to_owned(),
            amount: amount.clone(),
            fee: quoted.quote.marketplace_checkout_fee_amount,
            total: quoted.quote.processor_amount,
            quote: quoted.quote.quote_fingerprint,
        });
    }
    Ok(if choices.is_empty() { closed(p, None, posted) } else { Step::Review { choices, changed: posted } })
}

/// A refusal as the amount's own error where the amount is what was refused, else why the account
/// cannot add funds.
fn refusal(p: Pilot, error: &ApiError, limits: Limits, typed: String, posted: bool) -> Step {
    tracing::info!("Payments refused to add funds: {error}");
    let says = match error.code() {
        Some("funding_below_minimum") => p.add_funds_too_little(&dollars(p, &limits.minimum)).to_string(),
        Some("funding_above_maximum" | "funding_rolling_limit_exceeded" | "funding_balance_limit_exceeded") => {
            p.add_funds_too_much(&dollars(p, &limits.maximum)).to_string()
        }
        code => return closed(p, code, posted),
    };
    Step::Amount { limits, typed, error: Some(says) }
}

/// The session ended, or this member may not.
pub fn denied(error: &ApiError) -> bool {
    matches!(error.status(), Some(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN))
}

/// Continue: starts the payment the seller was quoted, then goes to it. It charges
/// nothing. No answer goes there too: the page asks Payments what became of it. So does a refusal,
/// unless Payments says the payment was never started: the form may be an old one, sent again after
/// its payment went through.
pub(crate) async fn start(
    req: Req,
    Caller(Funder(viewer)): Caller<Funder>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::add_funds::AddFunds>,
    Form(input): Form<FundsInput>,
) -> HtmlResult {
    let place = Place { amount: Some(input.amount.clone()), ..route.place }.read();
    let Some(amount) = cents(&input.amount).filter(|cents| *cents > 0).map(text).filter(|_| funding_id(&input.funding)) else {
        return req.redirect(&url::AddFunds { place });
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let method = if input.method.is_empty() { "card" } else { &input.method };
    let error = match caller.start_funding(&input.funding, &amount, method, input.quote.trim()).await {
        Ok(()) => return req.redirect(&url::AddedFunds { id: &input.funding, place: place.back() }),
        Err(error) if denied(&error) => return read_failed(&req, Some(&viewer), error, None),
        Err(error) => error,
    };
    let refused = error.status().is_some_and(|status| status.is_client_error());
    if !refused || !never_started(&caller, &input.funding).await {
        tracing::warn!("a payment into the prepaid balance may have been started before: {error}");
        return req.redirect(&url::AddedFunds { id: &input.funding, place: place.back() });
    }
    let refused = match error.status() {
        Some(StatusCode::CONFLICT) => Refused { funding: Some(input.funding), error: None },
        _ => Refused { funding: None, error: Some(error) },
    };
    render(&req, &viewer, &config, &headers, place, Some(refused)).await
}

/// Whether Payments says no payment was ever started by `id`. Not knowing is no.
async fn never_started(caller: &crate::api::Caller<'_>, id: &str) -> bool {
    match caller.funding(id).await {
        Ok(None) => true,
        Ok(Some(funding)) => funding.payment_started == Some(false),
        Err(error) => {
            tracing::warn!("whether a payment into the prepaid balance was started could not be read: {error}");
            false
        }
    }
}

/// A funding's id as Payments makes them: `wfp_` and letters and digits.
fn funding_id(id: &str) -> bool {
    id.strip_prefix("wfp_").is_some_and(|rest| (1..=40).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// Where a payment into the balance stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Stage {
    /// Not paid: Stripe's fields are on the page.
    Pay,
    /// The same, after a card that was refused.
    Declined,
    /// The provider has it, or may.
    Processing,
    /// Paid, and Settlement does not hold it yet.
    Adding,
    Added,
    /// Never charged, and never will be.
    Closed,
    /// Not paid, and the account may not add funds now.
    Stopped,
    /// Nobody could tell, so it is never called unpaid.
    Unknown,
    /// Payments has no such payment for this account.
    Missing,
}

/// When money that is in the balance can be spent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Usable {
    Now,
    /// From then on, or no time when Settlement could not say.
    From(Option<String>),
    /// Not asked, or no answer.
    Unknown,
}

/// A payment into the balance. Its client secret is only in the page's Stripe step.
#[derive(Serialize, ToJson)]
pub struct FundingScreen {
    pub id: String,
    pub stage: Stage,
    pub usable: Usable,
    pub funding: Option<Funding>,
    pub back: Return,
    /// Whether to offer starting over.
    pub again: bool,
    #[serde(skip)]
    pub until: u64,
}

impl FundingScreen {
    /// The status part to read again while the payment settles.
    pub fn watch(&self) -> Option<WatchRoute<'_>> {
        let since = match self.stage {
            Stage::Processing => "processing",
            Stage::Adding => "adding",
            _ => return None,
        };
        (now() < self.until).then(|| WatchRoute::Funds(url::AddedFundsStatus { id: &self.id, watch: self.from(since) }))
    }

    fn from(&self, since: &str) -> Watch {
        let Return { labels, checkout } = self.back.clone();
        Watch { since: Some(since.to_owned()), until: Some(self.until), labels, checkout }
    }

    /// The status part's address without its query, which the Stripe step's form sends once the
    /// seller confirmed.
    pub fn status_action(&self) -> String {
        url::AddedFundsStatus { id: &self.id, watch: Watch::default() }.href()
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// What the provider's answer means on the page. `confirmed` is after the seller confirmed with
/// Stripe: a payment still waiting for confirmation then is one the provider has not caught up with.
fn stage(funding: &Funding, added: bool, confirmed: bool) -> Stage {
    if funding.captured_at.is_some() {
        return if added { Stage::Added } else { Stage::Adding };
    }
    match funding.payment_state.as_deref() {
        Some("captured") => Stage::Adding,
        Some("closed") => Stage::Closed,
        _ if funding.bank_failure.is_some() => Stage::Unknown,
        Some("declined") if funding.confirmation.is_some() => Stage::Declined,
        Some("processing") => Stage::Processing,
        Some("unavailable") => Stage::Stopped,
        _ if confirmed => Stage::Processing,
        Some("ready") if funding.confirmation.is_some() => Stage::Pay,
        _ => Stage::Unknown,
    }
}

/// Asks Payments, and Settlement once the charge succeeded, where the payment stands.
async fn look(
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    back: Return,
    until: u64,
    confirmed: bool,
) -> Result<FundingScreen, ApiError> {
    let caller = config.platform.caller(headers, config.proto, None);
    let mut lot = None;
    let (stage, funding) = match caller.check_funding(id).await {
        Ok(Some(funding)) => {
            lot = if funding.captured_at.is_some() { added(config, headers, id).await } else { None };
            (stage(&funding, lot.is_some(), confirmed), Some(funding))
        }
        Ok(None) => (Stage::Missing, None),
        Err(error) if denied(&error) => return Err(error),
        Err(error) => {
            tracing::warn!("a payment into the prepaid balance could not be checked: {error}");
            (if confirmed { Stage::Processing } else { Stage::Unknown }, None)
        }
    };
    let again = matches!(stage, Stage::Closed | Stage::Missing) && open(config, headers).await;
    let usable = match &lot {
        Some(lot) if stage == Stage::Added => usable(&caller, id, lot).await,
        _ => Usable::Unknown,
    };
    Ok(FundingScreen { id: id.to_owned(), stage, usable, funding, back, again, until })
}

/// Asks Settlement whether the money still waits before it can be spent. A wait says only when it ends:
/// part of the money may be held for a refund, or go to what the account owes. It can be used now only when
/// Settlement says so: it told what waits and this does not, all of it is there with nothing else
/// holding it, and the balance a purchase can use covers it. Otherwise the page says nothing of it.
async fn usable(caller: &crate::api::Caller<'_>, id: &str, lot: &AddedLot) -> Usable {
    match caller.balances().await {
        Ok(wallet) => {
            let waiting = wallet.prepaid_waiting.as_deref();
            if let Some(waiting) = waiting.and_then(|all| all.iter().find(|waiting| waiting.funding_id == id)) {
                return Usable::From(waiting.available_at.clone());
            }
            let free = cents(&lot.unreserved_amount).filter(|free| *free > 0 && Some(*free) == cents(&lot.requested_amount));
            let spendable = wallet.spendable_balance_amount.as_deref().and_then(cents);
            match (waiting, free, spendable) {
                (Some(_), Some(free), Some(spendable)) if spendable >= free => Usable::Now,
                _ => Usable::Unknown,
            }
        }
        Err(error) => {
            tracing::warn!("when added funds can be spent could not be read: {error}");
            Usable::Unknown
        }
    }
}

/// The money as Settlement holds it; no answer is not yet.
async fn added(config: &Shared, headers: &HeaderMap, id: &str) -> Option<AddedLot> {
    config.platform.caller(headers, config.proto, None).funding_added(id).await.unwrap_or_else(|error| {
        tracing::warn!("whether added funds reached the balance could not be read: {error}");
        None
    })
}

/// The payment's page.
pub(crate) async fn funding(
    req: Req,
    Caller(Funder(viewer)): Caller<Funder>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::add_funds::AddedFunds<'_>>,
) -> HtmlResult {
    let back = Return::new(route.place.labels, route.place.checkout);
    let until = now() + WATCH_FOR.as_secs();
    let screen = match look(&config, &headers, &route.id, back, until, false).await {
        Ok(screen) => screen,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let (t, p): (PaymentMsg, Pilot) = (req.t(), req.t());
    let view = html! { <views::FundingPage t={t} p={p} clock={Clock::of(&req)} screen={&screen} /> };
    let head = html! { <meta name="robots" content="noindex"> };
    let page = html! { <Layout req={&req} viewer={Some(&viewer)} title={p.add_funds_title()} head={head}>{view}</Layout> };
    if screen.stage == Stage::Missing {
        return req.page_with_status(StatusCode::NOT_FOUND, page);
    }
    req.screen(&screen, page)
}

/// The status part: while nothing changed and the watch has time left, an empty part read again
/// shortly; otherwise the page's content, drawn again. The provider is asked when the seller has
/// just confirmed and when something changed, not on every read. The one exception is a second try
/// after a decline: Payments' record says failed until it settles, so each read asks the provider.
/// Without JavaScript, the page.
pub(crate) async fn status(
    req: Req,
    Caller(Funder(viewer)): Caller<Funder>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::add_funds::AddedFundsStatus<'_>>,
) -> HtmlResult<Patches> {
    let (id, watch) = (route.id, route.watch);
    let back = Return::new(watch.labels.clone(), watch.checkout.clone());
    let page = url::AddedFunds { id: &id, place: back.clone() };
    let whole = || async { req.redirect(&page) };
    let until = watch.until.unwrap_or_default().min(now() + WATCH_FOR.as_secs());
    let since = watch.since.as_deref().unwrap_or_default();
    let settled = match since {
        "adding" => added(&config, &headers, &id).await.is_some(),
        "processing" => match config.platform.caller(&headers, config.proto, None).funding(&id).await {
            Ok(Some(funding)) => {
                funding.captured_at.is_some() || matches!(funding.status.as_deref(), Some("cancelled" | "failed"))
            }
            Ok(None) => true,
            Err(error) if denied(&error) => return Err(corten::Error::status(StatusCode::FORBIDDEN)),
            Err(error) => {
                tracing::warn!("a payment into the prepaid balance could not be read: {error}");
                false
            }
        },
        _ => true,
    };
    let from = WatchRoute::Funds(url::AddedFundsStatus { id: &id, watch: Watch { until: Some(until), ..watch.clone() } });
    if !settled && now() < until {
        return req.patch_or(views::PaymentWatch { again: Some(&from) }, whole).await;
    }
    let screen = match look(&config, &headers, &id, back.clone(), until, since != "adding").await {
        Ok(screen) => screen,
        Err(error) => {
            let failed = read_failed(&req, Some(&viewer), error, None);
            return req.patch_or(views::PaymentWatch { again: None }, || async { failed }).await;
        }
    };
    if since == "processing" && screen.stage == Stage::Processing && now() < until {
        return req.patch_or(views::PaymentWatch { again: Some(&from) }, whole).await;
    }
    let (t, p): (PaymentMsg, Pilot) = (req.t(), req.t());
    req.patch_or(views::FundingContent { t, p, clock: Clock::of(&req), screen: &screen }, whole).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn funding(state: &str) -> Funding {
        Funding {
            payment_state: Some(state.to_owned()),
            confirmation: matches!(state, "ready" | "declined").then(Default::default),
            ..Funding::default()
        }
    }

    #[test]
    fn a_payment_is_never_called_unpaid_unless_the_provider_said_so() {
        for (state, says) in [
            ("ready", Stage::Pay),
            ("declined", Stage::Declined),
            ("processing", Stage::Processing),
            ("captured", Stage::Adding),
            ("closed", Stage::Closed),
            ("unavailable", Stage::Stopped),
            ("unknown", Stage::Unknown),
            ("something-new", Stage::Unknown),
        ] {
            assert_eq!(stage(&funding(state), false, false), says, "{state}");
        }
        assert_eq!(stage(&Funding { confirmation: None, ..funding("ready") }, false, false), Stage::Unknown);
        // Right after the seller confirmed, a provider that lags does not ask for the card again.
        assert_eq!(stage(&funding("ready"), false, true), Stage::Processing);
        assert_eq!(stage(&funding("unknown"), false, true), Stage::Processing);
        let failed = Funding { bank_failure: Some("insufficient-funds".to_owned()), ..funding("unknown") };
        assert_eq!(stage(&failed, false, true), Stage::Unknown);
        assert_eq!(stage(&funding("declined"), false, true), Stage::Declined);
        let paid = Funding { captured_at: Some("2026-12-24T10:00:00.000Z".into()), ..funding("unknown") };
        assert_eq!(stage(&paid, false, false), Stage::Adding);
        assert_eq!(stage(&paid, true, false), Stage::Added);
    }

    #[test]
    fn an_address_goes_back_only_to_a_page_it_could_have_come_from() {
        let attempt = "123e4567-e89b-42d3-a456-426614174000";
        let place = Place {
            need: Some("12.50".into()),
            labels: Some(attempt.into()),
            checkout: Some("chk_1".into()),
            ..Place::default()
        }
        .read();
        assert_eq!((place.labels.as_deref(), place.checkout.as_deref()), (Some(attempt), None));
        assert_eq!(place.need.as_deref(), Some("12.50"));
        let place =
            Place { need: Some("-3".into()), labels: Some("//evil".into()), checkout: Some("../x".into()), ..Place::default() };
        let place = place.read();
        assert!(place.labels.is_none() && place.checkout.is_none() && place.need.is_none());
    }

    #[test]
    fn the_page_starts_with_what_the_seller_is_short_within_what_one_payment_adds() {
        let limits = Limits { minimum: "10.00".into(), maximum: "250.00".into() };
        for (need, starts) in [("3.20", "10.00"), ("42.17", "42.17"), ("900.00", "250.00")] {
            assert_eq!(starting(&Place { need: Some(need.into()), ..Place::default() }, &limits), starts);
        }
        assert_eq!(starting(&Place::default(), &limits), "");
    }
}
