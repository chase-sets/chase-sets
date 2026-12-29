//! What an operator asks a listing to show, as it is stored: `decodeListingEvidencePolicyValue` and
//! `validateListingEvidencePolicy` of `policy.ts`.

use chase_sets_api_mounts::coerce;
use chase_sets_marketplace_inventory_supply_runner::policy::{cents, collation};
use chase_sets_policy_documents::{Stop, body::NO_TEXT};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

type Fields = Map<String, Value>;

const LIFECYCLES: [&str; 5] = ["draft", "validated", "active", "superseded", "rejected"];
/// The most a count of reviews and a priority may be.
const MOST: i64 = 1_000_000;

fn need(holds: bool, told: impl FnOnce() -> String) -> Result<(), Stop> {
    holds.then_some(()).ok_or_else(|| Stop::Refused(told()))
}

/// `value ?? undefined`
fn said(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

fn record<'a>(value: Option<&'a Value>, name: &str) -> Result<&'a Fields, Stop> {
    let record = value.and_then(Value::as_object);
    record.ok_or_else(|| Stop::Refused(format!("{name} must be an object.")))
}

/// How an id begins with a small letter and goes on: with `least` to `most` more letters, digits and marks.
struct Form {
    least: usize,
    most: usize,
    marks: &'static [u8],
}

const SLOT: Form = Form {
    least: 1,
    most: 63,
    marks: b"-",
};
const RULE: Form = Form {
    least: 2,
    most: 79,
    marks: b"-",
};
const CODE: Form = Form {
    least: 2,
    most: 99,
    marks: b".-",
};

impl Form {
    fn takes(&self, text: &str) -> bool {
        let Some((first, rest)) = text.as_bytes().split_first() else {
            return false;
        };
        let more = |byte: &u8| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || self.marks.contains(byte)
        };
        first.is_ascii_lowercase()
            && (self.least..=self.most).contains(&rest.len())
            && rest.iter().all(more)
    }
}

fn trimmed(value: Option<&Value>) -> Result<String, Stop> {
    let text = coerce::text(value).ok_or_else(|| Stop::refused(NO_TEXT))?;
    Ok(js::trim(&text).to_owned())
}

fn text(value: Option<&Value>, name: &str) -> Result<String, Stop> {
    let text = trimmed(value)?;
    need(!text.is_empty(), || format!("{name} is required."))?;
    Ok(text)
}

fn id(record: &Fields, path: &str, name: &str, form: &Form) -> Result<String, Stop> {
    let id = text(record.get(name), &format!("{path}.{name}"))?;
    need(form.takes(&id), || {
        format!("{path}.{name} has an invalid format.")
    })?;
    Ok(id)
}

/// `stringList(value ?? [])`
fn list(record: &Fields, path: &str, name: &str) -> Result<Vec<String>, Stop> {
    let Some(value) = said(record.get(name)) else {
        return Ok(Vec::new());
    };
    let items = value.as_array();
    let items = items.ok_or_else(|| Stop::Refused(format!("{path}.{name} must be a list.")))?;
    let entry = format!("{path}.{name} entry");
    let texts = items.iter().map(|item| text(Some(item), &entry));
    let mut texts = texts.collect::<Result<Vec<_>, _>>()?;
    js::sort(&mut texts);
    texts.dedup();
    Ok(texts)
}

/// The items of what is a list, and none of anything else.
fn items(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn whole(value: Option<&Value>, name: &str, least: i64, most: i64) -> Result<i64, Stop> {
    let number = value.map_or(Some(f64::NAN), coerce::number);
    let number = number.ok_or_else(|| Stop::refused(NO_TEXT))?;
    let is_one = number.fract() == 0.0 && (least as f64..=most as f64).contains(&number);
    need(is_one, || {
        format!("{name} must be a whole number from {least} to {most}.")
    })?;
    Ok(number as i64)
}

/// A whole number, or `otherwise` where nothing is said.
fn whole_or(
    value: Option<&Value>,
    otherwise: i64,
    name: &str,
    least: i64,
    most: i64,
) -> Result<i64, Stop> {
    whole(
        Some(said(value).unwrap_or(&otherwise.into())),
        name,
        least,
        most,
    )
}

/// What may be left out, and is with an empty text too.
fn given(value: Option<&Value>) -> Option<&Value> {
    said(value).filter(|value| value.as_str() != Some(""))
}

fn whole_if_given(
    record: &Fields,
    path: &str,
    name: &str,
    least: i64,
    most: i64,
) -> Result<Option<i64>, Stop> {
    let value = given(record.get(name));
    let read = value.map(|value| whole(Some(value), &format!("{path}.{name}"), least, most));
    read.transpose()
}

fn money(record: &Fields, path: &str, name: &str) -> Result<Option<u64>, Stop> {
    let Some(value) = given(record.get(name)) else {
        return Ok(None);
    };
    let cents = cents(&trimmed(Some(value))?);
    need(cents.is_some(), || {
        format!("{path}.{name} must be a non-negative decimal amount.")
    })?;
    Ok(cents)
}

fn selector(value: &Value, path: &str) -> Result<Value, Stop> {
    let fields = record(Some(value), path)?;
    let mut options = Vec::new();
    for (index, option) in items(fields.get("options")).iter().enumerate() {
        let path = format!("{path}.options[{index}]");
        let option = record(Some(option), &path)?;
        let part = |name| text(option.get(name), &format!("{path}.{name}"));
        options.push((part("dimensionId")?, part("optionId")?));
    }
    let band_path = format!("{path}.priceBand");
    let band = match said(fields.get("priceBand")) {
        None => None,
        Some(band) => {
            let band = record(Some(band), &band_path)?;
            let bound = |name| money(band, &band_path, name);
            Some((bound("minimumAmount")?, bound("maximumAmount")?))
        }
    };
    if let Some((Some(least), Some(most))) = band {
        need(least < most, || {
            format!("{band_path} maximum must be greater than its minimum.")
        })?;
    }
    let nothing = json!({});
    let seller_path = format!("{path}.seller");
    let seller = said(fields.get("seller")).unwrap_or(&nothing);
    let seller = record(Some(seller), &seller_path)?;
    let of = |name| list(fields, path, name);
    let [items, products, blueprints, categories] = [
        of("catalogItemIds")?,
        of("productIds")?,
        of("blueprintIds")?,
        of("categoryIds")?,
    ];
    let options = sorted(options, path)?;
    let amount =
        |cents: Option<u64>| cents.map(|cents| format!("{}.{:02}", cents / 100, cents % 100));
    Ok(json!({
        "catalogItemIds": items,
        "productIds": products,
        "blueprintIds": blueprints,
        "categoryIds": categories,
        "options": options,
        "gradedItem": fields.get("gradedItem").and_then(Value::as_bool),
        "priceBand": band.map(|(least, most)| json!({
            "minimumAmount": amount(least),
            "maximumAmount": amount(most),
        })),
        "seller": {
            "minimumReviewCount": whole_if_given(seller, &seller_path, "minimumReviewCount", 0, MOST)?,
            "badgeKeys": list(seller, &seller_path, "badgeKeys")?,
            "riskLevels": list(seller, &seller_path, "riskLevels")?,
        },
    }))
}

/// By their ids, in the order of `localeCompare`. Of an id with a character whose place there is not known the
/// policy is refused, because whoever reads it could not tell whether it is in order.
fn sorted(options: Vec<(String, String)>, path: &str) -> Result<Vec<Value>, Stop> {
    let ranked = options.into_iter().map(|(dimension, option)| {
        let rank = collation(&format!("{dimension}:{option}"))?;
        let option = json!({ "dimensionId": dimension, "optionId": option });
        Some((rank, option))
    });
    let mut ranked = ranked.collect::<Option<Vec<_>>>().ok_or_else(|| {
        Stop::Refused(format!(
            "{path}.options may only have ids of letters, digits and the marks - _ : and ."
        ))
    })?;
    ranked.sort_by(|(one, _), (other, _)| one.cmp(other));
    Ok(ranked.into_iter().map(|(_, option)| option).collect())
}

fn slot(value: &Value, path: &str) -> Result<Value, Stop> {
    let record = record(Some(value), path)?;
    let most = |name, most| whole_if_given(record, path, name, 1, most);
    Ok(json!({
        "slotId": id(record, path, "slotId", &SLOT)?,
        "viewKind": id(record, path, "viewKind", &SLOT)?,
        "minimumWidthPixels": most("minimumWidthPixels", 100_000)?,
        "minimumHeightPixels": most("minimumHeightPixels", 100_000)?,
        "maximumAgeHours": most("maximumAgeHours", 87_600)?,
    }))
}

fn seller_trust(value: &Value, path: &str) -> Result<Value, Stop> {
    let trust = record(Some(value), path)?;
    let is_any = trust.get("satisfaction").is_none_or(|any| any == "any");
    need(is_any, || format!("{path}.satisfaction must be 'any'."))?;
    let name = "minimumReviewCount";
    let reviews = whole_or(trust.get(name), 0, &format!("{path}.{name}"), 0, MOST)?;
    let badges = list(trust, path, "acceptedBadgeKeys")?;
    need(reviews > 0 || !badges.is_empty(), || {
        format!("{path} needs a positive review threshold or an accepted badge.")
    })?;
    Ok(json!({
        "satisfaction": "any",
        "minimumReviewCount": reviews,
        "acceptedBadgeKeys": badges,
    }))
}

fn digits(value: &Value, path: &str) -> Result<Value, Stop> {
    let record = record(Some(value), path)?;
    let of = |name| whole(record.get(name), &format!("{path}.{name}"), 1, 32);
    let (least, most) = (of("minimumDigits")?, of("maximumDigits")?);
    need(least <= most, || {
        format!("{path}.minimumDigits cannot be greater than its maximumDigits.")
    })?;
    Ok(json!({ "minimumDigits": least, "maximumDigits": most }))
}

fn rule(value: &Value, index: usize) -> Result<Value, Stop> {
    let path = format!("rules[{index}]");
    let rule = record(Some(value), &path)?;
    let out = format!("{path}.outcome");
    let outcome = record(rule.get("outcome"), &out)?;
    let trust = said(outcome.get("sellerTrust"));
    let trust = trust.map(|value| seller_trust(value, &format!("{out}.sellerTrust")));
    let trust = trust.transpose()?;
    let certificate = said(outcome.get("certificateNumber"));
    let certificate = certificate.map(|value| digits(value, &format!("{out}.certificateNumber")));
    let certificate = certificate.transpose()?;
    let rule_id = id(rule, &path, "ruleId", &RULE)?;
    let code = id(rule, &path, "explanationCode", &CODE)?;
    let usual = i64::try_from(index).unwrap_or(MOST).saturating_mul(10);
    let priority = format!("{path}.priority");
    let priority = whole_or(rule.get("priority"), usual, &priority, 0, MOST)?;
    let nothing = json!({});
    let wanted = said(rule.get("selector")).unwrap_or(&nothing);
    let wanted = selector(wanted, &format!("{path}.selector"))?;
    let photos = format!("{out}.minimumPhotoCount");
    let photos = whole_or(outcome.get("minimumPhotoCount"), 0, &photos, 0, 100)?;
    let slots = items(outcome.get("requiredSlots")).iter().enumerate();
    let slots = slots.map(|(at, value)| slot(value, &format!("{out}.requiredSlots[{at}]")));
    let is_told = outcome.get("buyerAcknowledgment").and_then(Value::as_str) == Some("required");
    let mut decoded = json!({
        "ruleId": rule_id,
        "explanationCode": code,
        "priority": priority,
        "selector": wanted,
        "outcome": {
            "minimumPhotoCount": photos,
            "requiredSlots": slots.collect::<Result<Vec<_>, _>>()?,
            "sellerTrust": trust,
            "buyerAcknowledgment": if is_told { "required" } else { "none" },
        },
    });
    // A rule without one has no such member, and not an empty one.
    if let Some(certificate) = certificate {
        decoded["outcome"]["certificateNumber"] = certificate;
    }
    Ok(decoded)
}

/// A policy as every command stores it, whatever form it is given in.
pub fn decoded(given: &Value) -> Result<Value, Stop> {
    const NAME: &str = "Listing Evidence Policy";
    let policy = record(Some(given), NAME)?;
    let version = policy.get("schemaVersion").and_then(Value::as_f64);
    need(version == Some(1.0), || {
        format!("{NAME} schemaVersion must be 1.")
    })?;
    let lifecycle = coerce::text(policy.get("lifecycle"));
    let lifecycle = lifecycle.ok_or_else(|| Stop::refused(NO_TEXT))?;
    need(LIFECYCLES.contains(&lifecycle.as_str()), || {
        format!("{NAME} lifecycle is invalid.")
    })?;
    let rules = policy.get("rules").and_then(Value::as_array);
    let rules = rules.ok_or_else(|| Stop::Refused(format!("{NAME} rules must be a list.")))?;
    let rules = rules.iter().enumerate();
    let rules = rules.map(|(index, value)| rule(value, index));
    let mut rules = rules.collect::<Result<Vec<_>, _>>()?;
    // The ids have only characters whose bytes are in the order of `localeCompare`.
    rules.sort_by_cached_key(|rule| {
        let id = rule["ruleId"].as_str().unwrap_or_default();
        (rule["priority"].as_i64(), id.to_owned())
    });
    let validation = said(policy.get("validation"));
    let validation = validation
        .map(|value| record(Some(value), "Listing Evidence Policy validation"))
        .transpose()?;
    let name = text(policy.get("policyName"), "Listing Evidence Policy name")?;
    let source = trimmed(policy.get("sourcePolicyDocumentId"))?;
    let validation = match validation {
        None => Value::Null,
        Some(validation) => {
            let of = |field, name| text(validation.get(field), &format!("{NAME} {name}"));
            json!({
                "validatedAt": of("validatedAt", "validation time")?,
                "policyHash": of("policyHash", "validation hash")?,
                "impactPreviewHash": of("impactPreviewHash", "impact preview hash")?,
            })
        }
    };
    let told = contradictions(&rules);
    need(told.is_empty(), || told.join(" "))?;
    Ok(json!({
        "schemaVersion": 1,
        "policyName": name,
        "lifecycle": lifecycle,
        "sourcePolicyDocumentId": (!source.is_empty()).then_some(source),
        "validation": validation,
        "rules": rules,
    }))
}

/// Why rules that are each in order cannot hold together.
fn contradictions(rules: &[Value]) -> Vec<String> {
    let mut told = Vec::new();
    let mut ids: Vec<&Value> = Vec::new();
    let mut known: HashMap<&str, (&str, &str)> = HashMap::new();
    for rule in rules {
        let id = rule["ruleId"].as_str().unwrap_or_default();
        if ids.contains(&&rule["ruleId"]) {
            told.push(format!("Rule id '{id}' is duplicated."));
        }
        ids.push(&rule["ruleId"]);
        let has_format = rule["outcome"].get("certificateNumber").is_some();
        if has_format && items(rule["selector"].get("options")).is_empty() {
            told.push(format!(
                "Rule '{id}' sets a Certificate Number Format and must select at least one Option."
            ));
        }
        let mut own: HashMap<&str, &Value> = HashMap::new();
        for slot in items(rule["outcome"].get("requiredSlots")) {
            let of = |name: &str| slot[name].as_str().unwrap_or_default();
            let (name, view) = (of("slotId"), of("viewKind"));
            if own.insert(name, slot).is_some_and(|before| before != slot) {
                told.push(format!(
                    "Evidence slot '{name}' has conflicting requirements in rule '{id}'."
                ));
            }
            if let Some((before, by)) = known.insert(name, (view, id))
                && before != view
            {
                told.push(format!(
                    "Evidence slot '{name}' uses view kind '{before}' in rule '{by}' and '{view}' in rule '{id}'. Use different slot ids or one view kind."
                ));
            }
        }
    }
    told
}
#[cfg(test)]
mod tests {
    use super::*;

    fn policy(rules: Value) -> Value {
        json!({ "schemaVersion": 1, "policyName": " Evidence ", "lifecycle": "draft", "rules": rules })
    }

    fn told(rules: Value) -> String {
        match decoded(&policy(rules)) {
            Err(Stop::Refused(message)) => message,
            other => panic!("{other:?}"),
        }
    }

    /// A rule with some of its members changed, each named by its path.
    fn rule(id: &str, changes: &[(&str, Value)]) -> Value {
        let mut rule =
            json!({ "ruleId": id, "explanationCode": "a.b", "selector": {}, "outcome": {} });
        for (path, value) in changes {
            *rule.pointer_mut(path).unwrap() = value.clone();
        }
        rule
    }

    #[test]
    fn a_policy_is_stored_in_one_form() {
        let selector = json!({
            "catalogItemIds": ["b", " a ", "b", 7],
            "options": [
                { "dimensionId": "dim_b", "optionId": "opt_1" },
                { "dimensionId": "dim_B", "optionId": "opt_1" },
                { "dimensionId": "dim_a", "optionId": 2 },
            ],
            "gradedItem": "yes",
            "priceBand": { "minimumAmount": 5, "maximumAmount": " 12.5 " },
            "seller": { "minimumReviewCount": "", "riskLevels": ["low"] },
        });
        let outcome = json!({
            "minimumPhotoCount": "2",
            "requiredSlots": [{ "slotId": "front", "viewKind": "front-side", "maximumAgeHours": "24" }],
            "sellerTrust": { "acceptedBadgeKeys": ["b", "a"] },
            "buyerAcknowledgment": "maybe",
            "certificateNumber": { "minimumDigits": 7, "maximumDigits": 10 },
        });
        let first = rule(
            "later-rule",
            &[("/selector", selector), ("/outcome", outcome)],
        );
        let second = rule("early-rule", &[]);
        let mut second = second;
        second["priority"] = 0.into();
        let stored = decoded(&policy(json!([first, second]))).unwrap();
        let least = json!({
            "ruleId": "early-rule",
            "explanationCode": "a.b",
            "priority": 0,
            "selector": {
                "catalogItemIds": [], "productIds": [], "blueprintIds": [], "categoryIds": [],
                "options": [], "gradedItem": null, "priceBand": null,
                "seller": { "minimumReviewCount": null, "badgeKeys": [], "riskLevels": [] },
            },
            "outcome": {
                "minimumPhotoCount": 0, "requiredSlots": [], "sellerTrust": null,
                "buyerAcknowledgment": "none",
            },
        });
        let most = json!({
            "ruleId": "later-rule",
            "explanationCode": "a.b",
            "priority": 0,
            "selector": {
                "catalogItemIds": ["7", "a", "b"], "productIds": [], "blueprintIds": [], "categoryIds": [],
                "options": [
                    { "dimensionId": "dim_a", "optionId": "2" },
                    { "dimensionId": "dim_b", "optionId": "opt_1" },
                    { "dimensionId": "dim_B", "optionId": "opt_1" },
                ],
                "gradedItem": null,
                "priceBand": { "minimumAmount": "5.00", "maximumAmount": "12.50" },
                "seller": { "minimumReviewCount": null, "badgeKeys": [], "riskLevels": ["low"] },
            },
            "outcome": {
                "minimumPhotoCount": 2,
                "requiredSlots": [{
                    "slotId": "front", "viewKind": "front-side", "minimumWidthPixels": null,
                    "minimumHeightPixels": null, "maximumAgeHours": 24,
                }],
                "sellerTrust": {
                    "satisfaction": "any", "minimumReviewCount": 0, "acceptedBadgeKeys": ["a", "b"],
                },
                "buyerAcknowledgment": "none",
                "certificateNumber": { "minimumDigits": 7, "maximumDigits": 10 },
            },
        });
        let whole = json!({
            "schemaVersion": 1, "policyName": "Evidence", "lifecycle": "draft",
            "sourcePolicyDocumentId": null, "validation": null, "rules": [least, most],
        });
        assert_eq!(js::stringify(&stored), js::stringify(&whole));
        assert_eq!(
            js::stringify(&decoded(&stored).unwrap()),
            js::stringify(&whole)
        );
        // Whoever reads the policy takes it.
        assert!(
            chase_sets_marketplace_inventory_supply_runner::policy::Policy::read(&stored).is_ok()
        );
    }

    #[test]
    fn the_first_thing_wrong_with_a_rule_is_told() {
        let one = |path: &str, value: Value| told(json!([rule("a-rule", &[(path, value)])]));
        for (message, wanted) in [
            (
                told(json!("rules")),
                "Listing Evidence Policy rules must be a list.",
            ),
            (told(json!([1])), "rules[0] must be an object."),
            (
                one("/outcome", json!([])),
                "rules[0].outcome must be an object.",
            ),
            (
                one("/ruleId", json!("A")),
                "rules[0].ruleId has an invalid format.",
            ),
            (
                one("/ruleId", json!("ab")),
                "rules[0].ruleId has an invalid format.",
            ),
            (
                one("/explanationCode", Value::Null),
                "rules[0].explanationCode is required.",
            ),
            (
                one("/selector", json!([])),
                "rules[0].selector must be an object.",
            ),
            (
                one("/selector", json!({ "productIds": "a" })),
                "rules[0].selector.productIds must be a list.",
            ),
            (
                one("/selector", json!({ "productIds": ["a", " "] })),
                "rules[0].selector.productIds entry is required.",
            ),
            (
                one("/selector", json!({ "options": [{ "dimensionId": "a" }] })),
                "rules[0].selector.options[0].optionId is required.",
            ),
            (
                one(
                    "/selector",
                    json!({ "options": [{ "dimensionId": "a b", "optionId": "c" }] }),
                ),
                "rules[0].selector.options may only have ids of letters, digits and the marks - _ : and .",
            ),
            (
                one("/selector", json!({ "priceBand": { "minimumAmount": -1 } })),
                "rules[0].selector.priceBand.minimumAmount must be a non-negative decimal amount.",
            ),
            (
                one(
                    "/selector",
                    json!({ "priceBand": { "minimumAmount": 1, "maximumAmount": "1.0" } }),
                ),
                "rules[0].selector.priceBand maximum must be greater than its minimum.",
            ),
            (
                one("/outcome", json!({ "minimumPhotoCount": 101 })),
                "rules[0].outcome.minimumPhotoCount must be a whole number from 0 to 100.",
            ),
            (
                one(
                    "/outcome",
                    json!({ "sellerTrust": { "satisfaction": null } }),
                ),
                "rules[0].outcome.sellerTrust.satisfaction must be 'any'.",
            ),
            (
                one("/outcome", json!({ "sellerTrust": {} })),
                "rules[0].outcome.sellerTrust needs a positive review threshold or an accepted badge.",
            ),
            (
                one(
                    "/outcome",
                    json!({ "certificateNumber": { "minimumDigits": 2, "maximumDigits": 1 } }),
                ),
                "rules[0].outcome.certificateNumber.minimumDigits cannot be greater than its maximumDigits.",
            ),
            (one("/ruleId", json!({ "toString": 1 })), NO_TEXT),
        ] {
            assert_eq!(message, wanted);
        }
        let mut nameless = policy(json!([]));
        nameless["policyName"] = " ".into();
        let refused = Stop::refused("Listing Evidence Policy name is required.");
        assert_eq!(decoded(&nameless), Err(refused));
    }

    #[test]
    fn rules_that_cannot_hold_together_are_told_all_at_once() {
        let slots = |slots: Value| ("/outcome", json!({ "requiredSlots": slots }));
        let front = |view: &str, width: i64| json!({ "slotId": "front", "viewKind": view, "minimumWidthPixels": width });
        let format = json!({ "certificateNumber": { "minimumDigits": 1, "maximumDigits": 2 } });
        assert_eq!(
            told(json!([
                rule(
                    "a-rule",
                    &[slots(json!([front("near", 1), front("near", 2)]))]
                ),
                rule("a-rule", &[slots(json!([front("far", 1)]))]),
                rule("b-rule", &[("/outcome", format)]),
            ])),
            "Evidence slot 'front' has conflicting requirements in rule 'a-rule'. \
             Rule id 'a-rule' is duplicated. \
             Evidence slot 'front' uses view kind 'near' in rule 'a-rule' and 'far' in rule 'a-rule'. \
             Use different slot ids or one view kind. \
             Rule 'b-rule' sets a Certificate Number Format and must select at least one Option."
        );
    }
}
