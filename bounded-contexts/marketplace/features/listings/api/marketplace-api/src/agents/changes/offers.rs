//! An offer that an agent makes, prices anew, accepts or declines: `mcp.ts` of the offers.

use super::{
    BID, COUNTER, Changes, SUBMIT, TAKE, is_dry_run,
    listings::{ASK_ANEW, BELOW_FEE},
    own, receipt, required, words,
};
use crate::{
    changes::Stop,
    offer_acceptance::{self, Market},
    offer_changes::{self, Asked},
    routes::LISTINGS_VIEW,
};
use chase_sets_api_mounts::{
    Answer,
    agent_tools::{Stopped, ToolCall},
};
use serde_json::{Value, json};

const DRY: &str = "dryRun is not supported for marketplace offer MCP writes yet.";

impl Changes {
    pub(super) async fn of_an_offer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let tool = call.tool.name;
        let countered = match tool {
            COUNTER => Some(call.id("counteredOfferId", "off")?),
            _ => None,
        };
        if is_dry_run(call) {
            return Err(Stopped::told(DRY));
        }
        let maker = &own(call)?;
        let account = maker.account();
        let told = |id: &str, version, status| {
            receipt(account, ["offers", "offerId"], (id, version), status)
        };
        if [SUBMIT, COUNTER].contains(&tool) {
            let asked = asked(call, countered.as_deref())?;
            let of = |name: &str| asked.request[name].clone();
            let [item, product] = ["catalogItemId", "productId"].map(of);
            let done = offer_changes::submitted(&self.db, maker, asked).await;
            let done = done.map_err(refused)?;
            let mut told = told(&done.id, done.version, "submitted");
            told["catalogItemId"] = item;
            told["productId"] = product;
            if let Some(countered) = countered {
                told["status"] = "countered".into();
                told["counteredOfferId"] = countered.into();
            }
            return Ok(told);
        }
        if tool == BID {
            let [name, hash] = [required(call, "attemptId")?, required(call, "requestHash")?];
            let id = &call.id("offerId", "off")?;
            let body = json!({
                "attemptId": name,
                "requestHash": hash,
                "priceAmount": required(call, "priceAmount")?,
                "priceCurrencyCode": required(call, "priceCurrencyCode")?,
            });
            let done = offer_changes::priced(&self.db, maker, id, body).await;
            let done = done.map_err(refused)?;
            return Ok(told(
                &done.id,
                done.version,
                done.status.unwrap_or_default(),
            ));
        }
        let caller = call.caller.as_ref();
        if !caller.is_some_and(|caller| caller.may(LISTINGS_VIEW)) {
            let words = format!("Missing required permission: {LISTINGS_VIEW}.");
            return Err(Stopped::Told(words));
        }
        let (done, status) = match tool {
            TAKE => {
                let market = Market {
                    db: &self.db,
                    prices: &self.market,
                    terms: &self.terms,
                    orders: &self.orders,
                    outside: &self.outside,
                };
                let asked = offer_acceptance::Asked {
                    id: call.id("offerId", "off")?,
                    listing: required(call, "listingId")?,
                    fingerprint: call.text("feeQuoteFingerprint"),
                    name: required(call, "attemptId")?,
                    hash: Some(required(call, "requestHash")?),
                    ..offer_acceptance::Asked::default()
                };
                let done = offer_acceptance::accepted(market, maker, asked).await;
                (done, "accepted")
            }
            _ => {
                let body = json!({
                    "attemptId": required(call, "attemptId")?,
                    "requestHash": required(call, "requestHash")?,
                });
                let id = &call.id("offerId", "off")?;
                let done = offer_changes::declined(&self.db, maker, id, body).await;
                (done, "declined")
            }
        };
        let done = done.map_err(refused)?;
        Ok(told(&done.id, done.version, status))
    }
}

/// `writeSubmittedOffer`: an offer as it is asked for. One that answers another offer names it in what is hashed.
fn asked(call: &ToolCall, countered: Option<&str>) -> Result<Asked, Stopped> {
    let name = required(call, "attemptId")?;
    let hash = Some(required(call, "requestHash")?);
    let id = call.id_if_any("offerIdOverride", "off")?;
    let given = |name: &str| call.arguments.get(name);
    let mut request = json!({
        "catalogItemId": call.id("catalogItemId", "cat")?,
        "productId": required(call, "productId")?,
        "itemTitle": required(call, "itemTitle")?,
        "itemSubtitle": call.text("itemSubtitle"),
        "selectedOptions": given("selectedOptions").unwrap_or(&json!([])),
        "productSummary": call.text("productSummary"),
        "shippingDestinationSnapshot":
            offer_changes::destination(given("shippingDestinationSnapshot")).map_err(refused)?,
        "priceAmount": required(call, "priceAmount")?,
        "priceCurrencyCode": required(call, "priceCurrencyCode")?,
        "quantityRequested": units(call)?,
    });
    for (name, id) in [("offerId", id.as_deref()), ("counteredOfferId", countered)] {
        if let Some(id) = id {
            request[name] = id.into();
        }
    }
    Ok(Asked {
        name,
        hash,
        id,
        request,
    })
}

/// `readRequiredPositiveInteger`
fn units(call: &ToolCall) -> Result<f64, Stopped> {
    let units = call.whole("quantityRequested", 1.0).ok().flatten();
    units.ok_or_else(|| Stopped::told("quantityRequested must be a positive integer."))
}

/// Why an offer was not changed, in the words of its route.
fn refused(stop: Stop) -> Stopped {
    match offer_changes::refused(stop) {
        Ok(answer) => told(&answer),
        Err(failed) => failed.into(),
    }
}

/// `acceptanceRefusalForAgent`: what is refused now and not for good says how it can be asked for again.
fn told(answer: &Answer) -> Stopped {
    let said = match words(answer) {
        Ok(said) => said,
        Err(failed) => return failed,
    };
    let error = &answer.body["error"];
    Stopped::Told(match error["code"].as_str().unwrap_or_default() {
        "seller_order_capacity_reached" => {
            let [open, limit] = ["openOrders", "limit"].map(|name| &error["details"][name]);
            format!(
                "{said} Now: {open} of {limit} places taken. Once there is room, call again with a new \
                 idempotencyKey: this one repeats this answer."
            )
        }
        "offer_order_admission_unavailable"
        | "listing_quantity_reached"
        | "listing_item_details_loading" => format!("{said} {ASK_ANEW}"),
        _ if said == offer_acceptance::BELOW_FEE => BELOW_FEE.to_owned(),
        _ => said.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::{super::tests::call, *};
    use http::StatusCode;

    fn offer() -> Value {
        json!({
            "attemptId": " 0123456789abcdefghijkl ",
            "requestHash": "hash",
            "catalogItemId": "cat_1",
            "productId": " p_1 ",
            "itemTitle": "A card",
            "selectedOptions": [{ "dimensionId": "dim_1", "optionId": "opt_1" }],
            "shippingDestinationSnapshot": {
                "name": "A", "line1": "1 Road", "city": "B", "state": "C", "postalCode": "1", "country": "US",
            },
            "priceAmount": "5",
            "priceCurrencyCode": "usd",
            "quantityRequested": 2,
        })
    }

    #[test]
    fn an_offer_is_read_from_the_arguments() {
        let read = asked(&call(SUBMIT, offer()), None).unwrap();
        assert_eq!(read.name, "0123456789abcdefghijkl");
        assert_eq!(read.id, None);
        assert_eq!(read.request["productId"], "p_1");
        assert_eq!(read.request["itemSubtitle"], Value::Null);
        assert_eq!(read.request["quantityRequested"].as_f64(), Some(2.0));
        assert_eq!(read.request.get("counteredOfferId"), None);
        let mut given = offer();
        given["offerIdOverride"] = " off_2 ".into();
        let read = asked(&call(COUNTER, given), Some("off_1")).unwrap();
        assert_eq!(read.id.as_deref(), Some("off_2"));
        assert_eq!(read.request["offerId"], "off_2");
        assert_eq!(read.request["counteredOfferId"], "off_1");
    }

    #[test]
    fn what_is_missing_first_is_told_first() {
        for (name, odd, words) in [
            ("attemptId", json!(" "), "attemptId is required."),
            ("requestHash", json!(""), "requestHash is required."),
            (
                "offerIdOverride",
                json!("lst_1"),
                "offerIdOverride must start with off_.",
            ),
            (
                "catalogItemId",
                json!("card"),
                "catalogItemId must start with cat_.",
            ),
            ("itemTitle", json!(""), "itemTitle is required."),
            (
                "quantityRequested",
                json!(0),
                "quantityRequested must be a positive integer.",
            ),
        ] {
            let mut given = offer();
            // Whatever comes after it is wrong too.
            if name != "quantityRequested" {
                given["quantityRequested"] = json!(-1);
            }
            given[name] = odd;
            let told = asked(&call(SUBMIT, given), None).map(|_| ());
            assert_eq!(told, Err(Stopped::told(words)));
        }
    }

    #[test]
    fn a_refusal_for_now_says_how_to_ask_again() {
        let of = |code: &str, words: &str, details: Value| {
            let error = json!({ "code": code, "message": words, "details": details });
            told(&Answer::new(
                StatusCode::CONFLICT,
                json!({ "error": error }),
            ))
        };
        let full = json!({ "openOrders": 3, "limit": 4 });
        assert_eq!(
            of("seller_order_capacity_reached", "Full.", full),
            Stopped::told(
                "Full. Now: 3 of 4 places taken. Once there is room, call again with a new idempotencyKey: \
                 this one repeats this answer."
            )
        );
        for code in [
            "offer_order_admission_unavailable",
            "listing_quantity_reached",
            "listing_item_details_loading",
        ] {
            let words = format!("Not now. {ASK_ANEW}");
            assert_eq!(of(code, "Not now.", Value::Null), Stopped::Told(words));
        }
        assert_eq!(
            of("offer_not_open", "No.", Value::Null),
            Stopped::told("No.")
        );
        let fee = of(
            "validation_failed",
            offer_acceptance::BELOW_FEE,
            Value::Null,
        );
        assert_eq!(fee, Stopped::told(BELOW_FEE));
    }
}
