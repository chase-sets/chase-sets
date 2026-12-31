//! What becomes of a draft of the policy of evidence: `validateDraft`, `rejectDraft` and `activateDraft` of
//! `runtime.ts`. A draft is read from its own events, for the table can still show one that was just changed.

use crate::{
    NAME, changes, documents,
    evidence::compiled,
    evidence_policy::{MISSING, POLICY},
    evidence_rules::decoded,
    text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_marketplace_inventory_supply_runner::policy::{Facts, KEY, Policy, hash};
use chase_sets_policy_documents::{
    CHANGED, Change, Decode, Document, Instead, Maker, Stated, Stop,
    body::{Fields, Window, Words},
    history, overtaken, replace, stated, stream,
};
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const NOT_A_DRAFT: &str = "Only an inactive Listing Evidence Policy draft can be validated.";
pub const NOT_REJECTED: &str = "Only a draft or validated policy version can be rejected.";
pub const NO_BEGINNING: &str =
    "An explicit effective time is required before activation, for example 2026-12-28T00:00:00Z.";
pub const NO_END: &str = "effectiveUntil must be a time after effectiveFrom, for example 2026-12-28T00:00:00Z. Leave it out for no end.";
pub const ACTIVATED: &str = "This draft has already been activated.";
pub const NOT_VALIDATED: &str =
    "The Listing Evidence Policy draft must be validated before activation.";
pub const OUTDATED: &str = "The draft changed after validation; validate it again.";
pub const NOT_ACKNOWLEDGED: &str =
    "Activation requires acknowledgment of the current Policy Impact Preview.";

/// When a policy is to be in force.
const ACTIVE: Words = Words {
    from: NO_BEGINNING,
    until: NO_END,
    order: NO_END,
};

/// How many listings are read at a time.
const PAGE: usize = 500;
/// How many of those a change concerns are told by name.
const SAMPLE: usize = 20;

/// The ids a rule names, and where Marketplace keeps what it knows of them.
const REFERENCES: [(&str, &str); 6] = [
    (
        "catalogItemIds",
        "SELECT catalog_item_id AS id FROM marketplace_catalog_items WHERE catalog_item_id = ANY($1)",
    ),
    (
        "productIds",
        "SELECT DISTINCT product_id AS id FROM marketplace_supply_items WHERE product_id = ANY($1)",
    ),
    (
        "blueprintIds",
        "SELECT blueprint_id AS id FROM marketplace_catalog_blueprints WHERE blueprint_id = ANY($1)",
    ),
    (
        "categoryIds",
        "SELECT category_id AS id FROM marketplace_catalog_categories WHERE category_id = ANY($1)",
    ),
    (
        "optionIds",
        "SELECT option_id AS id FROM marketplace_catalog_dimension_options WHERE option_id = ANY($1)",
    ),
    (
        "dimensionIds",
        "SELECT dimension_id AS id FROM marketplace_catalog_dimensions WHERE dimension_id = ANY($1)",
    ),
];

/// The listings after one, with what a rule can select them by.
const LISTED: &str = "SELECT listing.listing_id, listing.catalog_catalog_item_id AS catalog_item_id, \
    listing.product_id, catalog_item.blueprint_id, catalog_item.category_ids, listing.selected_options, \
    listing.graded_card, listing.price_amount::text AS price_amount, account.rating_count_as_seller, \
    account.badges \
    FROM marketplace_listing_pages AS listing \
    LEFT JOIN marketplace_catalog_items AS catalog_item \
    ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id \
    LEFT JOIN marketplace_account_pages AS account ON account.account_id = listing.account_id \
    WHERE listing.listing_id > $1 ORDER BY listing.listing_id LIMIT $2";

/// `getDraft`: a document of this policy, whose value is in the one form every command stores.
async fn drafted(db: &Pool, id: &str) -> Result<Stated, Stop> {
    let history = history(db, &stream(id)).await?;
    let mut draft = stated(&history, KEY)?.ok_or_else(|| Stop::refused(MISSING))?;
    draft.value = decoded(&draft.value)?;
    Ok(draft)
}

fn is_open(draft: &Stated) -> bool {
    !draft.is_active
        && (draft.value["lifecycle"] == "draft" || draft.value["lifecycle"] == "validated")
}

/// The value of a draft, at another step of its life.
fn at_step(draft: &Stated, lifecycle: &str) -> Value {
    let mut value = draft.value.clone();
    value["lifecycle"] = lifecycle.into();
    value
}

/// When a draft holds. It says so itself, and it has no end.
fn window(draft: &Stated) -> Result<Window, Stop> {
    let from = json!({ "effectiveFrom": draft.from });
    Window::read(Fields::of(&from, "")?, "", &documents::WINDOW)
}

/// `reviseDraft`: the version it has then. It is changed only as it was read.
async fn revise(
    db: &Pool,
    maker: &Maker,
    id: &str,
    draft: &Stated,
    value: &Value,
) -> Result<usize, Stop> {
    let window = window(draft)?;
    let change = Change {
        is_active: false,
        window: &window,
        value,
    };
    let event = maker.document(&Document::held(id, KEY.to_owned()), &change);
    let stream = stream(id);
    let stored = maker
        .append(db, NAME, &[(&stream, draft.version, event)])
        .await;
    stored.map_err(overtaken)?;
    Ok(draft.version + 1)
}

/// `POST /listing-evidence-policy/drafts/{id}/validate`: what is wrong with a draft, and what it would change. One
/// that names only what there is counts as validated from then on.
pub async fn validate(db: &Pool, maker: &Maker, id: &str) -> Result<Answer, Failed> {
    let asked = async {
        let draft = drafted(db, id).await?;
        if !is_open(&draft) {
            return Err(Stop::refused(NOT_A_DRAFT));
        }
        let mut told = checked(db, &draft.value).await?;
        let is_valid = told["valid"] == true;
        let mut version = draft.version;
        if is_valid {
            let mut value = at_step(&draft, "validated");
            value["validation"] = json!({
                "validatedAt": now(),
                "policyHash": told["policyHash"],
                "impactPreviewHash": told["impactPreview"]["previewHash"],
            });
            let stored = revise(db, maker, id, &draft, &value).await;
            version = stored.map_err(|stop| match stop {
                Stop::Refused(told) if told != CHANGED => Stop::Failed(Failed(
                    "a draft that was checked could not be stored".into(),
                )),
                stop => stop,
            })?;
        }
        let mut answer = json!({ "documentId": id, "version": version });
        if let (Some(answer), Some(told)) = (answer.as_object_mut(), told.as_object_mut()) {
            answer.append(told);
        }
        let status = if is_valid {
            StatusCode::OK
        } else {
            StatusCode::UNPROCESSABLE_ENTITY
        };
        Ok(Answer::new(status, answer))
    };
    asked.await.or_else(Stop::answer)
}

/// `POST /listing-evidence-policy/drafts/{id}/reject`
pub async fn reject(db: &Pool, maker: &Maker, id: &str) -> Result<Answer, Failed> {
    let asked = async {
        let draft = drafted(db, id).await?;
        if !is_open(&draft) {
            return Err(Stop::refused(NOT_REJECTED));
        }
        let mut value = at_step(&draft, "rejected");
        value["validation"] = Value::Null;
        let version = revise(db, maker, id, &draft, &value).await?;
        Ok(Answer::ok(json!({ "documentId": id, "version": version })))
    };
    asked.await.or_else(Stop::answer)
}

/// `POST /listing-evidence-policy/drafts/{id}/activate`: a document that is in force from the time that is asked for,
/// instead of the one that is now. One append makes the one, ends the other, and closes the draft.
pub async fn activate(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match changes::sent(body).await {
        Ok(Some(body)) => body,
        Ok(None) => return Ok(rejected(changes::UNREADABLE)),
        Err(refused) => return Ok(refused),
    };
    let asked = async {
        let body = Fields::of(&body, "effectiveFrom")?;
        let acknowledged = body.text("impactAcknowledgmentHash")?;
        let window = Window::read(body, "", &ACTIVE)?;
        let draft = drafted(db, id).await?;
        let validation = &draft.value["validation"];
        if draft.value["lifecycle"] == "superseded" {
            return Err(Stop::refused(ACTIVATED));
        }
        if draft.is_active || draft.value["lifecycle"] != "validated" || validation.is_null() {
            return Err(Stop::refused(NOT_VALIDATED));
        }
        let hash = hashed(&draft.value)?.1;
        if validation["policyHash"] != hash {
            return Err(Stop::refused(OUTDATED));
        }
        if validation["impactPreviewHash"] != acknowledged {
            return Err(Stop::refused(NOT_ACKNOWLEDGED));
        }
        let now = now();
        let ends = documents::in_force(db, KEY, &now)
            .await?
            .map(|found| found.id);
        let mut value = at_step(&draft, "active");
        value["sourcePolicyDocumentId"] = id.into();
        let change = Change {
            is_active: true,
            window: &window,
            value: &value,
        };
        let closed = Change {
            is_active: false,
            window: &self::window(&draft)?,
            value: &at_step(&draft, "superseded"),
        };
        let instead = Instead {
            ends: ends.as_deref().map(|ends| (ends, decoded as Decode)),
            with: Some((id, draft.version, &closed)),
        };
        let made = replace(db, POLICY, instead, &change, maker).await?;
        let is_ahead = is_later(&window, &now)?;
        let told =
            json!({ "policyId": made, "version": 1, "policyHash": hash, "scheduled": is_ahead });
        Ok(Answer::new(StatusCode::CREATED, told))
    };
    asked.await.or_else(|stop| match stop {
        Stop::Refused(message) => Ok(rejected(&message)),
        Stop::Overtaken => Ok(rejected(CHANGED)),
        Stop::Failed(failed) => Err(failed),
    })
}

fn rejected(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "activation_rejected", message)
}

/// Whether a window begins after a moment.
fn is_later(window: &Window, now: &str) -> Result<bool, Stop> {
    let now = chase_sets_policy_documents::instant::instant(now);
    Ok(window.begins > now.ok_or_else(documents::unread)?)
}

/// A policy as its rules are judged by, and its hash.
fn hashed(value: &Value) -> Result<(Policy, String), Stop> {
    let policy = Policy::read(value).map_err(|_| documents::unread())?;
    let hash = policy.hash().map_err(|_| documents::unread())?;
    Ok((policy, hash))
}

/// `validateValue`
async fn checked(db: &Pool, value: &Value) -> Result<Value, Stop> {
    let before = match documents::in_force(db, KEY, &now()).await? {
        Some(found) => decoded(&found.value)?,
        None => decoded(&compiled()?)?,
    };
    let diagnostics = unknown(db, value).await?;
    let (after, hash) = hashed(value)?;
    let impact = impact(db, &hashed(&before)?.0, &after, &hash).await?;
    Ok(json!({
        "valid": diagnostics.is_empty(),
        "diagnostics": diagnostics,
        "policyHash": hash,
        "semanticDiff": difference(&before, value),
        "impactPreview": impact,
    }))
}

fn rules(policy: &Value) -> &[Value] {
    policy["rules"].as_array().map_or(&[], Vec::as_slice)
}

/// The ids of one kind that the rules name, each once, in the order they are named in.
fn named<'a>(policy: &'a Value, kind: &str) -> Vec<&'a str> {
    let mut ids: Vec<&str> = Vec::new();
    for rule in rules(policy) {
        let selector = &rule["selector"];
        let of_option = match kind {
            "optionIds" => Some("optionId"),
            "dimensionIds" => Some("dimensionId"),
            _ => None,
        };
        let list = &selector[if of_option.is_some() { "options" } else { kind }];
        for item in list.as_array().into_iter().flatten() {
            let id = of_option.map_or(item, |name| &item[name]).as_str();
            ids.extend(id.filter(|id| !ids.contains(id)));
        }
    }
    ids
}

/// `validateReferences`: every id that Marketplace knows nothing of.
async fn unknown(db: &Pool, policy: &Value) -> Result<Vec<Value>, Failed> {
    let mut told = Vec::new();
    for (kind, statement) in REFERENCES {
        let ids = named(policy, kind);
        if ids.is_empty() {
            continue;
        }
        let known = rows::all(db, statement, &[Bind::Texts(&ids)]).await?;
        let known: Vec<&str> = known
            .iter()
            .filter_map(|row| row.get("id")?.as_str())
            .collect();
        told.extend(ids.iter().filter(|id| !known.contains(id)).map(|id| json!({
            "code": "invalid_reference",
            "path": kind,
            "message": format!("{kind} reference '{id}' does not exist in Marketplace's projected stable Catalog facts."),
        })));
    }
    Ok(told)
}

/// `semanticDiff`: which rules one policy has and the other has not, or has in other words.
fn difference(before: &Value, after: &Value) -> Value {
    let find = |policy, id: &Value| rules(policy).iter().find(|rule| rule["ruleId"] == *id);
    let ids = |of, is_told: &dyn Fn(&Value) -> bool| {
        let told = rules(of).iter().filter(|rule| is_told(rule));
        let mut ids: Vec<&str> = told.filter_map(|rule| rule["ruleId"].as_str()).collect();
        // They have only characters whose bytes are in the order of JavaScript's `sort`.
        ids.sort_unstable();
        ids.into_iter().map(Value::from).collect::<Vec<_>>()
    };
    json!({
        "addedRuleIds": ids(after, &|rule| find(before, &rule["ruleId"]).is_none()),
        "removedRuleIds": ids(before, &|rule| find(after, &rule["ruleId"]).is_none()),
        "changedRuleIds": ids(after, &|rule| find(before, &rule["ruleId"]).is_some_and(|old| old != rule)),
    })
}

/// `impactPreview`: of how many listings the two policies ask something else.
async fn impact(db: &Pool, before: &Policy, after: &Policy, hash: &str) -> Result<Value, Failed> {
    let mut last = String::new();
    let mut count = 0_u64;
    let mut sample = Vec::new();
    loop {
        let page = [Bind::Text(&last), Bind::Whole(PAGE as i64)];
        let listings = rows::all(db, LISTED, &page).await?;
        for listing in &listings {
            let Some((id, before, after)) = asked_otherwise(listing, before, after)? else {
                continue;
            };
            count += 1;
            if sample.len() < SAMPLE {
                sample.push(json!({
                    "listingId": id,
                    "beforeMatchedRuleIds": before,
                    "afterMatchedRuleIds": after,
                }));
            }
        }
        match listings.last() {
            None => break,
            Some(listing) => last = text(listing, "listing_id")?.to_owned(),
        }
    }
    Ok(previewed(count, sample, hash)?)
}

/// What is told of the listings a change concerns, with the hash an operator acknowledges it by.
fn previewed(count: u64, sample: Vec<Value>, hash: &str) -> Result<Value, Failed> {
    let mut told = json!({ "impactedListingCount": count, "sample": sample });
    let mut seen = told.clone();
    seen["candidatePolicyHash"] = hash.into();
    told["previewHash"] = self::hash(&seen).map_err(|_| documents::unread())?.into();
    Ok(told)
}

type Matched<'a> = (&'a str, Vec<&'a str>, Vec<&'a str>);

/// A listing that the two policies do not ask the same of, with the rules of each that match it: `factsFromRow` and
/// `evaluationSignature`.
fn asked_otherwise<'a>(
    listing: &'a Map<String, Value>,
    before: &'a Policy,
    after: &'a Policy,
) -> Result<Option<Matched<'a>>, Failed> {
    let of = |name: &str| listing.get(name).unwrap_or(&Value::Null);
    let word = |name: &str| listing.get(name).and_then(Value::as_str);
    let list = |name: &str| of(name).as_array().map_or(&[][..], Vec::as_slice);
    let texts = |name: &str| -> Vec<String> {
        let texts = list(name).iter().filter_map(Value::as_str);
        texts.map(str::to_owned).collect()
    };
    let options = list("selected_options").iter().filter_map(|option| {
        let part = |name: &str| option.get(name)?.as_str();
        Some((part("dimensionId")?, part("optionId")?))
    });
    let options: Vec<(&str, &str)> = options.collect();
    let (categories, badges) = (texts("category_ids"), texts("badges"));
    let facts = Facts {
        // No rule names an empty id.
        catalog_item: word("catalog_item_id").unwrap_or_default(),
        product: word("product_id").unwrap_or_default(),
        blueprint: word("blueprint_id"),
        categories: &categories,
        options: Some(&options),
        graded: !of("graded_card").is_null(),
        price: text(listing, "price_amount")?,
        reviews: of("rating_count_as_seller").as_i64().unwrap_or(0),
        badges: &badges,
    };
    let asks = |policy: &'a Policy| {
        let asked = policy.asks(&facts).map_err(|_| documents::unread())?;
        asked.ok_or_else(documents::unread)
    };
    let (before, after) = (asks(before)?, asks(after)?);
    let is_same = before.rules() == after.rules() && before.requirements == after.requirements;
    Ok((!is_same).then(|| {
        (
            word("listing_id").unwrap_or_default(),
            before.rules(),
            after.rules(),
        )
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js;

    fn policy(rules: Value) -> Value {
        let policy =
            json!({ "schemaVersion": 1, "policyName": "a", "lifecycle": "draft", "rules": rules });
        decoded(&policy).unwrap()
    }

    fn rule(id: &str, selector: Value, photos: i64) -> Value {
        json!({
            "ruleId": id, "explanationCode": "a.b", "selector": selector,
            "outcome": { "minimumPhotoCount": photos },
        })
    }

    #[test]
    fn a_rule_is_new_gone_or_in_other_words() {
        let nothing = || json!({});
        let before = policy(json!([
            rule("same", nothing(), 1),
            rule("other", nothing(), 1),
            rule("gone", nothing(), 1),
        ]));
        let after = policy(json!([
            { "ruleId": "same", "explanationCode": "a.b", "priority": 0, "outcome": { "minimumPhotoCount": "1" } },
            rule("other", nothing(), 2),
            rule("new-b", nothing(), 1),
            rule("new-a", nothing(), 1),
        ]));
        let told = json!({
            "addedRuleIds": ["new-a", "new-b"], "removedRuleIds": ["gone"], "changedRuleIds": ["other"],
        });
        assert_eq!(
            js::stringify(&difference(&before, &after)),
            js::stringify(&told)
        );
    }

    #[test]
    fn an_id_is_looked_for_once_in_the_order_of_the_rules() {
        let option =
            |dimension: &str, option: &str| json!({ "dimensionId": dimension, "optionId": option });
        let policy = policy(json!([
            rule(
                "a-rule",
                json!({ "productIds": ["b", "a"], "options": [option("dim_b", "opt_1")] }),
                0
            ),
            rule(
                "b-rule",
                json!({ "productIds": ["c", "a"], "options": [option("dim_a", "opt_1")] }),
                0
            ),
        ]));
        assert_eq!(named(&policy, "productIds"), ["a", "b", "c"]);
        assert_eq!(named(&policy, "dimensionIds"), ["dim_b", "dim_a"]);
        assert_eq!(named(&policy, "optionIds"), ["opt_1"]);
        assert!(named(&policy, "categoryIds").is_empty());
    }

    #[test]
    fn a_listing_is_told_where_something_else_is_asked_of_it() {
        let listing = json!({
            "listing_id": "lst_1", "catalog_item_id": "cat_1", "product_id": null, "blueprint_id": null,
            "category_ids": ["one", 2], "selected_options": [{ "dimensionId": "d", "optionId": "o" }, 1],
            "graded_card": null, "price_amount": "10.00", "rating_count_as_seller": null, "badges": {},
        });
        let listing = listing.as_object().unwrap();
        let read = |rules: Value| hashed(&policy(rules)).unwrap().0;
        let none = read(json!([rule("a-rule", json!({ "gradedItem": true }), 3)]));
        let chosen =
            json!({ "categoryIds": ["one"], "options": [{ "dimensionId": "d", "optionId": "o" }] });
        let one = read(json!([rule("b-rule", chosen.clone(), 1)]));
        let two = read(json!([rule("b-rule", chosen, 2)]));
        let differs = |before, after| asked_otherwise(listing, before, after).unwrap();
        assert_eq!(
            differs(&none, &one),
            Some(("lst_1", vec![], vec!["b-rule"]))
        );
        assert_eq!(
            differs(&one, &two),
            Some(("lst_1", vec!["b-rule"], vec!["b-rule"]))
        );
        assert_eq!(differs(&one, &one), None);
    }

    /// The hash is Node's of the same preview.
    #[test]
    fn a_preview_is_acknowledged_by_its_hash() {
        let sample = json!({ "listingId": "lst_1", "beforeMatchedRuleIds": [], "afterMatchedRuleIds": ["a"] });
        let told = previewed(1, vec![sample.clone()], "sha256:1").unwrap();
        let text = r#"{"candidatePolicyHash":"sha256:1","impactedListingCount":1,"sample":[{"afterMatchedRuleIds":["a"],"beforeMatchedRuleIds":[],"listingId":"lst_1"}]}"#;
        assert_eq!(
            told["previewHash"],
            hash(&serde_json::from_str(text).unwrap()).unwrap()
        );
        assert_eq!(
            told["previewHash"],
            "sha256:c30f2313872c8f31ae8cffe701b6644fbf2b03d9d62f76289b636e7c7527b7e0"
        );
        let names: Vec<&String> = told.as_object().unwrap().keys().collect();
        assert_eq!(names, ["impactedListingCount", "sample", "previewHash"]);
    }

    #[test]
    fn a_draft_is_open_until_it_is_rejected_or_in_force() {
        for (is_active, lifecycle, wanted) in [
            (false, "draft", true),
            (false, "validated", true),
            (false, "rejected", false),
            (false, "superseded", false),
            (true, "draft", false),
        ] {
            let draft = Stated {
                is_active,
                from: String::new(),
                value: json!({ "lifecycle": lifecycle }),
                version: 1,
            };
            assert_eq!(is_open(&draft), wanted, "{is_active} {lifecycle}");
        }
    }

    #[test]
    fn a_policy_is_scheduled_until_it_begins() {
        let begins = |from: &str| {
            let body = json!({ "effectiveFrom": from });
            Window::read(Fields::of(&body, "").unwrap(), "", &ACTIVE).unwrap()
        };
        let now = "2026-12-01T00:00:00.000Z";
        for (from, wanted) in [("2026-12-01", false), ("2026-12-01T00:00:00.001Z", true)] {
            assert_eq!(is_later(&begins(from), now), Ok(wanted), "{from}");
        }
    }
}
