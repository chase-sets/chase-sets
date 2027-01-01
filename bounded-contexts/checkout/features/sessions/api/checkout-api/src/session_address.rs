//! Where a checkout is sent: `shipping-address` of `route.ts`, with `address-verification.ts` and
//! `setShippingAddress`. EasyPost is asked whether mail can be delivered there before the session is looked at, as
//! the TypeScript does.

use crate::{
    Row,
    cart_state::event,
    delivered_quote::unserved,
    session_change::{CANCELLED, Chooser, INVALID, TOO_LARGE, unreadable},
    session_preview,
    session_state::{State, Stop, says},
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_easypost::{
    Address, EasyPost,
    choice::{self, Decision, Judged, Verdict},
};
use chase_sets_event_store::{NewEvent, Stored, now};
use http::StatusCode;
use serde_json::{Map, Value, json};

pub(crate) const UNDELIVERABLE: &str = "shipping_address_undeliverable";
pub(crate) const NOT_DELIVERED: &str = "We could not verify this as a deliverable address. Use a deliverable shipping address before continuing.";
pub(crate) const SUGGESTED: &str = "We found a standardized version of this address. Choose the suggested address or confirm the address as entered.";
pub(crate) const ORDERED: &str = "Shipping address cannot change after orders are created.";
pub(crate) const OFFERED: &str = "Shipping address cannot change after purchase intent is placed.";
const TOO_LONG: &str = "payload_too_large";
const NOT_KEPT: &str = "This address is too long to be kept.";

/// `body` is None for one that is no JSON, which names no address.
pub async fn send(
    who: &Chooser<'_>,
    easypost: &EasyPost,
    body: Option<Value>,
) -> Result<Answer, Failed> {
    let body = body.unwrap_or_else(|| json!({}));
    match sent(who, easypost, &body).await {
        Ok(Sent::Kept(..)) => Ok(Answer::ok(
            json!({ "session_id": who.session, "status": "shipping-address-selected" }),
        )),
        Ok(Sent::Asked(choice)) => Ok(Answer::new(StatusCode::CONFLICT, choice)),
        Err(Stop::Refused { code, message }) => {
            Ok(Answer::error(StatusCode::BAD_REQUEST, code, &message))
        }
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// What became of an address.
pub(crate) enum Sent {
    /// It is the session's, which is this now, with what was stored of it.
    Kept(Row, Vec<Stored>),
    /// The buyer has to choose first, and from what.
    Asked(Value),
}

pub(crate) async fn sent(
    who: &Chooser<'_>,
    easypost: &EasyPost,
    body: &Value,
) -> Result<Sent, Stop> {
    if body.is_null() {
        return Err(unreadable());
    }
    let said = body.get("shippingAddress").unwrap_or(&Value::Null);
    let said = session_preview::address(said)?;
    let decision = body.get("addressVerificationDecision");
    let decision = decision.and_then(Value::as_str).and_then(Decision::named);
    match placed(who, easypost, &said, decision).await {
        Ok(Ok((session, stored))) => Ok(Sent::Kept(session, stored)),
        Ok(Err(suggested)) => {
            let choice = asked_back(&said["shippingAddressId"], &suggested);
            Ok(Sent::Asked(choice))
        }
        // It is not the cart that is too large here.
        Err(Stop::Refused { code, .. }) if code == TOO_LARGE => {
            Err(Stop::refused(TOO_LONG, NOT_KEPT))
        }
        Err(stop) => Err(stop),
    }
}

/// `setShippingAddress`: the session with the address and what was stored of it, or the address that EasyPost
/// suggests instead, which its buyer has to choose first.
pub(crate) async fn placed(
    who: &Chooser<'_>,
    easypost: &EasyPost,
    said: &Value,
    decision: Option<Decision>,
) -> Result<Result<(Row, Vec<Stored>), Box<Judged>>, Stop> {
    let address = address(said);
    // Whatever EasyPost fails with, the address is taken as it is.
    let checked = easypost.check(&address).await.ok();
    let judged = match choice::judged(address, checked, decision, &now()) {
        Verdict::Undeliverable => return Err(Stop::refused(UNDELIVERABLE, NOT_DELIVERED)),
        Verdict::Choice(suggested) => return Ok(Err(suggested.into())),
        Verdict::Accepted(judged) => judged,
    };
    if let Some((code, message)) = unserved(&judged.json()) {
        return Err(Stop::refused(code, message));
    }
    let kept = judged.kept().map_err(|part| Failed(part.into()))?;
    let kept = with_id(&said["shippingAddressId"], kept);
    let changed = who.change(|state| decided(state, &kept, &now()).map(Some));
    changed.await.map(Ok)
}

/// The parts of an address that was read already.
fn address(said: &Value) -> Address {
    let some = |name: &str| said[name].as_str().map(str::to_owned);
    let text = |name: &str| some(name).unwrap_or_default();
    Address {
        name: text("name"),
        company: some("company"),
        line1: text("line1"),
        line2: some("line2"),
        city: text("city"),
        state: text("state"),
        postal_code: text("postalCode"),
        country: text("country"),
        phone: some("phone"),
        email: some("email"),
    }
}

/// The address with the name it has in the buyer's own list, if it is from there.
fn with_id(id: &Value, address: Value) -> Value {
    let mut named = Map::from_iter([("shippingAddressId".to_owned(), id.clone())]);
    if let Value::Object(address) = address {
        named.extend(address);
    }
    named.into()
}

/// `addressVerificationChoiceResponse`
fn asked_back(id: &Value, suggested: &Judged) -> Value {
    json!({
        "error": { "code": "address_standardization_suggested", "message": SUGGESTED },
        "suggestedAddress": with_id(id, suggested.json()),
        "verification": suggested.verification,
        "messages": suggested.verification["messages"],
    })
}

/// `SetShippingAddress` of `decideCheckoutSession`
fn decided(state: &State, address: &Value, at: &str) -> Result<NewEvent, Stop> {
    for (is_so, message) in [
        (state.get("cancelledAt") != Some(&Value::Null), CANCELLED),
        (!state.list("orderIds")?.is_empty(), ORDERED),
        (says(state.get("submittedOfferId")), OFFERED),
    ] {
        if is_so {
            return Err(Stop::refused(INVALID, message));
        }
    }
    let data = json!({
        "sessionId": state.get("sessionId"),
        "shippingAddress": address,
        "selectedAt": at,
    });
    Ok(event("checkout.session.shipping-address-set", data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::tests::session;

    fn home() -> Value {
        json!({
            "shippingAddressId": "adr_1", "name": " Ada Example ", "line1": "1 Main St", "city": "Bend",
            "state": "or", "postalCode": "97701", "phone": "",
        })
    }

    fn kept() -> Value {
        let said = session_preview::address(&home()).unwrap();
        let verdict = choice::judged(address(&said), None, None, "T8");
        let Verdict::Accepted(judged) = verdict else {
            panic!("an address nobody could ask about is taken");
        };
        with_id(&said["shippingAddressId"], judged.kept().unwrap())
    }

    #[test]
    fn an_address_is_kept_with_its_name_and_what_was_said_of_it() {
        let event = decided(&session("cart", &[]), &kept(), "T9").unwrap();
        assert_eq!(event.kind, "checkout.session.shipping-address-set");
        assert_eq!(
            event.payload.to_string(),
            concat!(
                r#"{"sessionId":"chk_1","shippingAddress":{"shippingAddressId":"adr_1","name":"Ada Example","#,
                r#""company":null,"line1":"1 Main St","line2":null,"city":"Bend","state":"OR","#,
                r#""postalCode":"97701","country":"US","phone":null,"email":null,"verification":{"#,
                r#""status":"unverified","source":"easypost","checkedAt":"T8","#,
                r#""buyerDecision":"provider-unavailable","messages":["Address verification was unavailable; "#,
                r#"accepted without provider confirmation."]}},"selectedAt":"T9"}"#
            )
        );
    }

    #[test]
    fn a_session_that_went_on_keeps_its_address() {
        let cancelled = json!({ "cancelledAt": "T2", "releasedReservationIds": [] });
        for (kind, data, message) in [
            ("cancelled", cancelled, CANCELLED),
            ("orders-created", json!({ "orderIds": ["ord_1"] }), ORDERED),
            ("offer-submitted", json!({ "offerId": "off_1" }), OFFERED),
        ] {
            let told = decided(&session("buy-now", &[(kind, data)]), &kept(), "T9");
            assert_eq!(told.err(), Some(Stop::refused(INVALID, message)), "{kind}");
        }
    }
}
