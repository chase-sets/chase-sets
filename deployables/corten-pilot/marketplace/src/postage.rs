//! Buying USPS labels for a seller's selected ready orders as one batch. Fulfillment quotes each
//! package, freezes exactly what the seller reviewed, buys each package at most once and reports
//! every package's state; this host only sends the seller's choice and renders what the API says.
//! A confirmation is sent again to continue its batch; the API never buys a package twice. A review
//! of many packages gets its rates over several requests the same way: sent again with its attempt,
//! it continues, and nothing can be bought until every package has a rate.
use std::time::Duration;

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    api::{ApiError, Method},
    app::{FULFILLMENT_MANAGE, ORDERS_VIEW, SUPPORT_MANAGE, SUPPORT_VIEW, Shared, read_failed, url},
    auth::{Shipper, Viewer},
    picks::Ready,
    text::Pilot,
    views::{Layout, PostagePage},
};

pub(crate) const ROOT: &str = "/api/marketplace/account/sales/channel-postage";
/// One request's share of a batch's quotes or purchases, which the API bounds well inside this, can
/// outlast the client's 10 s.
pub(crate) const WAIT: Duration = Duration::from_secs(60);
/// How long the shipping home waits to hear what the channel orders need before it is drawn without it.
const WORK_WAIT: Duration = Duration::from_secs(5);
/// The most orders one review or batch takes, as the API takes them: a seller's whole day.
const MAX_ORDERS: usize = 500;

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct PostageInput {
    pub order: Vec<String>,
    pub step: String,
    /// The reviewed batch's attempt, which names it.
    pub batch: String,
    /// Set only by the form that continues a review the API said is still getting rates: only then
    /// is the review's attempt sent with it.
    pub quoting: String,
    pub digest: String,
    pub record: String,
    /** Where the next page of ready orders starts. */
    pub cursor: String,
    /// Orders the seller chose to ship on their own, rather than in a package with others.
    pub separate: Vec<String>,
    /// The first order of a combined package the seller chose to ship separately.
    pub split: String,
    /// The packages the seller weighed, by first order, each beside its `weight`.
    pub weighed: Vec<String>,
    /// What the scale read for each package in `weighed`, in ounces; blank keeps its contents' weight.
    pub weight: Vec<String>,
    /// Why one more label is bought for the one order chosen, which already has a label:
    /// `replacement` or `second-box`. Blank for the usual purchase.
    pub another: String,
    /// The services the seller chose for packages, each `first order:service`; blank for one that
    /// ships as planned.
    pub service: Vec<String>,
}

/// The ready orders still without a label, one page at a time, and the batches that still need the seller.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    #[serde(flatten)]
    pub ready: Ready,
    #[serde(default)]
    pub unfinished: Vec<Unfinished>,
}

/// What the seller's sales-channel orders need now, as the shipping home sums it up: the orders ready
/// to ship and their units, those the API says cannot ship yet, and the unfinished label batches.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    pub ready_count: u64,
    pub ready_quantity: u64,
    pub blocked_count: u64,
    /// Some orders are for the account owner to look at.
    #[serde(default)]
    pub needs_owner: bool,
    #[serde(default)]
    pub unfinished: Vec<Unfinished>,
}

impl Work {
    /// Whether any of it needs the seller.
    pub fn any(&self) -> bool {
        self.ready_count > 0 || self.blocked_count > 0 || self.needs_owner || !self.unfinished.is_empty()
    }
}

/// What the seller's sales-channel orders need now; none when the API did not say in time.
pub(crate) async fn work(config: &Shared, headers: &HeaderMap) -> Option<Work> {
    let body = json!({});
    match tokio::time::timeout(WORK_WAIT, call(config, headers, "ready", &body)).await {
        Ok(Ok((status, value))) if status.is_success() => serde_json::from_value(value).ok(),
        _ => None,
    }
}

/// A recent batch with labels still to buy, being checked or not marked shipped, found again without its link.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unfinished {
    pub attempt: String,
    pub package_count: u64,
    pub bought_count: u64,
    pub checking_count: u64,
    /// Bought packages that are not marked shipped.
    #[serde(default)]
    pub to_ship_count: u64,
    pub orders: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderRef {
    #[serde(default)]
    pub record_id: String,
    pub external_order_reference: String,
    /// It ships to the address the seller corrected, not the marketplace's.
    #[serde(default)]
    pub address_corrected: bool,
    /// The seller can correct where it ships before its label is bought.
    #[serde(default)]
    pub can_correct_address: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    pub record_id: String,
    pub external_order_reference: String,
    /// Every order the package holds, the first one first.
    #[serde(default)]
    pub orders: Vec<OrderRef>,
    #[serde(default)]
    pub combined: bool,
    pub service: String,
    pub amount_cents: i64,
    #[serde(default)]
    pub notes: Vec<String>,
    /// What it weighs in ounces: the scale's reading when `weighed`, else its contents and packing.
    #[serde(default)]
    pub weight_ounces: Option<f64>,
    #[serde(default)]
    pub weighed: bool,
    /// The seller chose `service` for this package themselves.
    #[serde(default)]
    pub chosen: bool,
    /// In a review: the services its size, value and shipping choice allow, and the one it ships
    /// with when the seller chooses none.
    #[serde(default)]
    pub service_choices: Vec<String>,
    #[serde(default)]
    pub planned_service: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Exclusion {
    #[serde(default)]
    pub record_id: String,
    pub external_order_reference: String,
    #[serde(default)]
    pub code: String,
    pub reason: String,
    pub next_action: String,
    /// The seller can open its address to correct it, or to choose which address to use.
    #[serde(default)]
    pub can_correct_address: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceLine {
    pub service: String,
    pub count: u64,
    pub total_cents: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Funding {
    pub kind: String,
    pub balance_after_cents: Option<i64>,
    pub covers_count: Option<u64>,
    /// What the packages the balance covers cost together.
    #[serde(default)]
    pub covers_cents: Option<i64>,
    /// What to add to buy every package.
    #[serde(default)]
    pub shortfall_cents: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocker {
    pub reason: String,
    pub next_action: String,
}

/// One more label for an order that has one: why it is bought and what the API says the seller
/// should know before they confirm it, in their words.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Another {
    pub reason: String,
    #[serde(default)]
    pub notes: Vec<String>,
    /// In a batch: it was confirmed and its purchase never started. `current` can still be bought
    /// at the price confirmed; `expired` needs a new review.
    #[serde(default)]
    pub unstarted: Option<String>,
}

/// How far a review still getting rates has come.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Quoting {
    pub quoted_count: u64,
    pub package_count: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub attempt: String,
    pub digest: String,
    pub record_ids: Vec<String>,
    pub packages: Vec<Package>,
    pub excluded: Vec<Exclusion>,
    pub package_count: u64,
    pub total_cents: i64,
    pub by_service: Vec<ServiceLine>,
    pub funding: Funding,
    pub can_buy: bool,
    pub blocker: Option<Blocker>,
    #[serde(default)]
    pub combined_package_count: u64,
    #[serde(default)]
    pub combined_order_count: u64,
    #[serde(default)]
    pub separate: Vec<String>,
    /// Present while the review is still getting rates; until then there is nothing to buy.
    #[serde(default)]
    pub quoting: Option<Quoting>,
    /// Present when this reviews one more label for an order that has one.
    #[serde(default)]
    pub another: Option<Another>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchPackage {
    #[serde(flatten)]
    pub package: Package,
    pub state: String,
    pub message: Option<String>,
    pub next_action: Option<String>,
    pub tracking_identifier: Option<String>,
    pub label_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    #[serde(default)]
    pub code: String,
    pub message: String,
    pub next_action: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    pub attempt: String,
    pub digest: String,
    pub record_ids: Vec<String>,
    #[serde(default)]
    pub separate: Vec<String>,
    pub package_count: u64,
    pub bought_count: u64,
    pub paid_cents: i64,
    pub done: bool,
    #[serde(default)]
    pub waiting_count: u64,
    #[serde(default)]
    pub buying_count: u64,
    #[serde(default)]
    pub checking_count: u64,
    #[serde(default)]
    pub not_bought_count: u64,
    pub packages: Vec<BatchPackage>,
    pub notices: Vec<Notice>,
    /// The batch is one more label for an order that had one.
    #[serde(default)]
    pub another: Option<Another>,
}

pub enum Screen {
    /// Ready orders to choose from, and whether this seller may buy.
    Choose(Choice, bool),
    /// The reviewed batch, with why it was shown again when the API refused a confirmation.
    Review(Preview, Option<String>),
    Progress(Batch),
    /// A purchase request whose answer never came: sending it again continues the same batch.
    Unconfirmed,
    /// Dropping another label, on its own or to see its price again, had no answer. Sending the same
    /// step again is safe: it never buys.
    Undropped,
    Unavailable(String),
}

/// What this seller may do from the page: buy, email support, and add the money the labels are short.
#[derive(Clone, Copy, Default)]
pub struct Abilities {
    pub support: bool,
    /// Buy labels, or drop another label that was not bought.
    pub buy: bool,
    pub funds: Funds,
}

/// Whether the page offers Add funds when the balance does not cover the labels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Funds {
    /// The balance covers them, or the account cannot add funds it could buy them with now: nothing is
    /// said about it.
    #[default]
    Off,
    Offered,
    /// The account can, and this member may not.
    AskOwner,
}

impl Screen {
    /// Whether the balance does not cover what the page shows.
    fn short(&self) -> bool {
        match self {
            Screen::Review(preview, _) => preview.funding.shortfall_cents.is_some(),
            Screen::Progress(batch) => batch.notices.iter().any(|notice| notice.code == "funding-insufficient"),
            _ => false,
        }
    }
}

/// Whether to offer Add funds on this page, asked only when the balance is short.
async fn funds(config: &Shared, headers: &HeaderMap, viewer: &Viewer, screen: &Screen) -> Funds {
    // Payments tells only a member who may see orders.
    if !screen.short() || !viewer.actor.can(ORDERS_VIEW) || !crate::add_funds::pays_now(config, headers).await {
        return Funds::Off;
    }
    if crate::add_funds::may(&viewer.actor) { Funds::Offered } else { Funds::AskOwner }
}

pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Postage<'_>>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let input = PostageInput::default();
    match route.batch {
        Some(attempt) if attempt_id(&attempt) => {
            let body = json!({ "attempt": attempt });
            match call(&config, &headers, "batch", &body).await {
                Ok((status, value)) if status.is_success() => match serde_json::from_value(value) {
                    Ok(batch) => {
                        let screen = Screen::Progress(batch);
                        let funds = funds(&config, &headers, &viewer, &screen).await;
                        draw(&req, &viewer, &input, &screen, funds)
                    }
                    Err(_) => read_failed(&req, Some(&viewer), unreadable(), None),
                },
                Ok((StatusCode::NOT_FOUND, _)) => {
                    show(&req, &viewer, &input, &Screen::Unavailable(t.postage_batch_missing().to_owned()))
                }
                Ok((status, _)) => {
                    read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None)
                }
                Err(()) => show(&req, &viewer, &input, &Screen::Unavailable(t.postage_unavailable().to_owned())),
            }
        }
        Some(_) => show(&req, &viewer, &input, &Screen::Unavailable(t.postage_batch_missing().to_owned())),
        None => choose(&req, &viewer, &config, &headers, &input).await,
    }
}

pub(crate) async fn act(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<PostageInput>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let unavailable = |message: &str| show(&req, &viewer, &input, &Screen::Unavailable(message.to_owned()));
    if [&input.order, &input.separate, &input.weighed, &input.service].iter().any(|sent| sent.len() > MAX_ORDERS) {
        return unavailable(t.postage_limit());
    }
    if input.order.iter().chain(&input.separate).any(|id| !record_id(id))
        || (!input.record.is_empty() && !record_id(&input.record))
        || (!input.split.is_empty() && !record_id(&input.split))
    {
        return unavailable(t.postage_select());
    }
    // Another label is for one order on its own, for a reason the API knows.
    if !another_reason(&input.another)
        || (!input.another.is_empty() && (input.order.len() != 1 || !input.separate.is_empty() || !input.split.is_empty()))
    {
        return unavailable(t.postage_select());
    }
    let Some(mut weights) = weights(&input) else {
        return unavailable(t.postage_weight_invalid());
    };
    let Some(mut services) = services(&input) else {
        return unavailable(t.postage_service_invalid());
    };
    if !input.split.is_empty() && !input.order.is_empty() {
        // Ship separately: review again with that package's orders each in a package of their own.
        // Its weight and service were the whole package's, so they no longer apply to any one order.
        weights.remove(&input.split);
        services.remove(&input.split);
        let mut separate = input.separate.clone();
        separate.push(input.split.clone());
        let Ok((status, value)) = review(&config, &headers, &input, &separate, weights, services).await else {
            return unavailable(t.postage_rates_unavailable());
        };
        return answer(&req, &viewer, &config, &headers, &input, status, value, None).await;
    }
    if !input.cursor.is_empty() && !cursor(&input.cursor) {
        return unavailable(t.postage_unavailable());
    }
    match input.step.as_str() {
        "review" | "buy" | "funds" | "drop" | "redo" if input.order.is_empty() => unavailable(t.postage_select()),
        "review" | "funds" => {
            let Ok((status, value)) = review(&config, &headers, &input, &input.separate, weights, services).await else {
                return unavailable(t.postage_rates_unavailable());
            };
            // Add funds: what the labels are short now, at the weights in the fields. The API keeps the
            // review's orders and weights, so its attempt brings them back.
            if input.step == "funds"
                && status.is_success()
                && crate::add_funds::may(&viewer.actor)
                && let Some((attempt, short)) = shortfall(&value)
            {
                return req.redirect(&url::AddFunds { place: crate::add_funds::Place::labels(attempt, short) });
            }
            answer(&req, &viewer, &config, &headers, &input, status, value, None).await
        }
        // Back from Add funds: the batch when it was confirmed, else the kept review at the new balance.
        "resume" if attempt_id(&input.batch) => {
            let body = json!({ "attempt": input.batch });
            match call(&config, &headers, "batch", &body).await {
                Ok((status, _)) if status.is_success() => return req.redirect(&url::Postage { batch: Some(&input.batch) }),
                Ok((StatusCode::NOT_FOUND, _)) => {}
                Ok((status, _)) => {
                    let error = ApiError::Status { status, code: None, message: String::new() };
                    return read_failed(&req, Some(&viewer), error, None);
                }
                Err(()) => return unavailable(t.postage_unavailable()),
            }
            match call(&config, &headers, "preview", &body).await {
                Ok((StatusCode::NOT_FOUND, _)) => unavailable(t.postage_review_missing()),
                Ok((status, value)) => answer(&req, &viewer, &config, &headers, &input, status, value, None).await,
                Err(()) => unavailable(t.postage_rates_unavailable()),
            }
        }
        "resume" => unavailable(t.postage_review_missing()),
        "buy" if attempt_id(&input.batch) && digest(&input.digest) => {
            let mut body = json!({
                "recordIds": input.order,
                "attempt": input.batch,
                "digest": input.digest,
                "separate": input.separate,
                "weights": weights,
            });
            with_services(&mut body, services);
            // The reason is part of what the seller confirmed: the API buys only that.
            if !input.another.is_empty() {
                body["another"] = json!({ "reason": input.another });
            }
            match call(&config, &headers, "buy", &body).await {
                // Another label's batch is shown at its own address once it is confirmed. Reloading
                // the page then reads that batch, and never asks for a review of one more label.
                Ok((status, value)) if status.is_success() && !input.another.is_empty() && value.get("batch").is_some() => {
                    req.redirect(&url::Postage { batch: Some(&input.batch) })
                }
                Ok((status, value)) => {
                    let unknown = Some(t.postage_unconfirmed());
                    answer(&req, &viewer, &config, &headers, &input, status, value, unknown).await
                }
                Err(()) => show(&req, &viewer, &input, &Screen::Unconfirmed),
            }
        }
        "check" if attempt_id(&input.batch) && !input.record.is_empty() => {
            let body = json!({ "attempt": input.batch, "recordId": input.record });
            match call(&config, &headers, "check", &body).await {
                Ok((status, value)) => {
                    let unknown = Some(t.postage_unconfirmed());
                    answer(&req, &viewer, &config, &headers, &input, status, value, unknown).await
                }
                Err(()) => show(&req, &viewer, &input, &Screen::Unconfirmed),
            }
        }
        // Another label that was confirmed and never started: drop it, and with `redo` review it again.
        // It is dropped first because a purchase on record keeps its order from a new review.
        "drop" | "redo" if attempt_id(&input.batch) && !input.another.is_empty() => {
            let body = json!({ "attempt": input.batch });
            let (status, value) = match call(&config, &headers, "drop", &body).await {
                Ok((status, value)) if !status.is_server_error() => (status, value),
                _ => return show(&req, &viewer, &input, &Screen::Undropped),
            };
            // Too late to drop: the batch shows how the label stands, with why it was not dropped.
            if !status.is_success() || drop_refused(&value) {
                return answer(&req, &viewer, &config, &headers, &input, status, value, None).await;
            }
            if input.step == "drop" {
                return req.redirect(&url::Postage { batch: Some(&input.batch) });
            }
            let Ok((status, value)) = review(&config, &headers, &input, &[], weights, services).await else {
                return unavailable(t.postage_rates_unavailable());
            };
            answer(&req, &viewer, &config, &headers, &input, status, value, None).await
        }
        "buy" | "check" | "drop" | "redo" => unavailable(t.postage_select()),
        _ => choose(&req, &viewer, &config, &headers, &input).await,
    }
}

/// Reviews the chosen orders. Continuing a review the API said is still getting rates names its
/// attempt, so the rates it already has are kept; any other review starts afresh. An API from before
/// reviews could be continued refuses an attempt as a bad request: the review is then asked for once
/// more without it and that answer shown, so a rollback never leaves the seller stuck on Continue.
async fn review(
    config: &Shared,
    headers: &HeaderMap,
    input: &PostageInput,
    separate: &[String],
    weights: serde_json::Map<String, Value>,
    services: serde_json::Map<String, Value>,
) -> Result<(StatusCode, Value), ()> {
    let mut fresh = json!({ "recordIds": input.order, "separate": separate, "weights": weights });
    with_services(&mut fresh, services);
    if !input.another.is_empty() {
        fresh["another"] = json!({ "reason": input.another });
    }
    if input.quoting.is_empty() || !attempt_id(&input.batch) {
        return call(config, headers, "preview", &fresh).await;
    }
    let mut continued = fresh.clone();
    continued["attempt"] = json!(input.batch);
    match call(config, headers, "preview", &continued).await? {
        (StatusCode::BAD_REQUEST, _) => call(config, headers, "preview", &fresh).await,
        answer => Ok(answer),
    }
}

/// The weights the seller entered, by package, as the API takes them: ounces to the tenth, above
/// zero and at most 70 pounds. A blank weight keeps the package's own; None when any is not a weight.
fn weights(input: &PostageInput) -> Option<serde_json::Map<String, Value>> {
    if input.weighed.len() != input.weight.len() {
        return None;
    }
    let mut weights = serde_json::Map::new();
    for (id, text) in input.weighed.iter().zip(&input.weight) {
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let ounces = ounces(text)?;
        if !record_id(id) {
            return None;
        }
        weights.insert(id.clone(), json!(ounces));
    }
    Some(weights)
}

/// The services the seller chose, by package, as the API takes them; None when any is malformed.
/// Which of them a package can be sent with is the API's to say.
fn services(input: &PostageInput) -> Option<serde_json::Map<String, Value>> {
    let mut services = serde_json::Map::new();
    for choice in input.service.iter().filter(|choice| !choice.is_empty()) {
        let (id, service) = choice.split_once(':')?;
        if !record_id(id) || !matches!(service, "First" | "GroundAdvantage" | "Priority") {
            return None;
        }
        services.insert(id.to_owned(), json!(service));
    }
    Some(services)
}

/// Adds the chosen services only when there are any, so an API from before they could be chosen
/// still takes every other request.
fn with_services(body: &mut Value, services: serde_json::Map<String, Value>) {
    if !services.is_empty() {
        body["services"] = services.into();
    }
}

/// A scale reading in ounces: up to four digits with at most one decimal place, above zero and
/// at most 1120 ounces (70 pounds).
pub(crate) fn ounces(text: &str) -> Option<f64> {
    let (whole, tenth) = text.split_once('.').unwrap_or((text, ""));
    let digits = |part: &str, most: usize| part.len() <= most && part.bytes().all(|b| b.is_ascii_digit());
    if whole.is_empty() || !digits(whole, 4) || !digits(tenth, 1) || (text.contains('.') && tenth.is_empty()) {
        return None;
    }
    let tenths = whole.parse::<u32>().ok()? * 10 + tenth.parse::<u32>().unwrap_or(0);
    (1..=11_200).contains(&tenths).then(|| f64::from(tenths) / 10.0)
}

/// The ready orders to choose from. Orders chosen on earlier pages ride along in `input.order`.
async fn choose(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, input: &PostageInput) -> HtmlResult {
    let t: Pilot = req.t();
    let body = if input.cursor.is_empty() { json!({}) } else { json!({ "cursor": input.cursor }) };
    match call(config, headers, "ready", &body).await {
        Ok((status, value)) if status.is_success() => match serde_json::from_value(value) {
            Ok(choice) => show(req, viewer, input, &Screen::Choose(choice, viewer.actor.can(FULFILLMENT_MANAGE))),
            Err(_) => read_failed(req, Some(viewer), unreadable(), None),
        },
        Ok((status, _)) if matches!(status.as_u16(), 400 | 409 | 503) => {
            show(req, viewer, input, &Screen::Unavailable(t.postage_unavailable().to_owned()))
        }
        Ok((status, _)) => read_failed(req, Some(viewer), ApiError::Status { status, code: None, message: String::new() }, None),
        Err(()) => show(req, viewer, input, &Screen::Unavailable(t.postage_unavailable().to_owned())),
    }
}

/// Sends one postage request; `Err` when no answer came, so the outcome is unknown.
pub(crate) async fn call(config: &Shared, headers: &HeaderMap, action: &str, body: &Value) -> Result<(StatusCode, Value), ()> {
    let caller = config.platform.caller(headers, config.proto, None);
    let request = caller.request(Method::POST, &format!("{ROOT}/{action}"), "fulfillment").timeout(WAIT).json(body);
    let response = request.send().await.map_err(|_| tracing::warn!(action, "Seller postage request failed"))?;
    let status = response.status();
    let value = response.json().await.map_err(|_| tracing::warn!(action, "Seller postage response was unreadable"))?;
    Ok((status, value))
}

/// Whether the API kept a purchase it was asked to drop, because it had already started.
fn drop_refused(batch: &Value) -> bool {
    batch["notices"].as_array().is_some_and(|notices| notices.iter().any(|notice| notice["code"] == "drop-refused"))
}

/// The attempt of a finished review the balance does not cover, and what it is short.
fn shortfall(review: &Value) -> Option<(&str, i64)> {
    let short = review["funding"]["shortfallCents"].as_i64().filter(|short| *short > 0)?;
    let attempt = review["attempt"].as_str().filter(|attempt| attempt_id(attempt))?;
    review["quoting"].is_null().then_some((attempt, short))
}

/// Renders the API's answer: a batch's progress, a review, or a review shown again because what
/// was reviewed changed. `unknown` is what to say when a purchase's answer could not be read.
#[allow(clippy::too_many_arguments)]
async fn answer(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    input: &PostageInput,
    status: StatusCode,
    value: Value,
    unknown: Option<&str>,
) -> HtmlResult {
    let t: Pilot = req.t();
    if status.is_success() {
        let screen = if value.get("batch").is_some() {
            serde_json::from_value(value).map(Screen::Progress)
        } else {
            serde_json::from_value(value).map(|preview| Screen::Review(preview, None))
        };
        return match screen {
            Ok(screen) => {
                let funds = funds(config, headers, viewer, &screen).await;
                draw(req, viewer, input, &screen, funds)
            }
            Err(_) if unknown.is_some() => show(req, viewer, input, &Screen::Unconfirmed),
            Err(_) => read_failed(req, Some(viewer), unreadable(), None),
        };
    }
    let error = &value["error"];
    let message = match (error["message"].as_str(), error["nextAction"].as_str()) {
        (Some(reason), Some(action)) => t.postage_recovery(crate::text::pilot::PostageRecovery { reason, action }).to_string(),
        (Some(text), _) => text.to_owned(),
        _ => String::new(),
    };
    if let Some(preview) = value.get("preview").and_then(|preview| serde_json::from_value(preview.clone()).ok()) {
        let screen = Screen::Review(preview, Some(message));
        let funds = funds(config, headers, viewer, &screen).await;
        return draw(req, viewer, input, &screen, funds);
    }
    match status.as_u16() {
        400 | 404 | 409 | 503 => show(
            req,
            viewer,
            input,
            &Screen::Unavailable(if message.is_empty() { t.postage_unavailable().to_owned() } else { message }),
        ),
        _ if unknown.is_some() && status.is_server_error() => show(req, viewer, input, &Screen::Unconfirmed),
        _ => read_failed(req, Some(viewer), ApiError::Status { status, code: None, message: String::new() }, None),
    }
}

/// The page for a screen that is not about the balance.
fn show(req: &Req, viewer: &Viewer, input: &PostageInput, screen: &Screen) -> HtmlResult {
    draw(req, viewer, input, screen, Funds::Off)
}

fn draw(req: &Req, viewer: &Viewer, input: &PostageInput, screen: &Screen, funds: Funds) -> HtmlResult {
    let t: Pilot = req.t();
    let can = Abilities {
        support: viewer.actor.can(SUPPORT_VIEW) && viewer.actor.can(SUPPORT_MANAGE),
        buy: viewer.actor.can(FULFILLMENT_MANAGE),
        funds,
    };
    if let Some(script) = req.action() {
        return script.patch(html! { <PostagePage t={t} input={input} screen={screen} can={can} /> });
    }
    req.page(html! {
        <Layout req={req} viewer={Some(viewer)} title={t.postage_title()} head="">
            <PostagePage t={t} input={input} screen={screen} can={can} />
        </Layout>
    })
}

pub(crate) fn unreadable() -> ApiError {
    ApiError::Status { status: StatusCode::BAD_GATEWAY, code: None, message: String::new() }
}

pub(crate) fn record_id(id: &str) -> bool {
    id.len() == 68 && id.starts_with("cfr_") && id[4..].bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Why another label is bought, as the API takes it; blank is the usual purchase.
fn another_reason(value: &str) -> bool {
    matches!(value, "" | "replacement" | "second-box")
}

fn cursor(value: &str) -> bool {
    value.len() == 128 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn attempt_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, b)| match index {
            8 | 13 | 18 | 23 => b == b'-',
            _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
        })
}

#[cfg(test)]
mod tests {
    #[test]
    fn identifiers_are_checked_before_they_reach_the_api() {
        assert!(super::record_id(&format!("cfr_{}", "a".repeat(64))));
        assert!(!super::record_id(&format!("cfr_{}", "A".repeat(64))));
        assert!(super::attempt_id("123e4567-e89b-42d3-a456-426614174000"));
        assert!(!super::attempt_id("123e4567e89b42d3a456426614174000"));
        assert!(super::digest(&"f".repeat(64)));
        assert!(!super::digest("f"));
        assert!(super::cursor(&"0".repeat(128)) && !super::cursor("next"));
    }

    #[test]
    fn a_weight_is_ounces_to_the_tenth_up_to_seventy_pounds() {
        assert_eq!(super::ounces("12"), Some(12.0));
        assert_eq!(super::ounces("3.6"), Some(3.6));
        assert_eq!(super::ounces("1120"), Some(1120.0));
        assert_eq!(super::ounces("0.1"), Some(0.1));
        for refused in ["0", "0.0", "1120.1", "3.55", ".5", "5.", "-1", "1e2", "12 oz", "", "99999"] {
            assert_eq!(super::ounces(refused), None, "{refused}");
        }
    }
}
