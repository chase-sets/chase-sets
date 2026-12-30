//! A sync run, without a database.
use crate::{
    job::Scope,
    run::{Selected, ended, is_same_import, key, payload, selected},
};
use serde_json::{Value, json};

fn unit(provider: &str, unit: &str, more: Value) -> Value {
    let mut child = json!({ "provider": provider, "ingestionUnitKey": unit, "setId": " tsp " });
    let more = more.as_object().unwrap().clone();
    child.as_object_mut().unwrap().extend(more);
    json!({
        "providerKey": provider, "unitKey": unit, "profileKey": "p", "profileVersion": "1",
        "displayName": unit, "role": "reference-data", "requirement": "required",
        "selected": true, "eligibility": "eligible", "childExecutionScope": child,
        "profileContentDigest": "d1", "blockers": [],
    })
}

fn one(provider: &str, key: &str, more: Value) -> Selected {
    let plan = json!({ "units": [unit(provider, key, more)] });
    selected(&plan).unwrap().remove(0)
}

const CARDS: &str = "scryfall:mtg:single-card:reference-data";

#[test]
fn a_run_is_of_the_units_that_go_in_the_order_of_their_keys() {
    let mut left = unit("mtgjson", "mtgjson:mtg:left", json!({}));
    left["selected"] = false.into();
    let mut blocked = unit("mtgjson", "mtgjson:mtg:blocked", json!({}));
    blocked["eligibility"] = "blocked".into();
    let mut bare = unit("mtgjson", "mtgjson:mtg:bare", json!({}));
    bare["childExecutionScope"] = Value::Null;
    let units = ["a1:b", "a:b", "B:a"].map(|key| unit("scryfall", key, json!({})));
    let plan = json!({ "units": [left, blocked, bare, units[0], units[1], units[2]] });
    let units = selected(&plan).unwrap();
    let keys: Vec<_> = units.iter().map(Selected::unit).collect();
    // As `localeCompare` has them.
    assert_eq!(keys, ["a:b", "a1:b", "B:a"]);
    let value = &units[0].value;
    assert_eq!(value["childExecutionScope"]["setId"], "tsp");
    assert_eq!(value["profileContentDigest"], "d1");
    assert!(value.get("blockers").is_none());
}

#[test]
fn what_is_settled_is_skipped_unless_asking_again_may_tell_more() {
    let cards = one("scryfall", CARDS, json!({}));
    let paid = one("scrydex", "scrydex:one-piece:single-card:x", json!({}));
    let names = json!({ "execution": "extension-set-names" });
    let names = one("tcgplayer", "tcgplayer:mtg:sealed-product:x", names);
    let numbered = "tcgplayer:yugioh:single-card:source-observation-import";
    let numbered = one("tcgplayer", numbered, json!({}));
    assert!(cards.may_be_skipped(false) && !cards.may_be_skipped(true));
    // It costs nothing to leave a paid one alone.
    assert!(paid.may_be_skipped(true));
    assert!(!names.may_be_skipped(false) && !numbered.may_be_skipped(false));

    let same = json!({ "provider": "scryfall", "ingestionUnitKey": CARDS, "setId": "tsp",
        "profileContentDigest": "d1", "count": 5 });
    assert!(cards.is_settled("settled", &same));
    assert!(!cards.is_settled("running", &same));
    for (member, other) in [
        ("setId", json!("xyz")),
        ("profileContentDigest", json!("d2")),
    ] {
        let mut stored = same.clone();
        stored[member] = other;
        assert!(!cards.is_settled("settled", &stored), "{member}");
    }
    // One from before the digest was kept answers only where asking again costs something.
    let old = |unit: &Selected| unit.scope.value();
    assert!(!cards.is_settled("settled", &old(&cards)));
    assert!(paid.is_settled("settled", &old(&paid)));
    assert!(!cards.is_settled("settled", &Value::Null));
}

#[test]
fn a_unit_is_found_under_the_key_of_a_set_or_of_a_batch() {
    let cards = one("scryfall", CARDS, json!({ "language": "en" }));
    let scope = |more: Value| {
        let mut scope = json!({ "productDomain": "magic",
            "reference": { "kind": "set", "scopeRecordId": "s1" } });
        let more = more.as_object().unwrap().clone();
        scope.as_object_mut().unwrap().extend(more);
        scope
    };
    let batch = cards.keys(&scope(json!({ "productForm": null, "languageCode": null })));
    let page = json!({ "productForm": "single-card", "languageCode": "en" });
    let page = cards.keys(&scope(page));
    assert_eq!((batch.len(), page.len()), (4, 4));
    assert!(batch.iter().all(|key| page.contains(key)));
    let other = cards.keys(&scope(json!({ "languageCode": "ja" })));
    assert_eq!(other.len(), 6);
}

#[test]
fn a_run_answers_for_its_operator_and_its_choice_only() {
    let units = [one("scryfall", CARDS, json!({}))];
    let context = |user: &str| json!({ "tenantId": "t", "audit": { "forAccountId": "a", "performedByUserId": user } });
    let scope = json!({ "productDomain": "magic", "productForm": null });
    let first = key(&context("u"), &scope, &units, None);
    assert_eq!(first.len(), 64);
    assert_ne!(first, key(&context("v"), &scope, &units, None));
    let again = key(
        &context("u"),
        &scope,
        &units,
        Some("2026-01-01T00:00:00.000Z"),
    );
    assert_eq!(
        again,
        format!("{first}:import-again:2026-01-01T00:00:00.000Z")
    );
}

#[test]
fn an_import_under_way_is_the_same_by_scope_and_version() {
    let scope = Scope::read(&json!({ "provider": "scryfall", "setId": "tsp" }));
    let version = |version: &str| {
        json!({ "providerKey": "scryfall", "profileKey": "p", "profileVersion": version,
            "ingestionUnitKey": CARDS, "lifecycle": version })
    };
    let asked = payload(&scope, "job_1", &version("1"));
    assert!(is_same_import(&asked, &scope, &version("1")));
    assert!(!is_same_import(&asked, &scope, &version("2")));
    let other = Scope::read(&json!({ "provider": "scryfall", "setId": "xyz" }));
    assert!(!is_same_import(&asked, &other, &version("1")));
}

#[test]
fn a_run_fails_with_the_first_refusal() {
    let unit = one("scryfall", CARDS, json!({}));
    let asked = unit.link(Some("job_1"), "attached-to-child-payload", None);
    let refused = unit.link(None, "child-enqueue-failed", Some("No."));
    let last = unit.link(None, "child-enqueue-failed", Some("Never."));
    let links = [asked.clone(), refused, last];
    let (status, progress, words) = ended(&links, 3);
    assert_eq!((status, words), ("failed", Some("No.")));
    let told = json!({ "phase": "failed", "completed": 3, "total": 3, "currentName": null,
        "status": "child-job-failed" });
    assert_eq!(progress, told);
    let links = [asked];
    let (status, progress, words) = ended(&links, 1);
    assert_eq!((status, words), ("completed", None));
    assert_eq!(progress["status"], "child-job-enqueued");
}
