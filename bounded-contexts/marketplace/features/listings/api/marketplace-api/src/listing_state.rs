//! Everything a listing's events say of it, as its creation answers it: `evolveMarketplaceListing` of
//! `domain.ts`, from `MarketplaceListingState`.

use crate::{
    listing::{self, CREATED},
    photos,
};
use chase_sets_api_mounts::Failed;
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value, json};

type State = Map<String, Value>;

/// What a creation says that a state has under the same name. What is left out there is left out here.
const SAID: [&str; 13] = [
    "listingId",
    "accountId",
    "inventoryItemId",
    "catalogItemId",
    "productId",
    "itemLanguageCode",
    "itemTitle",
    "itemSubtitle",
    "selectedOptions",
    "productSummary",
    "storageLocationName",
    "shipFromCode",
    "shipFromAddress",
];
const PRICED: [&str; 8] = [
    "marketplaceSalesFeeUnitAmount",
    "sellerNetUnitAmount",
    "shippingAllowancePercentageBps",
    "termsScheduleId",
    "termsAgreementId",
    "termsResolvedAt",
    "feeQuoteFingerprint",
    "feeLocks",
];
/// What a pause sets, and what ends one takes back.
const PAUSE: [&str; 3] = [
    "pauseReason",
    "pauseReasonBeforeSold",
    "inventoryCapacityRecoveryBlock",
];

/// The state of the listing `id`. None for one that was never created.
pub fn folded(facts: &[Fact], id: &str) -> Result<Option<Value>, Failed> {
    // It refuses what no command writes.
    if listing::folded(facts, id)?.is_none() {
        return Ok(None);
    }
    let first = facts.iter().rposition(|fact| fact.kind == CREATED);
    let mut facts_since = facts[first.unwrap_or_default()..].iter();
    let Some(first) = facts_since.next() else {
        return Ok(None);
    };
    let mut state = created(&first.payload);
    for fact in facts_since {
        let kind = fact.kind.strip_prefix("marketplace.listing.");
        apply(&mut state, kind.unwrap_or_default(), &fact.payload);
    }
    state.insert("evidence".into(), photos::folded(facts)?.into());
    Ok(Some(Value::Object(state)))
}

fn or(data: &Value, name: &str, otherwise: Value) -> Value {
    let given = data.get(name).filter(|given| !given.is_null());
    given.cloned().unwrap_or(otherwise)
}

/// A member as an event has it, or none at all where it has none.
fn take(state: &mut State, data: &Value, name: &str) {
    match data.get(name) {
        Some(value) => state.insert(name.into(), value.clone()),
        None => state.shift_remove(name),
    };
}

fn created(data: &Value) -> State {
    let mut state = State::new();
    for (name, usual) in [
        ("publicationScope", "native"),
        ("nativeVisibility", "enabled"),
        ("nativeFeeState", "enrolled"),
    ] {
        state.insert(name.into(), or(data, name, usual.into()));
    }
    for name in ["acceptedTargetPrices", "channelActivations"] {
        state.insert(name.into(), json!({}));
    }
    for name in SAID {
        take(&mut state, data, name);
    }
    let measure = or(data, "productMeasureSnapshot", Value::Null);
    state.insert("productMeasureSnapshot".into(), measure);
    take(&mut state, data, "gradedCard");
    priced(&mut state, data);
    take(&mut state, data, "quantityCap");
    let nothing = json!({
        "maxUnitsPerOrder": null,
        "maxUnitsPerDay": null,
        "maxUnitsPerCustomerAccount": null,
    });
    for (name, usual) in [
        ("followsStock", false.into()),
        ("purchaseLimits", nothing),
        ("evidenceRequirements", Value::Null),
    ] {
        state.insert(name.into(), or(data, name, usual));
    }
    for (name, value) in [
        ("evidence", json!([])),
        ("status", "draft".into()),
        ("hasBeenPublished", false.into()),
        ("listingEnforcement", Value::Null),
        ("appliedListingEnforcements", json!([])),
    ] {
        state.insert(name.into(), value);
    }
    settle(&mut state, "draft");
    state
}

fn priced(state: &mut State, data: &Value) {
    take(state, data, "priceAmount");
    let currency = or(data, "priceCurrencyCode", Value::Null);
    state.insert("priceCurrencyCode".into(), currency);
    fees(state, data);
}

fn fees(state: &mut State, data: &Value) {
    for name in PRICED {
        take(state, data, name);
    }
}

/// A status with no pause of its own.
fn settle(state: &mut State, status: &str) {
    state.insert("status".into(), status.into());
    for name in PAUSE {
        state.insert(name.into(), Value::Null);
    }
}

fn apply(state: &mut State, kind: &str, data: &Value) {
    match kind {
        "target-price-accepted" => {
            let accepted = &data["acceptedTargetPrice"];
            let target = &accepted["target"];
            let key = match target["connectionId"].as_str() {
                Some(id) if target["kind"] != "native-marketplace" => {
                    format!("channel-connection:{id}")
                }
                _ => "native-marketplace".into(),
            };
            state["acceptedTargetPrices"][key] = accepted.clone();
        }
        "channel-activated" => {
            state.insert("status".into(), "active".into());
            let id = data["connectionId"].as_str().unwrap_or_default();
            state["channelActivations"][id] = json!({
                "revision": data["targetPriceRevision"],
                "allocationRevision": data["allocationRevision"],
            });
        }
        "price-updated" => priced(state, data),
        "purchase-limits-updated" => take(state, data, "purchaseLimits"),
        "certification-number-set" => {
            if let Some(card) = state.get_mut("gradedCard").and_then(Value::as_object_mut) {
                take(card, data, "certificationNumber");
            }
        }
        "evidence-requirements-refreshed" => take(state, data, "evidenceRequirements"),
        "quantity-cap-updated" => {
            take(state, data, "quantityCap");
            for name in ["followsStock", "purchaseLimits"] {
                let kept = state.get(name).cloned().unwrap_or_default();
                state.insert(name.into(), or(data, name, kept));
            }
            fees(state, data);
        }
        "published" => {
            settle(state, "active");
            state.insert("hasBeenPublished".into(), true.into());
        }
        "paused" => {
            settle(state, "paused");
            let is_capacity = data["reason"] == "inventory-capacity";
            let block = or(data, "inventoryCapacityRecoveryBlock", Value::Null);
            for (name, value) in PAUSE.into_iter().zip([
                or(data, "reason", "seller".into()),
                or(data, "reasonBeforeSold", Value::Null),
                if is_capacity { block } else { Value::Null },
            ]) {
                state.insert(name.into(), value);
            }
        }
        "auto-unlisted" | "operator-unlisted" => {
            settle(state, "paused");
            if let Some(enforcement) = data.get("listingEnforcement") {
                state.insert("listingEnforcement".into(), enforcement.clone());
                let applied = state.get_mut("appliedListingEnforcements");
                if let Some(applied) = applied.and_then(Value::as_array_mut) {
                    applied.push(json!({
                        "sourceActionId": enforcement["sourceActionId"],
                        "listingEnforcementActionId": enforcement["listingEnforcementActionId"],
                    }));
                }
            }
        }
        "withdrawn" => settle(state, "withdrawn"),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::listing::tests::{created, facts};

    fn state(events: &[(&str, Value)]) -> Value {
        let mut all = vec![("created", created())];
        all.extend_from_slice(events);
        folded(&facts(&all), "lst_1").unwrap().unwrap()
    }

    #[test]
    fn a_new_listing_is_a_draft_with_what_its_creation_says() {
        assert_eq!(folded(&[], "lst_1"), Ok(None));
        let told = state(&[]);
        for (name, value) in [
            ("publicationScope", json!("native")),
            ("nativeFeeState", json!("enrolled")),
            ("status", json!("draft")),
            ("quantityCap", json!(2)),
            ("followsStock", json!(false)),
            ("productMeasureSnapshot", Value::Null),
            ("pauseReason", Value::Null),
            ("appliedListingEnforcements", json!([])),
        ] {
            assert_eq!(told[name], value, "{name}");
        }
        assert_eq!(told["purchaseLimits"]["maxUnitsPerDay"], Value::Null);
        // A creation that says nothing of its title leaves it out.
        assert_eq!(told.get("itemTitle"), None);
    }

    #[test]
    fn each_event_changes_what_it_says() {
        let limits = json!({ "maxUnitsPerOrder": 1, "maxUnitsPerDay": null, "maxUnitsPerCustomerAccount": null });
        let capped = json!({ "quantityCap": 5, "followsStock": true, "feeLocks": [1] });
        let told = state(&[
            (
                "purchase-limits-updated",
                json!({ "purchaseLimits": limits }),
            ),
            (
                "price-updated",
                json!({ "priceAmount": "3.00", "priceCurrencyCode": "USD" }),
            ),
            ("quantity-cap-updated", capped),
            ("published", json!({})),
        ]);
        assert_eq!(told["purchaseLimits"], limits);
        assert_eq!(told["priceAmount"], "3.00");
        assert_eq!(
            (&told["quantityCap"], &told["followsStock"]),
            (&json!(5), &json!(true))
        );
        assert_eq!(
            (&told["status"], &told["hasBeenPublished"]),
            (&json!("active"), &json!(true))
        );

        let paused = json!({ "reason": "inventory-capacity", "inventoryCapacityRecoveryBlock": "seller-away" });
        let told = state(&[("published", json!({})), ("paused", paused)]);
        assert_eq!(told["pauseReason"], "inventory-capacity");
        assert_eq!(told["inventoryCapacityRecoveryBlock"], "seller-away");
        let odd = json!({ "inventoryCapacityRecoveryBlock": "seller-away" });
        let told = state(&[("published", json!({})), ("paused", odd)]);
        assert_eq!(told["pauseReason"], "seller");
        assert_eq!(told["inventoryCapacityRecoveryBlock"], Value::Null);
        let told = state(&[("withdrawn", json!({}))]);
        assert_eq!(
            (&told["status"], &told["pauseReason"]),
            (&json!("withdrawn"), &Value::Null)
        );
    }
}
