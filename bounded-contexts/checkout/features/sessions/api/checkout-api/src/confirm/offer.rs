//! A checkout that ends in an Offer: `submitPurchaseIntentThroughMarketplace` and `recordOfferSubmitted`. The Offer
//! is named after its session, so whoever asks again finds the same one.

use super::{Confirming, Halt, OFFER_TAKEN, listed};
use crate::{
    Row,
    cart_state::event,
    receipts::Receipts,
    session_change::INVALID,
    session_state::{State, Stop, says},
};
use chase_sets_api_mounts::{Answer, Failed, Question, coerce};
use chase_sets_event_store::{NewEvent, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub(crate) const NO_ADDRESS: &str =
    "Shipping destination is required before checkout can place purchase intent.";
pub(crate) const NO_LINE: &str = "Purchase intent requires one checkout line.";
pub(crate) const NO_PRICE: &str = "Purchase intent requires a complete Offer amount and currency.";
/// What Marketplace says of one it has already.
pub(crate) const KNOWN: &str = "Offer has already been submitted.";
/// The least a name of an attempt has.
const NAME_LENGTH: usize = 22;

pub(crate) const CANCELLED: &str = "Cancelled checkout sessions cannot place purchase intent.";
pub(crate) const UNADDRESSED: &str =
    "Checkout requires a shipping address before purchase intent is placed.";
pub(crate) const NO_OFFER: &str = "Only offer-intent checkout can record a submitted offer.";
pub(crate) const ORDERED: &str = "Purchase intent cannot be placed after orders are created.";
pub(crate) const PAID: &str = "Purchase intent cannot be placed after payment starts.";
pub(crate) const UNNAMED: &str = "Checkout must record the submitted offer.";

impl Confirming<'_> {
    pub(super) async fn offered(&self, session: &Row) -> Result<Answer, Halt> {
        let id = named(self.who.session);
        let body = asked(session, &id)?;
        let question = Question {
            body: Some(&body),
            ..Question::default()
        };
        let told = self.others.offer.ask(&self.asker, question).await?;
        let mut receipts = Receipts::default();
        let offer = if told.status.is_success() {
            receipts.add(&Receipts::heard(&told));
            let said = ["id", "offer_id"].map(|name| told.body.get(name));
            let said = said.into_iter().flatten().find(|said| !said.is_null());
            match said {
                Some(said) => {
                    coerce::string(said).ok_or_else(|| Failed("an Offer cannot be named".into()))?
                }
                None => id,
            }
        } else if is_known(told.status, &told.body) {
            id
        } else {
            return Err(Halt::heard(told));
        };
        let decide = |state: &State| decided(state, &offer, &now());
        let (session, stored) = self.who.change(decide).await?;
        receipts.add(&Receipts::of_stored(&stored));
        Ok(Answer::ok(receipts.onto(json!({
            "offer_id": offer,
            "status": OFFER_TAKEN,
            "session": session,
        }))))
    }
}

/// `offerIdForCheckoutSession`
fn named(session: &str) -> String {
    let rest = session.strip_prefix("chk");
    let rest = rest.map(|rest| rest.strip_prefix('_').unwrap_or(rest));
    format!("off_{}", rest.unwrap_or(session))
}

fn is_known(status: StatusCode, body: &Value) -> bool {
    let message = body["error"]["message"].as_str();
    status == StatusCode::BAD_REQUEST && message.is_some_and(|message| message.contains(KNOWN))
}

/// What Marketplace is asked for.
fn asked(session: &Row, id: &str) -> Result<Value, Halt> {
    let refused = |message: &str| Halt::refused(INVALID, message);
    let address = session.get("shipping_address");
    let address = address.filter(|address| says(Some(address)));
    let address = address.ok_or_else(|| refused(NO_ADDRESS))?;
    let line = listed(session, "lines").first();
    let line = line.ok_or_else(|| refused(NO_LINE))?;
    let text = |name: &str| js::trim(line[name].as_str().unwrap_or_default());
    let amount = text("offerPriceAmount");
    let currency = text("offerPriceCurrencyCode").to_uppercase();
    let is_currency = currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_uppercase());
    if amount.is_empty() || !is_currency {
        return Err(refused(NO_PRICE));
    }
    let mut body = json!({
        "offerId": id,
        "attemptId": format!("{id:_<NAME_LENGTH$}"),
    });
    for name in [
        "catalogItemId",
        "productId",
        "itemTitle",
        "itemSubtitle",
        "selectedOptions",
        "productSummary",
    ] {
        if let Some(said) = line.get(name) {
            body[name] = said.clone();
        }
    }
    body["shippingDestinationSnapshot"] = address.clone();
    body["priceAmount"] = amount.into();
    body["priceCurrencyCode"] = currency.into();
    body["quantityRequested"] = line["quantity"].clone();
    Ok(body)
}

/// `RecordOfferSubmitted` of `decideCheckoutSession`
fn decided(state: &State, offer: &str, at: &str) -> Result<Option<NewEvent>, Stop> {
    let from = state.get("sourceType");
    let address = state.get("shippingAddress");
    for (is_so, message) in [
        (state.get("cancelledAt") != Some(&Value::Null), CANCELLED),
        (address.is_none_or(Value::is_null), UNADDRESSED),
        (from.is_none_or(|from| from != "offer-intent"), NO_OFFER),
        (!state.list("orderIds")?.is_empty(), ORDERED),
        (says(state.get("paymentId")), PAID),
    ] {
        if is_so {
            return Err(Stop::refused(INVALID, message));
        }
    }
    if says(state.get("submittedOfferId")) {
        return Ok(None);
    }
    let offer = js::trim(offer);
    if offer.is_empty() {
        return Err(Stop::refused(INVALID, UNNAMED));
    }
    let data = json!({ "sessionId": state.get("sessionId"), "offerId": offer, "recordedAt": at });
    Ok(Some(event("checkout.session.offer-submitted", data)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::tests::session;

    fn row(line: Value) -> Row {
        let row = json!({ "shipping_address": { "name": "Ada" }, "lines": [line] });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn an_offer_is_named_after_its_checkout() {
        for (session, offer) in [
            ("chk_1", "off_1"),
            ("chk1", "off_1"),
            ("x_1", "off_x_1"),
            ("chk__1", "off__1"),
        ] {
            assert_eq!(named(session), offer);
        }
        let line = json!({
            "catalogItemId": "cat_1", "itemTitle": "A card", "itemSubtitle": null, "quantity": 2, "listingId": "l",
            "offerPriceAmount": " 5.00 ", "offerPriceCurrencyCode": "usd",
        });
        assert_eq!(
            asked(&row(line), "off_1").unwrap().to_string(),
            concat!(
                r#"{"offerId":"off_1","attemptId":"off_1_________________","catalogItemId":"cat_1","#,
                r#""itemTitle":"A card","itemSubtitle":null,"shippingDestinationSnapshot":{"name":"Ada"},"#,
                r#""priceAmount":"5.00","priceCurrencyCode":"USD","quantityRequested":2}"#
            )
        );
    }

    #[test]
    fn an_offer_without_a_price_is_not_asked_for() {
        for line in [
            json!({ "offerPriceAmount": " ", "offerPriceCurrencyCode": "USD" }),
            json!({ "offerPriceAmount": "5.00", "offerPriceCurrencyCode": "US" }),
            json!({ "offerPriceAmount": "5.00" }),
        ] {
            let told = asked(&row(line.clone()), "off_1").unwrap_err();
            let is_it = matches!(&told, Halt::Refused { message, .. } if message == NO_PRICE);
            assert!(is_it, "{line}");
        }
    }

    #[test]
    fn only_an_offer_that_is_there_counts_as_taken() {
        let body = |message: &str| json!({ "error": { "code": INVALID, "message": message } });
        assert!(is_known(StatusCode::BAD_REQUEST, &body(KNOWN)));
        assert!(!is_known(StatusCode::CONFLICT, &body(KNOWN)));
        assert!(!is_known(StatusCode::BAD_REQUEST, &body("No price.")));
        assert!(!is_known(StatusCode::BAD_REQUEST, &Value::Null));
    }

    #[test]
    fn an_offer_is_recorded_once() {
        let address = json!({ "shippingAddress": { "name": "Ada" }, "selectedAt": "T2" });
        let sent = ("shipping-address-set", address);
        let mut state = session("offer-intent", std::slice::from_ref(&sent));
        let taken = decided(&state, " off_1 ", "T9").unwrap().unwrap();
        assert_eq!(taken.kind, "checkout.session.offer-submitted");
        assert_eq!(
            taken.payload.to_string(),
            r#"{"sessionId":"chk_1","offerId":"off_1","recordedAt":"T9"}"#
        );
        let data = taken.payload.as_object().unwrap();
        state
            .take("checkout.session.offer-submitted", data)
            .unwrap();
        assert!(decided(&state, "off_1", "T9").unwrap().is_none());
        let cancelled = json!({ "cancelledAt": "T2", "releasedReservationIds": [] });
        let cancelled = [sent.clone(), ("cancelled", cancelled)];
        for (state, message) in [
            (session("offer-intent", &[]), UNADDRESSED),
            (session("buy-now", std::slice::from_ref(&sent)), NO_OFFER),
            (session("offer-intent", &cancelled), CANCELLED),
        ] {
            let told = decided(&state, "off_1", "T9").err();
            assert_eq!(told, Some(Stop::refused(INVALID, message)));
        }
        let told = decided(&session("offer-intent", &[sent]), " ", "T9").err();
        assert_eq!(told, Some(Stop::refused(INVALID, UNNAMED)));
    }
}
