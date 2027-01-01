use super::*;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{By, Correction};
use serde_json::json;

const FOIL: &str = "Standard Set Foil";
const ORDINARY: &str = "Standard Set";

fn products(keys: &[&str]) -> Vec<Value> {
    let keys = keys.iter();
    keys.map(|key| json!({ "providerKey": "tcgplayer", "externalKey": key }))
        .collect()
}

/// A card that TCGdex calls so and sells as these, of an import that proposes "1", "2" and "3".
fn foils(is_held: bool, added: &[&str]) -> InFinish {
    InFinish {
        candidate: "c1".into(),
        field: Some("finish".into()),
        is_held,
        proposed: products(&["1", "2", "3"]),
        added: products(added),
        cards: vec![Card::of(&json!({
            "cardVariantLabel": " Standard Set Foil",
            "externalCatalogItemReferences": products(&["2", "3", "4"]),
        }))],
    }
}

fn item(finish: &str, linked: &[&str]) -> Item {
    let mut item = Item::default();
    item.told = json!({
        "fieldValues": [
            { "fieldId": "name", "value": "Standard Set Foil?" },
            { "fieldId": "finish", "value": finish },
        ],
        "externalCatalogItemReferences": products(linked),
    });
    item
}

fn entry(kind: &str, payload: Value, by: Option<&str>) -> Entry {
    Entry {
        kind: kind.into(),
        payload,
        by: by.map(Correction::of).map(By::Candidate),
        at: None,
    }
}

fn finished(by: Option<&str>) -> Entry {
    let payload = json!({ "fieldId": "finish", "value": FOIL });
    entry(FIELD_SET, payload, by)
}

fn unlinked(key: &str, by: Option<&str>) -> Entry {
    let payload = json!({ "providerKey": "TCGplayer ", "externalKey": key });
    entry(UNLINKED, payload, by)
}

#[track_caller]
fn links(of: InFinish, item: &Item, history: &[Entry], expected: &[&str]) {
    let of = References::InFinish(of);
    let found = of.for_item(item, history).into_iter();
    let found: Vec<&str> = found.filter_map(|of| text(of, "externalKey")).collect();
    assert_eq!(found, expected);
}

#[test]
fn an_item_in_another_finish_gets_none() {
    let new = || foils(false, &["3"]);
    links(new(), &item(FOIL, &["1"]), &[], &["3"]);
    links(new(), &item(ORDINARY, &["1"]), &[], &[]);
    links(new(), &Item::default(), &[], &[]);
    // Every record has to agree.
    let mut two = new();
    two.cards
        .push(Card::of(&json!({ "cardVariantLabel": ORDINARY })));
    links(two, &item(FOIL, &[]), &[], &[]);
    // A plan that names no field means any.
    let mut older = new();
    older.field = None;
    links(older.clone(), &item(FOIL, &[]), &[], &["3"]);
    links(older, &item(ORDINARY, &[]), &[], &[]);
}

#[test]
fn an_item_that_was_corrected_gets_all_of_its_finish() {
    let of = || foils(false, &[]);
    links(of(), &item(FOIL, &["1"]), &[], &[]);
    links(of(), &item(FOIL, &["1"]), &[finished(None)], &[]);
    links(of(), &item(FOIL, &["1"]), &[finished(Some("c2"))], &[]);
    links(
        of(),
        &item(FOIL, &["1"]),
        &[finished(Some("c1"))],
        &["2", "3"],
    );
    // What the correction unlinked can come back, and what a person did stays off.
    let by = |first, second| {
        let changes = [unlinked("2", first), unlinked("2", second)];
        [vec![finished(Some("c1"))], changes.into()].concat()
    };
    links(
        of(),
        &item(FOIL, &[]),
        &by(None, Some("c1")),
        &["1", "2", "3"],
    );
    links(of(), &item(FOIL, &[]), &by(Some("c1"), None), &["1", "3"]);
    links(
        of(),
        &item(FOIL, &["2"]),
        &by(Some("c1"), None),
        &["1", "3"],
    );
}

#[test]
fn a_held_finish_gets_only_what_its_own_record_sells() {
    let of = || foils(true, &["1"]);
    links(of(), &item(FOIL, &["3"]), &[], &["2"]);
    links(of(), &item(ORDINARY, &[]), &[], &[]);
}

#[test]
fn only_tcgdex_cards_depend_on_the_finish() {
    let held = Candidate::default();
    let of = |provider: &str, kind: &str, proposed: &[&str], is_held| {
        let row = Row {
            id: "o".into(),
            run: None,
            provider: provider.into(),
            external: "e".into(),
            language: "en".into(),
            hash: "h".into(),
            profile: "p".into(),
            version: "1".into(),
            fingerprint: "f".into(),
            observed_at: "2026-12-31T00:00:00.000Z".into(),
            normalized: json!({ "kind": kind }).into(),
            status: "observed".into(),
            item: None,
        };
        let incoming = json!({
            "membership": [{ "observationId": "o", "providerKey": provider }],
            "proposedExternalCatalogItemReferences": products(proposed),
        });
        let rows = HashMap::from([("o".to_owned(), row)]);
        References::of(&held, &incoming, &rows, is_held, products(&["1"]))
    };
    let these = |keys| References::These(products(keys));
    assert_eq!(of("scryfall", "pokemon-card", &["1"], false), these(&["1"]));
    assert_eq!(of("tcgdex", "sealed", &["1"], false), these(&["1"]));
    assert_eq!(of("tcgdex", "pokemon-card", &[], false), these(&[]));
    assert!(these(&[]).is_none());
    let waiting = |is_held| of("tcgdex", "pokemon-card", &["1", "2"], is_held).waiting();
    assert_eq!((waiting(false), waiting(true)), (1, 0));
}
