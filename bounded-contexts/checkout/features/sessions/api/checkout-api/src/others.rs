//! What a request of Checkout's asks the other contexts, and how their answers are heard: `refusalOf` of
//! `route.ts`, over the clients that ask them there.

use crate::{session_change::INVALID, session_state::Stop};
use chase_sets_api_mounts::{Answer, AskedRoute, Context, Failed, Hosted};
use chase_sets_auth_api::for_checkout::Contacts;
use chase_sets_fulfillment_api::for_checkout::Setups;
use chase_sets_inventory_api::for_checkout::Holds;
use chase_sets_marketplace_api::for_checkout::{Quotes, Sales};
use chase_sets_ordering_api::for_checkout::Previews;
use chase_sets_payments_api::for_checkout::Fees;
use chase_sets_projection_runner::js;
use chase_sets_settlement_api::for_checkout::Risks;
use http::{Method, StatusCode};
use serde_json::Value;

/// Every context whose routes are asked while a buyer confirms. What each of them reads and is set with, Checkout
/// names as its own.
pub const ASKED: [&Context; 4] = [
    &chase_sets_inventory_api::CONTEXT,
    &chase_sets_ordering_api::CONTEXT,
    &chase_sets_marketplace_api::CONTEXT,
    &chase_sets_payments_api::CONTEXT,
];

/// The codes a buyer hears as they were said. Any other refusal is one of Checkout's own.
const HEARD: [&str; 7] = [
    "account_sign_in_required",
    "active_payment_exists_for_order_set",
    "cart_too_large",
    "payment_start_ambiguous",
    "payment_creation_in_progress",
    "payment_creation_rejected",
    "payment_declined",
];
/// What is said of a refusal that says nothing itself.
pub(crate) const WORDLESS: &str = "That didn't work. Check your checkout, then try again.";

pub struct Others {
    pub previews: Previews,
    pub holds: Holds,
    pub fees: Fees,
    pub quotes: Quotes,
    pub setups: Setups,
    pub risks: Risks,
    pub sales: Sales,
}

/// What only a confirmation asks. An agent's checkout asks `Others` and never confirms, so its mount needs none of
/// the databases and settings behind these.
pub struct AskedRoutes {
    pub contacts: Contacts,
    /// Where stock is held, for one line or for several, and what became of a try at it.
    pub hold: AskedRoute,
    pub hold_all: AskedRoute,
    pub hold_attempt: AskedRoute,
    /// The orders a checkout became already, and where they are made.
    pub orders: AskedRoute,
    pub order: AskedRoute,
    /// Where an Offer is submitted.
    pub offer: AskedRoute,
    /// Whether orders can be paid for, and where their payment starts.
    pub payable: AskedRoute,
    pub payment: AskedRoute,
    /// How far the payment of a checkout has come.
    pub payment_start: AskedRoute,
}

impl Others {
    /// # Panics
    /// When the host lacks a database the context reads, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            previews: Previews::new(hosted),
            holds: Holds::new(hosted),
            fees: Fees::new(hosted),
            quotes: Quotes::new(hosted),
            setups: Setups::new(hosted),
            risks: Risks::new(hosted),
            sales: Sales::new(hosted),
        }
    }
}

impl AskedRoutes {
    /// # Panics
    /// As [`Others::new`] does, for what each of [`ASKED`] reads.
    pub fn new(hosted: &Hosted) -> Self {
        let [inventory, ordering, marketplace, payments] = ASKED;
        let read = |context, path| AskedRoute::new(hosted, context, &Method::GET, path);
        let change = |context, path| AskedRoute::new(hosted, context, &Method::POST, path);
        Self {
            contacts: Contacts::new(hosted),
            hold: change(inventory, "/api/inventory/checkout-reservations"),
            hold_all: change(inventory, "/api/inventory/checkout-reservations/batch"),
            hold_attempt: read(inventory, "/api/inventory/mutation-attempts/{id}"),
            orders: read(
                ordering,
                "/api/marketplace/account/purchases/checkout/orders",
            ),
            order: change(ordering, "/api/marketplace/account/purchases/checkout"),
            offer: change(marketplace, "/api/marketplace/account/offers/submitted"),
            payable: read(payments, "/api/marketplace/account/checkout/status"),
            payment: change(payments, "/api/marketplace/account/payments"),
            payment_start: read(
                payments,
                "/api/marketplace/account/checkout/payment-start/{sessionId}",
            ),
        }
    }
}

/// What another context answered, or its refusal under the code it has here. One that answered nothing of use has
/// failed, and its buyer is not told what it said.
pub fn heard(answer: Answer) -> Result<Value, Stop> {
    if answer.status.is_success() {
        return Ok(answer.body);
    }
    Err(refusal(answer.status, &answer.body))
}

/// What an answer that is none means for whoever asked.
pub fn refusal(status: StatusCode, body: &Value) -> Stop {
    let error = body.get("error").filter(|error| error.is_object());
    let said = |name: &str| error.and_then(|error| error.get(name));
    let code = said("code").and_then(Value::as_str);
    let code = HEARD.into_iter().find(|heard| code == Some(heard));
    let is_refused = status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT;
    let is_told = body.is_object() || body.is_array();
    if !is_told || !is_refused && code.is_none() {
        return Failed(format!("another context answered {status}")).into();
    }
    let message = said("message").and_then(Value::as_str);
    let message = message.filter(|message| !js::trim(message).is_empty());
    let message = message.unwrap_or(WORDLESS).to_owned();
    Stop::refused(code.unwrap_or(INVALID), message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_refusal_of_another_context_is_heard_as_the_typescript_hears_it() {
        for (body, code, message) in [
            (
                json!({ "error": { "code": "cart_too_large", "message": "Too large." } }),
                "cart_too_large",
                "Too large.",
            ),
            (
                json!({ "error": { "code": "not_found", "message": "Hold not found." } }),
                INVALID,
                "Hold not found.",
            ),
            (
                json!({ "error": { "code": "payment_declined" } }),
                "payment_declined",
                WORDLESS,
            ),
            (json!({ "error": { "message": " \n" } }), INVALID, WORDLESS),
            (json!({ "error": { "message": 7 } }), INVALID, WORDLESS),
            (json!({ "error": "no" }), INVALID, WORDLESS),
            (json!([]), INVALID, WORDLESS),
        ] {
            let told = heard(Answer::new(StatusCode::CONFLICT, body.clone()));
            assert_eq!(told, Err(Stop::refused(code, message)), "{body}");
        }
        let declined = json!({ "error": { "code": "payment_declined", "message": "No." } });
        for status in [
            StatusCode::REQUEST_TIMEOUT,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::SERVICE_UNAVAILABLE,
        ] {
            let body = json!({ "error": { "code": "not_found", "message": "A detail." } });
            let told = heard(Answer::new(status, body));
            let why = format!("another context answered {status}");
            assert_eq!(told, Err(Stop::Failed(Failed(why))));
            let told = heard(Answer::new(status, declined.clone()));
            assert_eq!(told, Err(Stop::refused("payment_declined", "No.")));
        }
        for body in [Value::Null, json!("no")] {
            let told = heard(Answer::new(StatusCode::CONFLICT, body.clone()));
            assert!(matches!(told, Err(Stop::Failed(_))), "{body}");
        }
        let hold = json!({ "holdId": "hld_1" });
        assert_eq!(
            heard(Answer::new(StatusCode::CREATED, hold.clone())),
            Ok(hold)
        );
    }
}
