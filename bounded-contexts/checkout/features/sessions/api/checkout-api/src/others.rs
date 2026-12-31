//! What a request of Checkout's asks the other contexts, and how their answers are heard: `errorCode` and
//! `errorMessage` of `route.ts`, over the clients that ask them there.

use crate::{session_change::INVALID, session_state::Stop};
use chase_sets_api_mounts::{Answer, Hosted, coerce};
use chase_sets_fulfillment_api::for_checkout::Setups;
use chase_sets_inventory_api::for_checkout::Holds;
use chase_sets_marketplace_api::for_checkout::Quotes;
use chase_sets_ordering_api::for_checkout::Previews;
use chase_sets_payments_api::for_checkout::Fees;
use chase_sets_settlement_api::for_checkout::Risks;
use serde_json::Value;

/// The codes a buyer hears as they were said. Any other refusal is one of Checkout's own.
const HEARD: [&str; 6] = [
    "account_sign_in_required",
    "cart_too_large",
    "payment_start_ambiguous",
    "payment_creation_in_progress",
    "payment_creation_rejected",
    "payment_declined",
];

pub struct Others {
    pub previews: Previews,
    pub holds: Holds,
    pub fees: Fees,
    pub quotes: Quotes,
    pub setups: Setups,
    pub risks: Risks,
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
        }
    }
}

/// What another context answered, or its refusal under the code it has here.
pub fn heard(answer: Answer) -> Result<Value, Stop> {
    if answer.status.is_success() {
        return Ok(answer.body);
    }
    let error = answer.body.get("error").filter(|error| error.is_object());
    let said = |name: &str| error.and_then(|error| error.get(name));
    let code = said("code").and_then(Value::as_str);
    let code = HEARD.into_iter().find(|heard| code == Some(heard));
    let message = said("message").and_then(coerce::string);
    let message = message.unwrap_or_else(|| format!("API error {}", answer.status.as_u16()));
    Err(Stop::refused(code.unwrap_or(INVALID), message))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;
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
                "API error 409",
            ),
            (json!({ "error": "no" }), INVALID, "API error 409"),
            (Value::Null, INVALID, "API error 409"),
        ] {
            let told = heard(Answer::new(StatusCode::CONFLICT, body.clone()));
            assert_eq!(told, Err(Stop::refused(code, message)), "{body}");
        }
        let hold = json!({ "holdId": "hld_1" });
        assert_eq!(
            heard(Answer::new(StatusCode::CREATED, hold.clone())),
            Ok(hold)
        );
    }
}
