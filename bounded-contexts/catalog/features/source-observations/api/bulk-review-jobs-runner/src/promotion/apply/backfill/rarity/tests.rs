use super::super::super::tests::{CANDIDATE, RECORD, item as made, pokemon, run_as, run_with};
use super::*;
use crate::promotion::{
    artwork::{
        self,
        tests::{RARITY as SETTLED, english, japanese},
    },
    pictures::Made,
    tests::{MOVED, World},
};

const FIELD: &str = "id-rarity";
const SKIPPED: &str = "skipped-not-eligible";

fn unmade() -> Made {
    Err("none".into())
}

fn run(world: &mut World, job: &str) -> Told {
    run_as(world, job, &unmade())
}

/// What is stored of the card while its record has this hash.
fn stored_as(world: &mut World, hash: &str) {
    world.tcgdex.retain(|card| card.observation != "o1");
    world.tcgdex.push(artwork::Card {
        observation: "o1".into(),
        hash: hash.into(),
        ..japanese()
    });
}

/// A Japanese card without a rarity, and its English set.
fn world() -> World {
    world_of("SV1a-078")
}

fn world_of(card: &str) -> World {
    let mut world = pokemon(Value::Null);
    for history in world.streams.values_mut() {
        let written = history[0].payload.to_string();
        let written = written.replace("card-1", card);
        history[0].payload = serde_json::from_str(&written).unwrap();
    }
    let own = &mut world.streams.get_mut(RECORD).unwrap()[0].payload;
    own["languageCode"] = "ja".into();
    own["normalized"]["languageCode"] = "ja".into();
    own["normalized"]["rarity"] = Value::Null;
    let snapshot = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"];
    snapshot["identity"]["languageCode"] = "ja".into();
    snapshot["proposedCatalogItemFacts"]["rarity"] = Value::Null;
    world.tcgdex = english(SETTLED);
    stored_as(&mut world, "h1");
    world
}

/// The same promoted while nothing was known of its English set.
fn promoted_without() -> (World, String) {
    let mut world = world();
    let prints = std::mem::take(&mut world.tcgdex);
    assert_eq!(run(&mut world, "job_1").status, "promoted");
    let (stream, item) = made(&world);
    assert_eq!(item.field(FIELD), None);
    world.tcgdex = prints;
    (world, stream)
}

fn says(world: &mut World, hash: &str, rarity: Value) {
    let mut own = world.streams[RECORD][0].payload.clone();
    own["normalized"]["rarity"] = rarity;
    own["sourceRecordHash"] = hash.into();
    world.add(RECORD, "catalog.source-observation.changed", own);
    stored_as(world, hash);
}

fn rarity(world: &World) -> Option<Value> {
    made(world).1.field(FIELD).cloned()
}

#[test]
fn a_promoted_card_gets_the_rarity_of_its_english_print() {
    let mut world = world();
    let told = run(&mut world, "job_1");
    assert_eq!(told.status, "promoted", "{}", told.value);
    let (stream, _) = made(&world);
    let last = world.streams[&stream].last().unwrap();
    assert_eq!(last.payload, json!({ "fieldId": FIELD, "value": SETTLED }));
    let why = last.corrects().unwrap();
    assert_eq!(
        why.metadata(),
        json!({
            "correctedByCandidateId": "c1",
            "rarityFromEnglishObservationId": "obs_4",
            "rarityFromEnglishExternalKey": "sv02-4",
            "rarityFromEnglishRecordHash": "hash_4",
        })
    );
    // The same unit again, and one of another job.
    let before = world.streams.clone();
    assert_eq!(run(&mut world, "job_1"), told);
    assert_eq!(run(&mut world, "job_2").status, SKIPPED);
    assert_eq!(world.streams, before);
}

#[test]
fn a_rarity_backfill_follows_only_a_move_in_the_same_product_line() {
    for compatible in [false, true] {
        let (mut world, _) = promoted_without();
        super::super::super::tests::move_card(&mut world, compatible);
        let _ = run_with(&mut world, "job_2", &unmade(), 9);
        assert_eq!(rarity(&world), compatible.then(|| SETTLED.into()));
    }
}

#[test]
fn whoever_comes_next_adds_a_rarity_that_is_still_missing() {
    let (mut world, _) = promoted_without();
    let mut same = world.clone();
    let named = run(&mut world, "job_2");
    assert_eq!((named.status, &named.reason), ("promoted", &None));
    assert_eq!(rarity(&world), Some(SETTLED.into()));
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);
    // Its own unit, claimed again after it stopped.
    assert_eq!(run(&mut same, "job_1").status, "promoted");
    assert_eq!(rarity(&same), Some(SETTLED.into()));
}

#[test]
fn its_own_rarity_counts_for_more() {
    let mut world = world();
    run(&mut world, "job_1");
    for (job, hash, own, kept) in [
        ("job_2", "h2", json!("Secret"), "Secret"),
        // Withdrawn: what the card said itself is not replaced by what another one says.
        ("job_3", "h3", Value::Null, "Secret"),
        ("job_4", "h4", json!("Common"), "Common"),
    ] {
        says(&mut world, hash, own.clone());
        let told = run(&mut world, job);
        let status = if own.is_null() { SKIPPED } else { "promoted" };
        assert_eq!(told.status, status, "{job}: {}", told.value);
        assert_eq!(rarity(&world), Some(kept.into()));
    }
    let (stream, _) = made(&world);
    let last = world.streams[&stream].last().unwrap();
    assert_eq!(last.corrects(), Some(&Correction::of("c1")));
}

#[test]
fn a_rarity_that_its_record_states_since_needs_no_english_print() {
    let mut world = world_of("S9a-071");
    assert_eq!(run(&mut world, "job_1").status, "promoted");
    assert_eq!(rarity(&world), None);
    assert_eq!(run(&mut world, "job_2").status, SKIPPED);
    says(&mut world, "h2", "Character Rare".into());
    assert_eq!(run(&mut world, "job_3").status, "promoted");
    assert_eq!(rarity(&world), Some("Character Rare".into()));
    let (stream, _) = made(&world);
    let last = world.streams[&stream].last().unwrap();
    assert_eq!(last.corrects(), Some(&Correction::of("c1")));
    assert_eq!(run(&mut world, "job_4").status, SKIPPED);
}

#[test]
fn some_items_keep_the_rarity_they_have_or_lack() {
    let is_left = |change: &dyn Fn(&mut World, &str)| {
        let (mut world, stream) = promoted_without();
        change(&mut world, &stream);
        let before = world.streams.clone();
        assert_eq!(run(&mut world, "job_2").status, SKIPPED);
        assert_eq!(world.streams, before);
    };
    // Somebody set it, or set and cleared it.
    let by_hand = json!({ "fieldId": FIELD, "value": "Mine" });
    is_left(&|world, stream| world.add(stream, FIELD_SET, by_hand.clone()));
    is_left(&|world, stream| {
        world.add(stream, FIELD_SET, by_hand.clone());
        let cleared = json!({ "fieldId": FIELD });
        world.add(stream, "catalog.catalog-item.field-value-cleared", cleared);
    });
    is_left(&|world, stream| {
        world.add(stream, "catalog.catalog-item.draft-removed", json!({}));
    });
    // Another record of the card is stored, or none, or no record may speak for it.
    is_left(&|world, _| stored_as(world, "h0"));
    is_left(&|world, _| world.tcgdex.clear());
    is_left(&|world, _| {
        world.add(RECORD, "catalog.source-observation.rejected", json!({}));
    });
}

#[test]
fn only_a_rarity_nobody_settled_may_be_missing() {
    let (mut world, _) = promoted_without();
    let load = super::super::super::loaded(&mut world, "c1");
    let candidate = crate::promotion::tests::done(load).unwrap();
    let rollout = crate::promotion::rollout::Rollout::read(
        crate::promotion::rollout::Work::Promotion,
        |_| None,
    );
    let rollout = rollout.unwrap();
    let unit = super::super::super::tests::unit(&rollout, "job_2");
    assert!(may_lack(unit, &candidate));
    let snapshot = |of: &mut Candidate, change: fn(&mut Value)| {
        change(of.snapshot.as_mut().unwrap());
    };
    let mut of_any_set = candidate.clone();
    snapshot(&mut of_any_set, |of| {
        of["membership"][0]["externalKey"] = "SV5K-078".into();
    });
    assert!(may_lack(unit, &of_any_set));
    let changes: [&dyn Fn(&mut Candidate); 6] = [
        &|of| of.plan.as_mut().unwrap()["mode"] = Mode::Link.name().into(),
        &|of| of.plan.as_mut().unwrap()["catalogMapping"]["fields"] = json!([]),
        &|of| snapshot(of, |of| of["identity"]["languageCode"] = "en".into()),
        &|of| {
            snapshot(of, |of| {
                of["membership"][0]["providerKey"] = "scrydex".into()
            })
        },
        &|of| {
            snapshot(of, |of| {
                of["proposedCatalogItemFacts"]["rarity"] = "Rare".into()
            })
        },
        &|of| {
            let path = snapshot::path_of(RARITY);
            of.resolved = vec![json!({ "fieldPath": path, "value": null })];
        },
    ];
    for (at, change) in changes.iter().enumerate() {
        let mut other = candidate.clone();
        change(&mut other);
        assert!(!may_lack(unit, &other), "{at}");
    }
}

#[test]
fn an_item_that_moves_meanwhile_ends_the_try() {
    let (mut world, stream) = promoted_without();
    let note = Entry {
        kind: FIELD_SET.into(),
        payload: json!({ "fieldId": "note", "value": "x" }),
        by: None,
        at: None,
    };
    world.others = vec![Some((stream.clone(), note))];
    let told = run_with(&mut world, "job_2", &unmade(), 9).unwrap_err();
    assert_eq!(told.words, MOVED);
    assert_eq!(rarity(&world), None);
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    assert_eq!(rarity(&world), Some(SETTLED.into()));
}
