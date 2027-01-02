use super::super::super::tests::{CANDIDATE, RECORD, item as made, pokemon, run_as};
use super::*;
use crate::promotion::tests::World;

const FIELD: &str = "id-type";
const LINKED: &str = "catalog.catalog-item.external-catalog-item-reference-linked";
const SKIPPED: &str = "skipped-not-eligible";
const STANDARD: &str = "Standard Set";
const FOIL: &str = "Standard Set Foil";
const UNKNOWN: &str = "Unclassified Variant - Unknown Finish";

/// What a record says of its finish, in which finishes the card was printed, and its products.
fn finish(label: &str, marks: &[&str], products: &[&str]) -> Value {
    let (key, source) = match label {
        STANDARD => ("standard", "normal"),
        FOIL => ("holofoil", "holo"),
        _ => (facts::UNKNOWN_FINISH, "unknownFinish"),
    };
    let marks = marks.iter().map(|mark| ((*mark).to_owned(), true.into()));
    let products = products.iter();
    json!({
        "cardVariantKey": key,
        "cardVariantLabel": label,
        "cardVariantSourceKey": source,
        "variants": marks.collect::<serde_json::Map<_, _>>(),
        "externalCatalogItemReferences": products
            .map(|key| json!({ "providerKey": "tcgplayer", "externalKey": key }))
            .collect::<Value>(),
    })
}

fn standard() -> Value {
    finish(STANDARD, &["normal"], &["product:1", "product:9"])
}

fn foil() -> Value {
    finish(FOIL, &["holo"], &["product:2", "product:9"])
}

fn put(facts: &mut Value, change: &Value) {
    for (member, value) in change.as_object().unwrap() {
        facts[member] = value.clone();
    }
}

/// An ordinary card that was promoted, and the stream of its Item.
fn promoted() -> (World, String) {
    promoted_with(|_, _| {})
}

/// The same after a change of its record and its approved snapshot.
fn promoted_with(change: fn(&mut Value, &mut Value)) -> (World, String) {
    let mut world = pokemon(Value::Null);
    let record = &mut world.streams.get_mut(RECORD).unwrap()[0].payload;
    put(&mut record["normalized"], &standard());
    let snapshot = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"];
    snapshot["identity"]["variantKey"] = "standard".into();
    snapshot["identity"]["productForm"] = "pokemon-card".into();
    snapshot["proposedExternalCatalogItemReferences"] =
        standard()["externalCatalogItemReferences"].clone();
    let mut approved = snapshot.take();
    change(
        &mut world.streams.get_mut(RECORD).unwrap()[0].payload,
        &mut approved,
    );
    world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"] = approved;
    let told = run(&mut world, "job_1");
    assert_eq!(told.status, "promoted", "{}", told.value);
    let (stream, item) = made(&world);
    assert_eq!(item.field(FIELD), Some(&STANDARD.into()));
    assert_eq!(products(&world), ["product:1", "product:9"]);
    (world, stream)
}

fn run(world: &mut World, job: &str) -> Told {
    run_as(world, job, &Err("none".into()))
}

/// What the record says from now on.
fn says(world: &mut World, change: &Value) {
    let history = &world.streams[RECORD];
    let (mut own, hash) = (
        history[0].payload.clone(),
        format!("h{}", history.len() + 1),
    );
    put(&mut own["normalized"], change);
    own["sourceRecordHash"] = hash.into();
    world.add(RECORD, "catalog.source-observation.changed", own);
}

fn products(world: &World) -> Vec<String> {
    let (_, item) = made(world);
    let mut keys: Vec<String> = { list(&item.told, "externalCatalogItemReferences").iter() }
        .filter_map(|of| text(of, "externalKey").map(str::to_owned))
        .collect();
    keys.sort();
    keys
}

fn has(world: &World, field: &str) -> Value {
    made(world).1.field(field).cloned().unwrap_or_default()
}

fn holder() -> String {
    let identity = json!({
        "scopeRecordId": "scope", "languageCode": "en", "collectorNumber": "7",
        "productForm": "pokemon-card", "variantKey": "holofoil",
    });
    let id = facts::id_for(&facts::fingerprint(&identity, None));
    format!("catalog.merge-candidate-{id}")
}

#[test]
fn an_item_gets_the_finish_its_card_was_printed_in_once() {
    let (mut world, stream) = promoted();
    let before = world.streams[&stream].len();
    says(&mut world, &foil());
    says(&mut world, &{
        let mut rarer = foil();
        rarer["rarity"] = "Ultra Rare".into();
        rarer
    });
    let told = run(&mut world, "job_2");
    assert_eq!(told.status, "promoted", "{}", told.value);
    let written = &world.streams[&stream][before..];
    let payloads: Vec<_> = written.iter().map(|entry| &entry.payload).collect();
    let [rarity, finish, unlinked] = payloads[..] else {
        panic!("{written:?}");
    };
    assert_eq!(rarity["value"], "Ultra Rare");
    assert_eq!(finish, &json!({ "fieldId": FIELD, "value": FOIL }));
    // The one that is sold in either finish stays, and the next import links the other.
    assert_eq!(unlinked["externalKey"], "product:1");
    assert!({ written.iter() }.all(|entry| entry.corrects() == Some(&Correction::of("c1"))));
    assert_eq!(products(&world), ["product:9"]);
    let before = world.streams.clone();
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);
    assert_eq!(world.streams, before);
}

#[test]
fn a_card_gets_its_missing_rarity_in_another_finish_too() {
    let unrated = || {
        let (world, _) = promoted_with(|record, snapshot| {
            record["languageCode"] = "ja".into();
            record["normalized"]["languageCode"] = "ja".into();
            record["normalized"]["rarity"] = Value::Null;
            snapshot["identity"]["languageCode"] = "ja".into();
            snapshot["proposedCatalogItemFacts"]["rarity"] = Value::Null;
        });
        assert_eq!(has(&world, "id-rarity"), Value::Null);
        world
    };
    let mut rated = foil();
    rated["rarity"] = "ACE SPEC Rare".into();
    // Both at once, and the rarity after the finish.
    for before in [None, Some(foil())] {
        let mut world = unrated();
        if let Some(finish) = before {
            says(&mut world, &finish);
            assert_eq!(run(&mut world, "job_2").status, "promoted");
            assert_eq!(has(&world, FIELD), FOIL);
            assert_eq!(has(&world, "id-rarity"), Value::Null);
        }
        says(&mut world, &rated);
        assert_eq!(run(&mut world, "job_3").status, "promoted");
        assert_eq!(has(&world, FIELD), FOIL);
        assert_eq!(has(&world, "id-rarity"), "ACE SPEC Rare");
        assert_eq!(run(&mut world, "job_4").status, SKIPPED);
    }
}

#[test]
fn a_corrected_finish_can_go_back_and_an_operators_stays() {
    let (mut world, stream) = promoted();
    for (job, change, label) in [
        ("job_2", foil(), FOIL),
        ("job_3", standard(), STANDARD),
        ("job_4", foil(), FOIL),
    ] {
        says(&mut world, &change);
        assert_eq!(run(&mut world, job).status, "promoted", "{job}");
        assert_eq!(has(&world, FIELD), label, "{job}");
        assert_eq!(products(&world), ["product:9"], "{job}");
        assert_eq!(run(&mut world, &format!("{job}_again")).status, SKIPPED);
    }
    let own = json!({ "fieldId": FIELD, "value": "Cosmos Foil" });
    world.add(&stream, FIELD_SET, own);
    says(&mut world, &standard());
    assert_eq!(run(&mut world, "job_5").status, SKIPPED);
    assert_eq!(has(&world, FIELD), "Cosmos Foil");
}

#[test]
fn a_corrected_name_comes_with_the_finish() {
    let (mut world, _) = promoted();
    let mut change = foil();
    change["name"] = "Card LV.X".into();
    says(&mut world, &change);
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    assert_eq!(has(&world, FIELD), FOIL);
    let title = made(&world).1.told["title"].clone();
    assert_eq!(title["values"]["en"], "Card LV.X");
    assert_eq!(has(&world, "id-name"), title);
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);
}

#[test]
fn an_item_gets_a_better_name_for_the_finish_it_has() {
    let (mut world, stream) = promoted();
    let mut named = finish(STANDARD, &["normal"], &["product:1"]);
    named["cardVariantLabel"] = "Special Print - Cosmos Foil".into();
    // Another finish in between that nobody promoted does not take its products away.
    says(&mut world, &foil());
    let by_hand = json!({ "providerKey": "tcgplayer", "externalKey": "product:2" });
    world.add(&stream, LINKED, by_hand);
    says(&mut world, &named);
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    assert_eq!(has(&world, FIELD), "Special Print - Cosmos Foil");
    // Nor the one that someone linked by hand, nor the one its record no longer names.
    assert_eq!(products(&world), ["product:1", "product:2", "product:9"]);
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);

    let own = json!({ "fieldId": FIELD, "value": "My Own Foil" });
    world.add(&stream, FIELD_SET, own);
    says(&mut world, &standard());
    assert_eq!(run(&mut world, "job_4").status, SKIPPED);
    assert_eq!(has(&world, FIELD), "My Own Foil");
}

#[test]
fn a_finish_that_says_nothing_of_the_item_changes_none() {
    let mut other = foil();
    other["cardNumber"] = "8".into();
    for (what, change) in [
        // TCGdex knows both prints, so the approved one is right.
        ("both", finish(FOIL, &["normal", "holo"], &[])),
        ("unknown", finish(UNKNOWN, &["unknownFinish"], &[])),
        ("another card", other),
        ("the same", standard()),
    ] {
        let (mut world, stream) = promoted();
        says(&mut world, &change);
        let before = world.streams[&stream].clone();
        assert_eq!(run(&mut world, "job_2").status, SKIPPED, "{what}");
        assert_eq!(world.streams[&stream], before, "{what}");
    }
    // The other facts of a card count while nobody knows its finish.
    let (mut world, _) = promoted();
    let mut unknown = finish(UNKNOWN, &["unknownFinish"], &[]);
    unknown["rarity"] = "Ultra Rare".into();
    says(&mut world, &unknown);
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    assert_eq!(has(&world, "id-rarity"), "Ultra Rare");
    assert_eq!(has(&world, FIELD), STANDARD);
    assert_eq!(products(&world), ["product:1", "product:9"]);
}

#[test]
fn a_finish_that_another_candidate_holds_is_not_given_twice() {
    let (mut world, _) = promoted();
    world.add(&holder(), "catalog.merge-candidate.created", json!({}));
    says(&mut world, &foil());
    assert_eq!(run(&mut world, "job_2").status, SKIPPED);
    assert_eq!(has(&world, FIELD), STANDARD);
    let gone = "catalog.merge-candidate.superseded";
    world.add(&holder(), gone, json!({}));
    assert_eq!(run(&mut world, "job_3").status, "promoted");
    assert_eq!(has(&world, FIELD), FOIL);
}

#[test]
fn a_finish_that_a_reviewer_chose_stays() {
    let (mut world, _) = promoted();
    let snapshot = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"];
    snapshot["fieldProvenance"] = json!([{ "fieldPath": PATH, "confidence": "manual" }]);
    says(&mut world, &foil());
    assert_eq!(run(&mut world, "job_2").status, SKIPPED);
    assert_eq!(has(&world, FIELD), STANDARD);
}
