//! Where one ready sales-channel order ships (Fulfillment's channel postage `ship-to`): the
//! marketplace's address beside the seller's correction, and the form that corrects it before the
//! order's label is bought. The marketplace's address is never changed. Fulfillment keeps the
//! correction, leaves the order out of any review made before it and refuses a change once a label
//! is bought or being bought; this host only sends the seller's change and renders what the API
//! says. Every form carries an attempt that names its change, so one sent twice changes nothing more.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/sales/shipments/postage/address?order=..` | the order's addresses and, for a seller who may buy labels, the forms that change where it ships |
//! | `POST /account/sales/shipments/postage/address?order=..` | saves the change, then the page; a refused change is drawn again with the reason and what was entered |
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
    clock::Clock,
    postage::{attempt_id, call, record_id, unreadable},
    text::{ChannelsMsg, Pilot},
    views::{self, Layout, ShipToPage},
};

/// The seller's correction and when they gave it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Correction {
    pub ship_to: Address,
    pub corrected_at: String,
}

/// Why the address cannot be changed here now, in the seller's words.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub reason: String,
    pub next_action: String,
}

/// Which address the order's label is bought to.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Standing {
    Marketplace,
    Corrected,
    /// The marketplace's address changed after the correction: no label until the seller chooses.
    MarketplaceChanged,
    /// The correction was deleted when its time ran out: no label until the seller enters it again
    /// or chooses the marketplace's address.
    CorrectionExpired,
}

impl Standing {
    /// No label is bought until the seller chooses where the order ships.
    pub fn undecided(self) -> bool {
        matches!(self, Standing::MarketplaceChanged | Standing::CorrectionExpired)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipTo {
    pub record_id: String,
    pub external_order_reference: String,
    pub provider_key: String,
    pub state: Standing,
    /// Absent when the marketplace is not giving the order's address now.
    #[serde(default)]
    pub marketplace: Option<Address>,
    #[serde(default)]
    pub correction: Option<Correction>,
    /// What the next change must name.
    pub revision: u64,
    /// Names the marketplace address shown, never the address. Every change sends it back, so a
    /// choice made while looking at an address the marketplace has since replaced is refused.
    #[serde(default)]
    pub basis: Option<String>,
    pub can_correct: bool,
    #[serde(default)]
    pub blocked: Option<Blocked>,
}

/// A change to where the order ships: the address entered, or `step` `marketplace` to go back to
/// the marketplace's. `attempt` names the change; `revision` and `basis` are the ones the page was
/// drawn from, which say what correction and what marketplace address the seller was looking at.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct AddressInput {
    pub attempt: String,
    pub revision: String,
    pub basis: String,
    pub step: String,
    pub name: String,
    pub line1: String,
    pub line2: String,
    pub city: String,
    pub state: String,
    pub postal_code: String,
}

impl AddressInput {
    /// The form's fields for an address already on record.
    pub fn of(address: &Address) -> Self {
        AddressInput {
            name: address.name.clone(),
            line1: address.line1.clone(),
            line2: address.line2.clone().unwrap_or_default(),
            city: address.city.clone(),
            state: address.state.clone(),
            postal_code: address.postal_code.clone(),
            ..Default::default()
        }
    }

    /// Whether this change goes back to the marketplace's address.
    pub fn to_marketplace(&self) -> bool {
        self.step == "marketplace"
    }
}

/// A change that was not saved, drawn again: what was entered and what was wrong with it. `again`
/// keeps its attempt, for a change whose answer never came: sent again, it is the same change.
pub struct Draft {
    pub input: AddressInput,
    pub errors: Errors,
    pub again: bool,
}

/// What the page shows.
pub struct Screen {
    pub ship_to: ShipTo,
    /// This seller may change where the order ships.
    pub can_manage: bool,
    /// The change before this page was saved.
    pub saved: bool,
    /// What the address form starts from: what was entered when the last change was not saved,
    /// otherwise the address the label would be bought to. It carries the form's attempt, and the
    /// revision and basis every form on the page names.
    pub form: AddressInput,
    /// What was wrong with the address entered.
    pub errors: Errors,
    /// The attempt of the form that goes back to the marketplace's address.
    pub back: String,
    /// The attempt of the form that keeps the correction over the marketplace's changed address.
    pub keep: String,
    /// Why the last change was not saved.
    pub notice: Option<String>,
}

impl Screen {
    /// The page for the order as it stands and what came of the last change. A change whose answer
    /// never came keeps its attempt in the form it was sent from; every other form names a new one.
    fn of(ship_to: ShipTo, can_manage: bool, saved: bool, draft: Option<Draft>, notice: Option<String>) -> Self {
        let unanswered = |to_marketplace: bool| {
            draft
                .as_ref()
                .filter(|draft| draft.again && draft.input.to_marketplace() == to_marketplace)
                .map_or_else(new_attempt, |draft| draft.input.attempt.clone())
        };
        let (back, attempt) = (unanswered(true), unanswered(false));
        let standing = ship_to.correction.as_ref().map(|correction| &correction.ship_to).or(ship_to.marketplace.as_ref());
        let (mut form, errors) = match draft.filter(|draft| !draft.input.to_marketplace()) {
            Some(draft) => (draft.input, draft.errors),
            None => (standing.map(AddressInput::of).unwrap_or_default(), Errors::new()),
        };
        form.attempt = attempt;
        form.revision = ship_to.revision.to_string();
        form.basis = ship_to.basis.clone().unwrap_or_default();
        Screen { ship_to, can_manage, saved, form, errors, back, keep: new_attempt(), notice }
    }
}

/// Whether this is the name an address read gives a marketplace address: a SHA-256 digest in hex.
fn basis_name(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A new attempt, which names one change.
fn new_attempt() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// What came of the change this page follows.
#[derive(Default)]
struct Outcome {
    status: Option<StatusCode>,
    saved: bool,
    draft: Option<Draft>,
    notice: Option<String>,
}

pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageAddress<'_>>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let Some(order) = route.order.filter(|order| record_id(order)) else {
        return refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_address_missing());
    };
    let outcome = Outcome { saved: route.saved.is_some(), ..Default::default() };
    show(&req, &viewer, &config, &headers, &order, outcome).await
}

/// Saves a change to where the order ships. Fulfillment saves each attempt once, so sending the
/// form again is safe. A saved change returns to the page; any other answer draws the page as the
/// order now stands, with the reason and what was entered.
pub(crate) async fn save(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageAddress<'_>>,
    Form(input): Form<AddressInput>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let Some(order) = route.order.filter(|order| record_id(order)) else {
        return refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_address_missing());
    };
    let (true, Ok(revision)) = (attempt_id(&input.attempt) && basis_name(&input.basis), input.revision.parse::<u64>()) else {
        return refused(&req, &viewer, StatusCode::BAD_REQUEST, t.postage_unavailable());
    };
    let entered = |text: &str| text.trim().to_owned();
    let ship_to = if input.to_marketplace() {
        Value::Null
    } else {
        let mut address = json!({
            "name": entered(&input.name),
            "line1": entered(&input.line1),
            "city": entered(&input.city),
            "state": entered(&input.state),
            "postalCode": entered(&input.postal_code),
            "country": "US",
        });
        if !input.line2.trim().is_empty() {
            address["line2"] = json!(entered(&input.line2));
        }
        address
    };
    let body = json!({
        "recordId": order, "attempt": input.attempt, "revision": revision, "basis": input.basis, "shipTo": ship_to
    });
    let draft = |errors: Errors, again: bool| Some(Draft { input: input.clone(), errors, again });
    let outcome = match call(&config, &headers, "ship-to/correct", &body).await {
        Ok((status, _)) if status.is_success() => {
            return req.redirect(&url::PostageAddress { order: Some(&order), saved: Some("1") });
        }
        Ok((StatusCode::BAD_REQUEST, value)) if value["error"]["code"] == "address_invalid" => Outcome {
            status: Some(StatusCode::BAD_REQUEST),
            draft: draft(invalid(t, &value), false),
            notice: words(t, &value),
            ..Default::default()
        },
        // Changed here or on the marketplace since the page was drawn, or a label is bought or being
        // bought: the page says how it stands now, and its forms name what it shows now.
        Ok((StatusCode::CONFLICT, value)) => Outcome {
            status: Some(StatusCode::CONFLICT),
            draft: draft(Errors::new(), false),
            notice: Some(words(t, &value).unwrap_or_else(|| t.postage_unavailable().to_owned())),
            ..Default::default()
        },
        Ok((status, _)) if matches!(status.as_u16(), 400 | 404) => {
            return refused(&req, &viewer, status, t.postage_address_missing());
        }
        Ok((status, _)) if matches!(status.as_u16(), 401 | 403) => {
            return read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None);
        }
        // No answer, or one that does not say what happened: the same change can be sent again.
        _ => Outcome {
            status: Some(StatusCode::SERVICE_UNAVAILABLE),
            draft: draft(Errors::new(), true),
            notice: Some(t.postage_address_unconfirmed().to_owned()),
            ..Default::default()
        },
    };
    show(&req, &viewer, &config, &headers, &order, outcome).await
}

/// The parts of the address the API refused, each marked on its field.
fn invalid(t: Pilot, value: &Value) -> Errors {
    let f = AddressInput::FIELDS;
    invalid_parts(t, value, [f.name, f.line1, f.line2, f.city, f.state, f.postal_code])
}

/// The same for any form that takes an address: its name, street, second line, city, state and ZIP
/// code fields.
pub(crate) fn invalid_parts(t: Pilot, value: &Value, fields: [FieldName<String>; 6]) -> Errors {
    let [name, line1, line2, city, state, postal_code] = fields;
    let mut errors = Errors::new();
    for part in value["invalid"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        match part {
            "name" => errors.add(name, t.postage_address_enter()),
            "line1" => errors.add(line1, t.postage_address_enter()),
            "line2" => errors.add(line2, t.postage_address_shorten()),
            "city" => errors.add(city, t.postage_address_enter()),
            "state" => errors.add(state, t.postage_address_state_wrong()),
            "postalCode" => errors.add(postal_code, t.postage_address_zip_wrong()),
            _ => {}
        }
    }
    errors
}

/// What the API said and what to do about it, as one sentence pair.
pub(crate) fn words(t: Pilot, value: &Value) -> Option<String> {
    let error = &value["error"];
    let (reason, action) = (error["message"].as_str()?, error["nextAction"].as_str()?);
    Some(t.postage_recovery(crate::text::pilot::PostageRecovery { reason, action }).to_string())
}

/// Reads where the order ships as it stands and draws it, with what came of the last change.
async fn show(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, order: &str, outcome: Outcome) -> HtmlResult {
    let t: Pilot = req.t();
    let c: ChannelsMsg = req.t();
    match call(config, headers, "ship-to", &json!({ "recordId": order })).await {
        Ok((status, value)) if status.is_success() => match serde_json::from_value::<ShipTo>(value) {
            Ok(ship_to) => {
                let can_manage = viewer.actor.can(FULFILLMENT_MANAGE);
                let screen = Screen::of(ship_to, can_manage, outcome.saved, outcome.draft, outcome.notice);
                req.page_with_status(
                    outcome.status.unwrap_or(StatusCode::OK),
                    html! {
                        <Layout req={req} viewer={Some(viewer)} title={t.postage_address_title()} head="">
                            <ShipToPage t={t} c={c} clock={Clock::of(req)} screen={&screen} />
                        </Layout>
                    },
                )
            }
            Err(_) => read_failed(req, Some(viewer), unreadable(), None),
        },
        // The order is not among this seller's orders to ship.
        Ok((status, value)) if matches!(status.as_u16(), 400 | 404 | 409) => {
            let message = words(t, &value).unwrap_or_else(|| t.postage_address_missing().to_owned());
            refused(req, viewer, StatusCode::NOT_FOUND, &message)
        }
        Ok((StatusCode::SERVICE_UNAVAILABLE, value)) => {
            let message = words(t, &value).unwrap_or_else(|| t.postage_unavailable().to_owned());
            refused(req, viewer, StatusCode::SERVICE_UNAVAILABLE, &message)
        }
        Ok((status, _)) => read_failed(req, Some(viewer), ApiError::Status { status, code: None, message: String::new() }, None),
        Err(()) => refused(req, viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable()),
    }
}

fn refused(req: &Req, viewer: &Viewer, status: StatusCode, message: &str) -> HtmlResult {
    let t: Pilot = req.t();
    let title = t.postage_address_title();
    req.page_with_status(
        status,
        html! { <Layout req={req} viewer={Some(viewer)} title={title} head="">{views::failed(title, message)}</Layout> },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_form_starts_from_the_address_on_record() {
        let address: Address = serde_json::from_value(json!({
            "name":"Synthetic Recipient","line1":"1 Test St","city":"Chicago","state":"IL","postalCode":"60601","country":"US"
        }))
        .unwrap();
        let input = AddressInput::of(&address);
        assert_eq!((input.name.as_str(), input.line2.as_str(), input.postal_code.as_str()), ("Synthetic Recipient", "", "60601"));
        assert!(!input.to_marketplace() && input.attempt.is_empty());
    }

    #[test]
    fn a_basis_is_a_digest_and_never_an_address() {
        assert!(basis_name(&"0f".repeat(32)));
        for other in ["", "1 Test St", &"0F".repeat(32), &"0f".repeat(31), &"0g".repeat(32)] {
            assert!(!basis_name(other), "{other}");
        }
    }
}
