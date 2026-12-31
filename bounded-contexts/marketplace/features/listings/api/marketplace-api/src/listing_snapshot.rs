//! What a page says of the item it lists, for a seller whose stock has not come through yet:
//! `parseInventorySnapshot` of `route.ts` and `listing-snapshot-parsers.ts`. Only what is compared with
//! Inventory's own record is kept. The rest has to have its form and is not used.

use crate::{SAFE, attempts::is_id, changes::is_closed, is_object, listing_changes::Refused};
use chase_sets_api_mounts::{coerce, money};
use chase_sets_marketplace_managed_offer_work_runner::offer::moment;
use chase_sets_projection_runner::js;
use serde::de::IgnoredAny;
use serde_json::Value;

/// Which item a page shows, and how many there are.
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot {
    pub item: String,
    pub catalog_item: String,
    pub product: String,
    pub place: String,
    pub total: i64,
    pub available: Option<i64>,
}

const FIELDS: [&str; 13] = [
    "inventoryItemId",
    "catalogItemId",
    "productId",
    "selectedOptions",
    "gradedCard",
    "storageLocationId",
    "storageLocationName",
    "shipFromCode",
    "shipFromAddress",
    "totalQuantity",
    "availableQuantity",
    "acquisitionCostAmount",
    "acquisitionCostCurrencyCode",
];
const CARD: [&str; 5] = [
    "gradingCompany",
    "grade",
    "certificationNumber",
    "population",
    "conditionDescriptors",
];
const COUNTS: [&str; 2] = ["populationAtGrade", "populationHigher"];
const POPULATION: [&str; 4] = ["populationAtGrade", "populationHigher", "source", "asOf"];

/// What an address has to say, what it may, and how it was looked up.
const LINES: [&str; 6] = ["name", "line1", "city", "state", "postalCode", "country"];
const EXTRAS: [&str; 4] = ["company", "line2", "phone", "email"];
const LOOKUP: [&str; 6] = [
    "status",
    "source",
    "checkedAt",
    "buyerDecision",
    "suggestedAddress",
    "messages",
];
const STATUSES: [&str; 4] = ["verified", "corrected", "unverified", "undeliverable"];
const DECISIONS: [&str; 3] = [
    "accepted-suggested",
    "kept-original",
    "provider-unavailable",
];

/// What the request says of its item. None where it says nothing, or not where the item is sent from. JSON that
/// cannot be held here, such as half of a surrogate pair, says something nobody can compare.
pub fn read(body: &Value) -> Result<Option<Snapshot>, Refused> {
    let given = &body["inventorySnapshot"];
    let parsed;
    let source = match given.as_str() {
        Some(text) => {
            let text = js::trim(text);
            parsed = coerce::parse(text.as_bytes());
            if parsed.is_none() && serde_json::from_str::<IgnoredAny>(text).is_ok() {
                return Err(Refused::Snapshot);
            }
            parsed.as_ref().unwrap_or(&Value::Null)
        }
        None => given,
    };
    if !is_object(source) {
        return Ok(None);
    }
    let card = &source["gradedCard"];
    // A list has no field any object has, unless it is empty.
    if source.as_array().is_some_and(|list| !list.is_empty()) {
        return Err(Refused::Field);
    }
    closed(source, &FIELDS)?;
    closed(card, &CARD)?;
    closed(&card["population"], &POPULATION)?;
    if !address(&source["shipFromAddress"])? {
        return Ok(None);
    }
    let catalog_item = id(source, "catalogItemId", "cat_")?;
    let total = match &source["totalQuantity"] {
        Value::Null => 0,
        given => units(given)?,
    };
    let item = id(source, "inventoryItemId", "inv_")?;
    if !is_id(item) {
        return Err(Refused::Address);
    }
    let product = source["productId"].as_str().filter(|product| {
        let selection = product.strip_prefix(catalog_item);
        selection.is_some_and(|selection| selection.starts_with("::"))
    });
    let product = product.ok_or(Refused::Snapshot)?;
    for option in source["selectedOptions"].as_array().into_iter().flatten() {
        closed(option, &["dimensionId", "optionId"])?;
    }
    if is_object(card) && !is_card(card) {
        return Err(Refused::Snapshot);
    }
    let place = id(source, "storageLocationId", "loc_")?;
    let available = match &source["availableQuantity"] {
        Value::Null => None,
        given => Some(units(given)?),
    };
    cost(
        &source["acquisitionCostAmount"],
        &source["acquisitionCostCurrencyCode"],
    )?;
    Ok(Some(Snapshot {
        item: item.to_owned(),
        catalog_item: catalog_item.to_owned(),
        product: product.to_owned(),
        place: place.to_owned(),
        total,
        available,
    }))
}

/// `assertClosedObject`, of what may be no object, or a list.
fn closed(value: &Value, known: &[&str]) -> Result<(), Refused> {
    is_closed(value, known).then_some(()).ok_or(Refused::Field)
}

fn id<'a>(source: &'a Value, name: &str, prefix: &str) -> Result<&'a str, Refused> {
    let id = source[name].as_str().map(js::trim);
    id.filter(|id| id.starts_with(prefix))
        .ok_or(Refused::Snapshot)
}

/// `parseSnapshotQuantity`: from zero up, as a number or in digits.
fn units(given: &Value) -> Result<i64, Refused> {
    let is_digits =
        |text: &&str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let number = match given.as_str() {
        Some(text) => Some(text).filter(is_digits).map(coerce::number_of),
        None => given.as_f64(),
    };
    let number = number.filter(|number| number.fract() == 0.0 && (0.0..=SAFE).contains(number));
    number.map(|number| number as i64).ok_or(Refused::Snapshot)
}

/// `gradedCardSnapshotSchema`
fn is_card(card: &Value) -> bool {
    let is_words = |value: &Value| value.is_null() || value.is_string();
    let is_count = |count: Option<&Value>| match count {
        Some(Value::Null) => true,
        count => count.is_some_and(|count| count.is_number() && units(count).is_ok()),
    };
    let population = &card["population"];
    let is_counted = population.is_null()
        || (population.is_object()
            && COUNTS.iter().all(|name| is_count(population.get(name)))
            && is_words(&population["source"])
            && is_words(&population["asOf"]));
    let descriptors = card["conditionDescriptors"].as_array();
    card["gradingCompany"].is_string()
        && card["grade"].is_string()
        && is_words(&card["certificationNumber"])
        && is_counted
        && descriptors.is_some_and(|words| words.iter().all(Value::is_string))
}

/// `parseShipFromAddressSnapshot`: whether there is an address. One that says something unknown, or not all
/// it has to, is refused.
pub fn address(given: &Value) -> Result<bool, Refused> {
    if !is_object(given) {
        return Ok(false);
    }
    let lookup = &given["verification"];
    let suggested = &lookup["suggestedAddress"];
    let lines = || LINES.iter().chain(&EXTRAS).copied();
    closed(given, &lines().chain(["verification"]).collect::<Vec<_>>())?;
    closed(lookup, &LOOKUP)?;
    closed(suggested, &lines().collect::<Vec<_>>())?;
    let is_whole = is_address(given)
        && (lookup.is_null() || is_lookup(lookup))
        && (suggested.is_null() || is_address(suggested));
    is_whole.then_some(true).ok_or(Refused::Snapshot)
}

fn is_said(text: &Value) -> bool {
    text.as_str().is_some_and(|text| !js::trim(text).is_empty())
}

fn is_address(given: &Value) -> bool {
    let is_extra = |extra: &Value| extra.is_null() || extra.is_string();
    given.is_object()
        && LINES.iter().all(|name| is_said(&given[*name]))
        && EXTRAS.iter().all(|name| is_extra(&given[*name]))
}

/// `addressVerificationSchema`, the address it suggests aside.
fn is_lookup(lookup: &Value) -> bool {
    let one_of =
        |name: &str, known: &[&str]| lookup[name].as_str().is_some_and(|is| known.contains(&is));
    let messages = lookup.get("messages");
    let is_text = |messages: &Vec<Value>| messages.iter().all(Value::is_string);
    lookup.is_object()
        && one_of("status", &STATUSES)
        && is_said(&lookup["source"])
        && lookup["checkedAt"].as_str().is_some_and(moment)
        && (lookup["buyerDecision"].is_null() || one_of("buyerDecision", &DECISIONS))
        && messages.is_none_or(|messages| messages.as_array().is_some_and(is_text))
}

/// `parseAcquisitionCostSnapshot`: what an item was bought for, to the cent, and in which currency. An amount
/// may be without a currency, but no currency without an amount.
pub fn cost<'a>(
    amount: &Value,
    currency: &'a Value,
) -> Result<(Option<String>, Option<&'a str>), Refused> {
    let is_code =
        |code: &&str| code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase());
    let paid = match amount {
        Value::Null => None,
        amount => {
            let amount = amount.as_str().map(js::trim);
            let cents = amount.filter(|amount| !amount.starts_with('-'));
            let cents = cents.and_then(money::cents);
            Some(money::amount(cents.ok_or(Refused::Snapshot)?))
        }
    };
    let code = match currency {
        Value::Null => None,
        code => {
            let code = code.as_str().filter(is_code).filter(|_| paid.is_some());
            Some(code.ok_or(Refused::Snapshot)?)
        }
    };
    Ok((paid, code))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn said() -> Value {
        json!({
            "inventoryItemId": " inv_1 ",
            "catalogItemId": "cat_1",
            "productId": "cat_1::raw",
            "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }],
            "gradedCard": null,
            "storageLocationId": "loc_1",
            "storageLocationName": "Shop",
            "shipFromCode": "MAIN",
            "shipFromAddress": lines(),
            "totalQuantity": 3,
            "availableQuantity": "2",
            "acquisitionCostAmount": "1.5",
            "acquisitionCostCurrencyCode": "USD",
        })
    }

    fn lines() -> Value {
        json!({
            "name": "Ada",
            "line1": "1 Main",
            "city": "Troy",
            "state": "NY",
            "postalCode": "12180",
            "country": "US",
        })
    }

    fn of(snapshot: Value) -> Result<Option<Snapshot>, Refused> {
        read(&json!({ "inventorySnapshot": snapshot }))
    }

    fn with(name: &str, value: Value) -> Result<Option<Snapshot>, Refused> {
        let mut said = said();
        said[name] = value;
        of(said)
    }

    #[test]
    fn what_names_the_item_is_kept() {
        let kept = Snapshot {
            item: "inv_1".into(),
            catalog_item: "cat_1".into(),
            product: "cat_1::raw".into(),
            place: "loc_1".into(),
            total: 3,
            available: Some(2),
        };
        assert_eq!(of(said()), Ok(Some(kept.clone())));
        assert_eq!(of(format!(" {} ", said()).into()), Ok(Some(kept)));
        let none = with("availableQuantity", Value::Null).unwrap().unwrap();
        assert_eq!(none.available, None);
        assert_eq!(
            with("totalQuantity", Value::Null).unwrap().unwrap().total,
            0
        );
    }

    #[test]
    fn a_page_may_say_nothing() {
        for none in ["", "{", "7", "null"] {
            assert_eq!(of(none.into()), Ok(None));
        }
        for none in [Value::Null, json!(1), json!({}), json!([])] {
            assert_eq!(of(none), Ok(None));
        }
        assert_eq!(read(&json!({})), Ok(None));
        // JSON, but not what can be held.
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        for more in [r#""\ud800""#, "1e999", &deep] {
            let text = format!(r#" {{"inventoryItemId":"inv_1","shipFromCode":{more}}} "#);
            assert_eq!(of(text.into()), Err(Refused::Snapshot), "{more}");
        }
        // Without an address the rest is not looked at.
        for none in [Value::Null, json!("1 Main")] {
            assert_eq!(with("shipFromAddress", none), Ok(None));
        }
    }

    #[test]
    fn what_no_page_says_is_refused() {
        assert_eq!(with("other", Value::Null), Err(Refused::Field));
        assert_eq!(of(json!([1])), Err(Refused::Field));
        for (name, value) in [
            ("selectedOptions", json!([{ "other": 1 }])),
            ("gradedCard", json!({ "other": 1 })),
            ("gradedCard", json!({ "population": { "other": 1 } })),
        ] {
            assert_eq!(with(name, value.clone()), Err(Refused::Field), "{value}");
        }
        for (name, value) in [
            ("inventoryItemId", json!("1")),
            ("catalogItemId", json!(1)),
            ("catalogItemId", json!("cat_2")),
            ("productId", json!("cat_1:raw")),
            ("storageLocationId", Value::Null),
            ("totalQuantity", json!(1.5)),
            ("totalQuantity", json!(-1)),
            ("totalQuantity", json!("")),
            ("totalQuantity", json!("1e1")),
            ("availableQuantity", json!("9007199254740992")),
            ("availableQuantity", json!(true)),
            ("gradedCard", json!([])),
            ("gradedCard", json!({ "grade": "10" })),
            ("acquisitionCostAmount", json!(1)),
            ("acquisitionCostAmount", json!("-0")),
            ("acquisitionCostAmount", json!("1.005")),
            ("acquisitionCostAmount", Value::Null),
            ("acquisitionCostCurrencyCode", json!("usd")),
            ("shipFromAddress", json!([])),
        ] {
            assert_eq!(
                with(name, value.clone()),
                Err(Refused::Snapshot),
                "{name} {value}"
            );
        }
        // An id no item can have is told as that, before what is wrong with the rest but how many there are.
        let mut odd = said();
        odd["inventoryItemId"] = "inv_a b".into();
        odd["productId"] = Value::Null;
        assert_eq!(of(odd.clone()), Err(Refused::Address));
        odd["totalQuantity"] = json!(1.5);
        assert_eq!(of(odd), Err(Refused::Snapshot));
    }

    #[test]
    fn a_card_is_read_whole() {
        let card = json!({
            "gradingCompany": "PSA",
            "grade": "10",
            "population": { "populationAtGrade": 1, "populationHigher": null },
            "conditionDescriptors": ["sharp"],
        });
        assert!(is_card(&card));
        for (name, value) in [
            ("grade", json!(10)),
            ("certificationNumber", json!(1)),
            ("population", json!([])),
            ("population", json!({ "populationAtGrade": 1 })),
            (
                "population",
                json!({ "populationAtGrade": "1", "populationHigher": 0 }),
            ),
            (
                "population",
                json!({ "populationAtGrade": -1, "populationHigher": 0 }),
            ),
            ("conditionDescriptors", json!([1])),
            ("conditionDescriptors", Value::Null),
        ] {
            let mut card = card.clone();
            card[name] = value.clone();
            assert!(!is_card(&card), "{name} {value}");
        }
    }

    #[test]
    fn an_address_says_what_it_has_to_and_nothing_else() {
        let lookup = json!({
            "status": "corrected",
            "source": "easypost",
            "checkedAt": "2026-12-01T00:00:00+01:00",
            "buyerDecision": null,
            "suggestedAddress": lines(),
            "messages": [""],
        });
        let looked_up = |name: &str, value: Value| {
            let (mut given, mut lookup) = (lines(), lookup.clone());
            lookup[name] = value;
            given["verification"] = lookup;
            address(&given)
        };
        assert_eq!(address(&lines()), Ok(true));
        assert_eq!(looked_up("buyerDecision", "kept-original".into()), Ok(true));
        for (name, value) in [
            ("status", json!("new")),
            ("source", json!(" ")),
            ("checkedAt", json!("2026-12-01")),
            ("buyerDecision", json!("other")),
            ("suggestedAddress", json!({})),
            ("suggestedAddress", json!([])),
            ("messages", Value::Null),
            ("messages", json!([1])),
        ] {
            assert_eq!(
                looked_up(name, value.clone()),
                Err(Refused::Snapshot),
                "{name} {value}"
            );
        }
        assert_eq!(looked_up("other", Value::Null), Err(Refused::Field));
        assert_eq!(
            looked_up("suggestedAddress", json!({ "verification": null })),
            Err(Refused::Field)
        );
        for (name, value, why) in [
            ("other", Value::Null, Refused::Field),
            ("name", json!(" "), Refused::Snapshot),
            ("city", Value::Null, Refused::Snapshot),
            ("phone", json!(5), Refused::Snapshot),
            ("verification", json!("verified"), Refused::Snapshot),
            ("verification", json!([]), Refused::Snapshot),
        ] {
            let mut given = lines();
            given[name] = value.clone();
            assert_eq!(address(&given), Err(why), "{name} {value}");
        }
    }

    #[test]
    fn a_cost_is_kept_to_the_cent() {
        let usd = json!("USD");
        assert_eq!(
            cost(&json!(" 01.5 "), &usd),
            Ok((Some("1.50".into()), Some("USD")))
        );
        assert_eq!(
            cost(&json!("2"), &Value::Null),
            Ok((Some("2.00".into()), None))
        );
        assert_eq!(cost(&Value::Null, &Value::Null), Ok((None, None)));
    }
}
