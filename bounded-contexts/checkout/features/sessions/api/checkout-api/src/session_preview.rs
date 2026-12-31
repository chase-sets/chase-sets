//! What a checkout would come to, asked of Ordering and kept with the session: `fulfillment-preview` of
//! `route.ts`, `recordCheckoutFulfillmentPreviewSnapshot` and `previewCheckoutFulfillmentThroughOrdering`.
//! A preview the caller sends is never read.

use crate::{
    Row,
    cart_state::event,
    others::{Others, heard},
    session_change::{CANCELLED, Chooser, INVALID, NO_TEXT, with_commits},
    session_state::{NOT_FOUND, State, Stop, says},
    sessions,
};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_event_store::{NewEvent, Stored, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

const REQUIRED: &str = "fulfillment_preview_required";
pub(crate) const NO_REVISION: &str = "Fulfillment preview must include a revision.";
pub(crate) const ORDERED: &str = "Fulfillment preview cannot change after orders are created.";
pub(crate) const OFFERED: &str =
    "Fulfillment preview cannot change after purchase intent is placed.";
pub(crate) const MISMATCHED: &str =
    "Fulfillment preview snapshot must match the recorded fulfillment preview revision.";
pub(crate) const NO_ADDRESS_ID: &str = "shippingAddressId must start with adr_.";

/// What a preview is asked for, where that is not what the session says.
#[derive(Default)]
pub struct Asked<'a> {
    pub revision: &'a str,
    pub option: Option<&'a str>,
    pub address: Option<Value>,
}

/// `body` is None for one that is no JSON, which asks for nothing.
pub async fn preview(
    who: &Chooser<'_>,
    others: &Others,
    body: Option<Value>,
) -> Result<Answer, Failed> {
    let stored = match previewed(who, others, &body.unwrap_or_default()).await {
        Ok(Some(stored)) => stored,
        Ok(None) => {
            let answer = Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND);
            return Ok(answer);
        }
        Err(Stop::Failed(failed)) => return Err(failed),
        Err(Stop::Refused { code, message }) => {
            return Ok(Answer::error(StatusCode::BAD_REQUEST, code, &message));
        }
    };
    let told = json!({ "session_id": who.session, "status": "fulfillment-preview-recorded" });
    Ok(Answer::ok(with_commits(told, &stored)))
}

/// None for a session that is not the buyer's.
async fn previewed(
    who: &Chooser<'_>,
    others: &Others,
    body: &Value,
) -> Result<Option<Vec<Stored>>, Stop> {
    let Some(session) = sessions::read(who.db, who.buyer, who.session).await? else {
        return Ok(None);
    };
    let revision = body.get("fulfillmentPreviewRevision");
    let revision = js::trim(revision.and_then(Value::as_str).unwrap_or_default());
    let (option, address) = (body.get("shippingOption"), body.get("shippingAddress"));
    if option.is_none() && address.is_none() {
        if revision.is_empty() {
            return Err(Stop::refused(REQUIRED, NO_REVISION));
        }
        let (_, stored) = kept(who, revision, &Value::Null).await?;
        return Ok(Some(stored));
    }
    let known = ["priority", "expedited", "standard"].into_iter();
    let known = known
        .into_iter()
        .find(|known| option.is_some_and(|option| option == known));
    let address = address.filter(|address| !address.is_null());
    let asked = Asked {
        revision,
        option: known,
        address: address.map(self::address).transpose()?,
    };
    recorded(who, others, &session, asked).await.map(Some)
}

/// `recordCheckoutFulfillmentPreviewSnapshot`
pub async fn recorded(
    who: &Chooser<'_>,
    others: &Others,
    session: &Row,
    asked: Asked<'_>,
) -> Result<Vec<Stored>, Stop> {
    let snapshot = snapshot(who, others, session, asked.option, asked.address).await?;
    let (_, stored) = kept_as(who, asked.revision, &snapshot).await?;
    Ok(stored)
}

/// `previewCheckoutFulfillmentThroughOrdering`
pub(crate) async fn snapshot(
    who: &Chooser<'_>,
    others: &Others,
    session: &Row,
    option: Option<&str>,
    address: Option<Value>,
) -> Result<Value, Stop> {
    if is_offer(session) {
        // It ends in an Offer, and what that will cost is not known yet.
        return Ok(Value::Null);
    }
    let body = request(session, option, address);
    heard(others.previews.preview(who.buyer, &body).await?)
}

/// Whether a checkout ends in an Offer.
pub(crate) fn is_offer(session: &Row) -> bool {
    let from = session.get("source_type");
    from.is_some_and(|from| from == "offer-intent")
}

/// Keeps what Ordering said, under its own revision unless another is named.
pub(crate) async fn kept_as(
    who: &Chooser<'_>,
    revision: &str,
    snapshot: &Value,
) -> Result<(Row, Vec<Stored>), Stop> {
    let revision = match revision {
        "" => js::trim(snapshot["revision"].as_str().unwrap_or_default()),
        revision => revision,
    };
    if revision.is_empty() {
        return Err(Stop::refused(REQUIRED, NO_REVISION));
    }
    kept(who, revision, snapshot).await
}

/// What Ordering is asked: `previewCheckoutFulfillmentThroughOrdering`.
pub(crate) fn request(session: &Row, option: Option<&str>, address: Option<Value>) -> Value {
    let said = |name: &str| session.get(name).cloned().unwrap_or_default();
    let source = match said("source_type") {
        cart if cart == sessions::CART => "cart-checkout".into(),
        other => other,
    };
    let mut body = json!({
        "checkoutSessionId": said("session_id"),
        "sourceType": source,
        "shippingOption": option.map_or_else(|| said("shipping_option"), Into::into),
        "shippingAddress": address.unwrap_or_else(|| said("shipping_address")),
        "optimizationGoal": said("optimization_goal"),
        "lines": said("lines"),
    });
    let check = said("authenticity_check_opt_in");
    let quote = check
        .get("quoteFingerprint")
        .filter(|quote| says(Some(quote)));
    if let Some(quote) = quote.filter(|_| says(check.get("selected"))) {
        body["authenticityCheckOptIn"] = json!({ "selected": true, "quoteFingerprint": quote });
    }
    body
}

/// `recordFulfillmentPreview`
async fn kept(
    who: &Chooser<'_>,
    revision: &str,
    snapshot: &Value,
) -> Result<(Row, Vec<Stored>), Stop> {
    let decide = |state: &State| decided(state, revision, snapshot, &now()).map(Some);
    who.change(decide).await
}

/// `RecordFulfillmentPreview` of `decideCheckoutSession`
fn decided(state: &State, revision: &str, snapshot: &Value, at: &str) -> Result<NewEvent, Stop> {
    for (is_so, message) in [
        (state.get("cancelledAt") != Some(&Value::Null), CANCELLED),
        (!state.list("orderIds")?.is_empty(), ORDERED),
        (says(state.get("submittedOfferId")), OFFERED),
        (
            says(Some(snapshot)) && snapshot.get("revision") != Some(&revision.into()),
            MISMATCHED,
        ),
    ] {
        if is_so {
            return Err(Stop::refused(INVALID, message));
        }
    }
    let data = json!({
        "sessionId": state.get("sessionId"),
        "fulfillmentPreviewRevision": revision,
        "fulfillmentPreviewSnapshot": snapshot,
        "recordedAt": at,
    });
    Ok(event("checkout.session.fulfillment-preview-recorded", data))
}

/// `parseShippingAddress`. Whether it is one is for Ordering to say.
pub(crate) fn address(said: &Value) -> Result<Value, Stop> {
    let part = |name: &str| said.get(name).filter(|part| !part.is_null());
    let mut address = Map::new();
    let id = match part("shippingAddressId") {
        None => Value::Null,
        Some(id) if id == "" => Value::Null,
        Some(id) => {
            let id = js::trim(id.as_str().unwrap_or_default());
            if !id.starts_with("adr_") {
                return Err(Stop::refused(INVALID, NO_ADDRESS_ID));
            }
            id.into()
        }
    };
    address.insert("shippingAddressId".into(), id);
    for (name, other) in [
        ("name", "".into()),
        ("company", Value::Null),
        ("line1", "".into()),
        ("line2", Value::Null),
        ("city", "".into()),
        ("state", "".into()),
        ("postalCode", "".into()),
        ("country", "US".into()),
        ("phone", Value::Null),
        ("email", Value::Null),
    ] {
        let text = part(name).map(|part| {
            let text = coerce::string(part);
            text.ok_or_else(|| Stop::refused(INVALID, NO_TEXT))
        });
        let text = text.transpose()?.map_or(other, Value::String);
        address.insert(name.into(), text);
    }
    Ok(address.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::tests::session;

    #[test]
    fn ordering_is_asked_what_the_session_says_unless_the_buyer_says_more() {
        let row = json!({
            "session_id": "chk_1", "source_type": "cart", "shipping_option": "standard",
            "shipping_address": null, "optimization_goal": "lowest-total", "lines": [{ "quantity": 1 }],
            "authenticity_check_opt_in": { "selected": true, "quoteFingerprint": "q" },
        });
        let mut row = row.as_object().unwrap().clone();
        assert_eq!(
            request(&row, None, None).to_string(),
            concat!(
                r#"{"checkoutSessionId":"chk_1","sourceType":"cart-checkout","shippingOption":"standard","#,
                r#""shippingAddress":null,"optimizationGoal":"lowest-total","lines":[{"quantity":1}],"#,
                r#""authenticityCheckOptIn":{"selected":true,"quoteFingerprint":"q"}}"#
            )
        );
        row.insert("source_type".into(), "buy-now".into());
        for check in [
            Value::Null,
            json!({ "selected": false, "quoteFingerprint": "q" }),
            json!({ "selected": true, "quoteFingerprint": null }),
        ] {
            row.insert("authenticity_check_opt_in".into(), check);
            let asked = request(&row, Some("priority"), Some(json!({ "country": "US" })));
            assert_eq!(asked["sourceType"], "buy-now");
            assert_eq!(asked["shippingOption"], "priority");
            assert_eq!(asked["shippingAddress"]["country"], "US");
            assert_eq!(asked.get("authenticityCheckOptIn"), None);
        }
    }

    #[test]
    fn an_address_is_read_as_javascript_reads_it() {
        let told = address(&json!("Bend")).unwrap();
        assert_eq!(
            told.to_string(),
            concat!(
                r#"{"shippingAddressId":null,"name":"","company":null,"line1":"","line2":null,"city":"","#,
                r#""state":"","postalCode":"","country":"US","phone":null,"email":null}"#
            )
        );
        let told = json!({ "shippingAddressId": " adr_1 ", "postalCode": 97701, "company": "", "country": null });
        let told = address(&told).unwrap();
        assert_eq!(told["shippingAddressId"], "adr_1");
        assert_eq!(told["postalCode"], "97701");
        assert_eq!(
            (&told["company"], &told["country"]),
            (&"".into(), &"US".into())
        );
        for id in [json!("acc_1"), json!(" "), json!(7), json!([])] {
            let told = address(&json!({ "shippingAddressId": id }));
            assert_eq!(told, Err(Stop::refused(INVALID, NO_ADDRESS_ID)), "{id}");
        }
        assert_eq!(
            address(&json!({ "shippingAddressId": "" })).unwrap()["shippingAddressId"],
            Value::Null
        );
        let odd = address(&json!({ "city": { "toString": 1 } }));
        assert_eq!(odd, Err(Stop::refused(INVALID, NO_TEXT)));
    }

    #[test]
    fn a_preview_is_kept_under_its_own_revision_while_the_session_waits() {
        let snapshot = json!({ "revision": "rev_1", "totals": {} });
        let state = session("cart", &[]);
        let event = decided(&state, "rev_1", &snapshot, "T9").unwrap();
        assert_eq!(event.kind, "checkout.session.fulfillment-preview-recorded");
        assert_eq!(event.payload["fulfillmentPreviewSnapshot"], snapshot);
        let alone = decided(&state, "rev_9", &Value::Null, "T9").unwrap();
        assert_eq!(
            alone.payload.to_string(),
            concat!(
                r#"{"sessionId":"chk_1","fulfillmentPreviewRevision":"rev_9","#,
                r#""fulfillmentPreviewSnapshot":null,"recordedAt":"T9"}"#
            )
        );
        let cancelled = json!({ "cancelledAt": "T2", "releasedReservationIds": [] });
        for (more, message) in [
            (None, MISMATCHED),
            (Some(("cancelled", cancelled)), CANCELLED),
            (
                Some(("orders-created", json!({ "orderIds": ["ord_1"] }))),
                ORDERED,
            ),
            (
                Some(("offer-submitted", json!({ "offerId": "off_1" }))),
                OFFERED,
            ),
        ] {
            let more: Vec<_> = more.into_iter().collect();
            let told = decided(&session("buy-now", &more), "rev_2", &snapshot, "T9").err();
            assert_eq!(told, Some(Stop::refused(INVALID, message)));
        }
    }
}
