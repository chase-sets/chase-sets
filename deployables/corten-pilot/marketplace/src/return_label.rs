//! A return label for one shipped sales-channel order (Fulfillment's channel postage
//! `return-label`): the seller names the order, enters where the buyer sends it from, reads one
//! price and buys it. It is its own purchase, never one of the order's packages, so it is not packed,
//! marked shipped or sent to a marketplace. Fulfillment decides everything; this host sends the
//! seller's choice and renders what the API says. A confirmation carries an attempt that names it,
//! so one sent twice buys once.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/sales/shipments/postage/return-label` | asks for the order's number |
//! | `GET ..?number=..` | the shipped order with that number, or a choice when two marketplaces have one |
//! | `GET ..?order=..` | the order's return labels and, when another can be bought, the form for the buyer's address |
//! | `POST ..?order=..` | `step` `review` shows the price, `buy` buys what was reviewed, `check` finds out how a stopped purchase ended and `void` gives a label back |
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    api::ApiError,
    app::{FULFILLMENT_MANAGE, Shared, read_failed, url},
    auth::{Shipper, Viewer},
    batch_documents::Address,
    postage::{attempt_id, call, digest, record_id, unreadable},
    ship_to::{invalid_parts, words},
    text::{ChannelsMsg, Pilot},
    views::{self, Layout, ReturnLabelPage},
};

/// How a return label stands. One the API adds later reads as one to check.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LabelState {
    Buying,
    Bought,
    Voiding,
    Refused,
    Refunding,
    Refunded,
    Voided,
    #[serde(other)]
    Checking,
}

/// One return label. It never carries the buyer's address.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnLabel {
    pub id: String,
    pub state: LabelState,
    pub amount_cents: i64,
    #[serde(default)]
    pub tracking_number: Option<String>,
    #[serde(default)]
    pub label_url: Option<String>,
    #[serde(default)]
    pub test_label: bool,
    #[serde(default)]
    pub can_check: bool,
    #[serde(default)]
    pub can_void: bool,
    #[serde(default)]
    pub note: Option<String>,
}

/// Why something cannot be done and what to do about it, in the seller's words.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Said {
    pub reason: String,
    pub next_action: String,
}

/// One order's return labels.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Returns {
    pub record_id: String,
    pub external_order_reference: String,
    pub provider_key: String,
    pub labels: Vec<ReturnLabel>,
    /// Where a return goes.
    #[serde(default)]
    pub to: Option<Address>,
    pub can_review: bool,
    #[serde(default)]
    pub blocked: Option<Said>,
    /// Why the last purchase bought nothing.
    #[serde(default)]
    pub not_bought: Option<Said>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Funding {
    pub kind: String,
    #[serde(default)]
    pub balance_after_cents: Option<i64>,
}

/// What one return label would be. Nothing is bought yet.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub digest: String,
    pub from: Address,
    pub to: Address,
    pub amount_cents: i64,
    pub funding: Funding,
    pub can_buy: bool,
    #[serde(default)]
    pub blocker: Option<Said>,
    #[serde(default)]
    pub notes: Vec<String>,
}

/// A shipped order found by its number.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub record_id: String,
    pub external_order_reference: String,
    pub provider_key: String,
}

/// The one form of the page: `step` says what it asks for. A review sends the address; a purchase
/// sends it again with the price and digest reviewed and the attempt that names the confirmation; a
/// check or a void names its `label`.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ReturnInput {
    pub step: String,
    pub label: String,
    pub attempt: String,
    pub digest: String,
    pub cents: String,
    pub name: String,
    pub line1: String,
    pub line2: String,
    pub city: String,
    pub state: String,
    pub postal_code: String,
}

/// What the page shows.
pub enum Screen {
    /// Asks for an order number, with what was entered and why it was not found.
    Ask {
        number: String,
        missing: bool,
        several: Vec<Found>,
    },
    Order(Box<OrderScreen>),
}

pub struct OrderScreen {
    pub returns: Returns,
    /// This seller may buy labels.
    pub can_manage: bool,
    /// The price to confirm.
    pub review: Option<Review>,
    /// The address entered, and what a confirmation names.
    pub form: ReturnInput,
    pub errors: Errors,
    /// A purchase whose answer never came: the same confirmation can be sent again.
    pub unanswered: bool,
    pub notice: Option<String>,
}

/// What came of the form this page answers.
#[derive(Default)]
struct Outcome {
    status: Option<StatusCode>,
    returns: Option<Returns>,
    review: Option<Review>,
    form: ReturnInput,
    errors: Errors,
    unanswered: bool,
    notice: Option<String>,
}

pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ReturnLabel<'_>>,
) -> HtmlResult {
    let t: Pilot = req.t();
    if let Some(order) = route.order {
        if !record_id(&order) {
            return refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_return_missing());
        }
        return show(&req, &viewer, &config, &headers, &order, Outcome::default()).await;
    }
    let number = route.number.as_deref().map(str::trim).unwrap_or_default().to_owned();
    if number.is_empty() {
        return draw(&req, &viewer, StatusCode::OK, &Screen::Ask { number, missing: false, several: Vec::new() });
    }
    let found = match call(&config, &headers, "return-label/find", &json!({ "externalOrderReference": number })).await {
        Ok((status, value)) if status.is_success() => serde_json::from_value::<Vec<Found>>(value["orders"].clone()).ok(),
        // Not text an order number can be.
        Ok((StatusCode::BAD_REQUEST, _)) => Some(Vec::new()),
        Ok((status, _)) if matches!(status.as_u16(), 401 | 403) => {
            return read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None);
        }
        _ => None,
    };
    let Some(found) = found else {
        return refused(&req, &viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable());
    };
    if let [only] = found.as_slice() {
        return req.redirect(&url::ReturnLabel { order: Some(&only.record_id), number: None });
    }
    let status = if found.is_empty() { StatusCode::NOT_FOUND } else { StatusCode::OK };
    draw(&req, &viewer, status, &Screen::Ask { number, missing: found.is_empty(), several: found })
}

pub(crate) async fn act(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ReturnLabel<'_>>,
    Form(input): Form<ReturnInput>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let Some(order) = route.order.filter(|order| record_id(order)) else {
        return refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_return_missing());
    };
    let asked = match input.step.as_str() {
        "review" => Some(("return-label/review", json!({ "recordId": order, "from": address(&input) }))),
        "buy" => input.cents.parse::<i64>().ok().filter(|_| attempt_id(&input.attempt) && digest(&input.digest)).map(|cents| {
            let body = json!({
                "recordId": order, "attempt": input.attempt, "digest": input.digest, "amountCents": cents,
                "from": address(&input)
            });
            ("return-label/buy", body)
        }),
        "check" => Some(("return-label/check", json!({ "recordId": order, "id": input.label }))),
        "void" => Some(("return-label/void", json!({ "recordId": order, "id": input.label }))),
        _ => None,
    };
    let Some((action, body)) = asked else {
        return refused(&req, &viewer, StatusCode::BAD_REQUEST, t.postage_unavailable());
    };
    let buying = input.step == "buy";
    let outcome = match call(&config, &headers, action, &body).await {
        Ok((status, value)) if status.is_success() && input.step == "review" => match serde_json::from_value(value) {
            // Each review is confirmed under its own attempt.
            Ok(review) => {
                let attempt = uuid::Uuid::new_v4().to_string();
                Outcome { review: Some(review), form: ReturnInput { attempt, ..input }, ..Default::default() }
            }
            Err(_) => return read_failed(&req, Some(&viewer), unreadable(), None),
        },
        Ok((status, value)) if status.is_success() => match serde_json::from_value::<Returns>(value) {
            // Bought, given back or found out: the order's page shows it, and a reload asks nothing again.
            Ok(returns) if returns.not_bought.is_none() => {
                return req.redirect(&url::ReturnLabel { order: Some(&order), number: None });
            }
            Ok(returns) => Outcome { returns: Some(returns), form: input, ..Default::default() },
            Err(_) => Outcome { unanswered: buying, form: input, ..Default::default() },
        },
        Ok((StatusCode::BAD_REQUEST, value)) if value["error"]["code"] == "address_invalid" => Outcome {
            status: Some(StatusCode::BAD_REQUEST),
            errors: invalid(t, &value),
            notice: words(t, &value),
            form: input,
            ..Default::default()
        },
        Ok((StatusCode::CONFLICT, value)) => Outcome {
            status: Some(StatusCode::CONFLICT),
            returns: serde_json::from_value(value["returns"].clone()).ok(),
            notice: Some(words(t, &value).unwrap_or_else(|| t.postage_unavailable().to_owned())),
            form: input,
            ..Default::default()
        },
        Ok((status, _)) if matches!(status.as_u16(), 401 | 403) => {
            return read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None);
        }
        Ok((StatusCode::SERVICE_UNAVAILABLE, value)) if !buying => Outcome {
            status: Some(StatusCode::SERVICE_UNAVAILABLE),
            notice: Some(words(t, &value).unwrap_or_else(|| t.postage_unavailable().to_owned())),
            form: input,
            ..Default::default()
        },
        // No answer that says what happened.
        _ => Outcome {
            status: Some(StatusCode::SERVICE_UNAVAILABLE),
            unanswered: buying,
            notice: (!buying).then(|| t.postage_unavailable().to_owned()),
            form: input,
            ..Default::default()
        },
    };
    show(&req, &viewer, &config, &headers, &order, outcome).await
}

/// The address entered, as the API takes it.
fn address(input: &ReturnInput) -> Value {
    json!({
        "name": input.name.trim(), "line1": input.line1.trim(), "line2": input.line2.trim(), "city": input.city.trim(),
        "state": input.state.trim(), "postalCode": input.postal_code.trim()
    })
}

/// The parts of the address the API refused, each marked on its field.
fn invalid(t: Pilot, value: &Value) -> Errors {
    let f = ReturnInput::FIELDS;
    invalid_parts(t, value, [f.name, f.line1, f.line2, f.city, f.state, f.postal_code])
}

/// Draws the order's return labels as they stand, with what came of the last form.
async fn show(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, order: &str, outcome: Outcome) -> HtmlResult {
    let t: Pilot = req.t();
    let returns = match outcome.returns {
        Some(returns) => returns,
        None => match call(config, headers, "return-label", &json!({ "recordId": order })).await {
            Ok((status, value)) if status.is_success() => match serde_json::from_value::<Returns>(value) {
                Ok(returns) => returns,
                Err(_) => return read_failed(req, Some(viewer), unreadable(), None),
            },
            Ok((status, value)) if matches!(status.as_u16(), 400 | 404 | 409) => {
                let message = words(t, &value).unwrap_or_else(|| t.postage_return_missing().to_owned());
                return refused(req, viewer, StatusCode::NOT_FOUND, &message);
            }
            Ok((status, _)) if matches!(status.as_u16(), 401 | 403) => {
                return read_failed(req, Some(viewer), ApiError::Status { status, code: None, message: String::new() }, None);
            }
            // The order cannot be read either: a purchase in doubt still says what is known of it.
            _ => {
                let message = if outcome.unanswered { t.postage_return_unread() } else { t.postage_unavailable() };
                return refused(req, viewer, StatusCode::SERVICE_UNAVAILABLE, message);
            }
        },
    };
    // Once the order shows a label being bought or bought, that label says how the purchase stands.
    let unanswered = outcome.unanswered && returns.can_review;
    let screen = OrderScreen {
        can_manage: viewer.actor.can(FULFILLMENT_MANAGE),
        review: outcome.review.filter(|_| returns.can_review),
        form: outcome.form,
        errors: outcome.errors,
        unanswered,
        notice: outcome.notice,
        returns,
    };
    draw(req, viewer, outcome.status.unwrap_or(StatusCode::OK), &Screen::Order(Box::new(screen)))
}

fn draw(req: &Req, viewer: &Viewer, status: StatusCode, screen: &Screen) -> HtmlResult {
    let (t, c): (Pilot, ChannelsMsg) = (req.t(), req.t());
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={t.postage_return_title()} head="">
                <ReturnLabelPage t={t} c={c} screen={screen} />
            </Layout>
        },
    )
}

fn refused(req: &Req, viewer: &Viewer, status: StatusCode, message: &str) -> HtmlResult {
    let t: Pilot = req.t();
    let title = t.postage_return_title();
    req.page_with_status(
        status,
        html! { <Layout req={req} viewer={Some(viewer)} title={title} head="">{views::failed(title, message)}</Layout> },
    )
}
