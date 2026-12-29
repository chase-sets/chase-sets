use super::*;
use crate::promotion::{
    Entry,
    profile::tests::version,
    rollout::Work,
    tests::{MOVED, World, done},
};
use std::sync::Arc;

const CANDIDATE: &str = "catalog.merge-candidate-c1";
const RECORD: &str = "catalog.source-observation-o1";
const ACTOR: Actor<'_> = Actor {
    user: "usr_1",
    account: "acc_1",
};

fn unit<'a>(rollout: &'a Rollout, job: &'a str) -> Unit<'a> {
    Unit {
        candidate: "c1",
        job,
        unit: "c1",
        reason: "why (bulk job job_1)",
        actor: ACTOR,
        rollout,
    }
}

/// Another that carries on where the store is, as whoever claims the unit does.
fn run_with(world: &mut World, job: &str, made: &Made, steps: usize) -> Result<Step, Refusal> {
    let rollout = Rollout::read(Work::Promotion, |_| None).unwrap();
    let unit = unit(&rollout, job);
    done(async {
        let mut step = begin(world, unit).await?;
        for _ in 1..steps {
            step = match step {
                Step::Again => begin(world, unit).await?,
                Step::Next(rest) => go_on(world, unit, *rest, None).await?,
                Step::Picture(_, rest) => go_on(world, unit, *rest, Some(made.clone())).await?,
                Step::Busy | Step::End(_) => break,
            };
        }
        Ok(step)
    })
}

fn run_as(world: &mut World, job: &str, made: &Made) -> Told {
    match run_with(world, job, made, 9).unwrap() {
        Step::End(told) => told,
        step => panic!("{step:?}"),
    }
}

fn run(world: &mut World) -> Told {
    run_as(world, "job_1", &Err("none".into()))
}

pub(super) fn facts(kind: &str) -> Value {
    json!({
        "kind": kind, "languageCode": "en", "name": "Card", "cardNumber": "7", "rarity": "Rare",
        "setId": "base", "setName": "Base", "releaseYear": 1999,
        "imageUrls": ["https://images.scrydex.com/1.png"],
        "externalCatalogItemReferences": [{ "providerKey": "scrydex", "externalKey": "card-1" }],
    })
}

/// What a provider says of the card.
fn record(world: &mut World, kind: &str, hash: &str, facts: Value) {
    let payload = json!({
        "observationId": "o1", "providerKey": "scrydex", "externalKey": "card-1",
        "languageCode": "en", "sourceRecordHash": hash, "observedAt": "2026-01-01T00:00:00.000Z",
        "sourceProfileKey": "cards", "sourceProfileVersion": "1",
        "sourceMappingFingerprint": "m", "sourcePayload": {}, "normalized": facts,
    });
    world.add(
        RECORD,
        &format!("catalog.source-observation.{kind}"),
        payload,
    );
}

fn snapshot() -> Value {
    json!({
        "identityFingerprint": "f",
        "syncRunIds": ["r"],
        "promotionIntent": "create-catalog-item",
        "identity": { "scopeRecordId": "scope", "languageCode": "en", "collectorNumber": "7" },
        "membership": [{
            "observationId": "o1", "providerKey": "scrydex", "externalKey": "card-1",
            "sourceRecordHash": "h1", "sourceProfileKey": "cards", "sourceProfileVersion": "1",
            "sourceMappingFingerprint": "m",
        }],
        "matches": { "catalogItemId": null, "productIds": [] },
        "conflicts": [],
        "warnings": [],
        "proposedCatalogItemFacts": {
            "name": "Card", "collectorNumber": "7", "rarity": "Rare", "releaseYear": 1999,
        },
        "fieldProvenance": [],
        "proposedExternalCatalogItemReferences": [
            { "providerKey": "scrydex", "externalKey": "card-1" },
        ],
        "proposedExternalProductReferences": [],
    })
}

/// A card one provider told about, and the candidate that waits for its promotion.
pub(super) fn world_of(kind: &str) -> World {
    let mut world = World::default();
    let mut own = version("cards", "1");
    let mut profile = (*own.profile).clone();
    profile["normalizedObservationMapping"]["kind"] = kind.into();
    profile["catalogFieldMapping"] = json!({
        "blueprintKey": "one-piece-card-single", "categoryKey": "cards",
        "fieldKeys": {
            "cardNumber": "number", "cardName": "name", "expansion": "set", "rarity": "rarity",
            "cardVariant": "type", "cardIllustrator": "artist", "releaseYear": "year",
            "set": "set",
        },
    });
    profile["duplicatePreventionMapping"] = json!({ "rules": [{
        "ruleKey": "id", "matchKind": "exact-external-catalog-item-reference",
    }] });
    let path = |path: &str| json!({ "kind": "path", "path": path });
    profile["referenceHierarchyMapping"] = json!({
        "providerReferenceIdPrefix": "ref",
        "targetRecordRuleKey": "set",
        "referenceTypes": [{
            "referenceTypeId": "rft_set", "typeKey": "set", "name": "Set",
            "descriptionText": "A set.", "attributeKeys": [],
        }],
        "referenceRecords": [{
            "ruleKey": "set", "typeKey": "set",
            "recordId": { "kind": "static", "referenceRecordId": "ref_set" },
            "key": path("setId"), "name": path("setName"), "description": path("setName"),
        }],
    });
    own.profile = Arc::new(profile);
    world.versions = vec![own];
    record(&mut world, "recorded", "h1", facts(kind));
    let payload = json!({ "candidateId": "c1", "status": "ready", "snapshot": snapshot() });
    world.add(CANDIDATE, "catalog.merge-candidate.created", payload);
    world
}

fn sealed() -> World {
    world_of("pokemon-sealed-product")
}

pub(super) fn item(world: &World) -> (String, Item) {
    let mut streams = world.streams.iter();
    let found = streams.find(|(stream, _)| stream.starts_with(item::STREAM));
    let (stream, history) = found.unwrap();
    (stream.clone(), Item::read(history).unwrap())
}

#[test]
fn a_candidate_becomes_an_item_and_says_so_once() {
    let mut world = sealed();
    let told = run(&mut world);
    let (stream, made) = item(&world);
    let value = &told.value;
    assert_eq!((told.status, &told.reason), ("promoted", &None), "{value}");
    assert_eq!(value["appliedCatalogItemId"], stream[item::STREAM.len()..]);
    assert_eq!(value["catalogItemId"], Value::Null);
    assert_eq!(
        (&value["appliedMode"], &value["approvalVersion"]),
        (&json!("create"), &json!(2))
    );
    let kinds = [
        "created",
        "promoted",
        "promotion-planned",
        "promotion-applied",
    ];
    assert_eq!(world.kinds(CANDIDATE), kinds);
    assert_eq!(made.field("id-rarity"), Some(&json!("Rare")));
    assert_eq!(
        world.kinds("catalog.reference-record-ref_set"),
        ["created", "published"]
    );
    let keys = |stream: &&String| stream.starts_with(crate::promotion::keys::STREAM);
    let bound: Vec<_> = world.streams.keys().filter(keys).cloned().collect();
    assert_eq!(bound.len(), 3);
    for stream in &bound {
        assert_eq!(world.kinds(stream), ["bound", "bound"]);
    }
    // The same unit again, as after a lost answer, and a unit of another job.
    let (before, writes) = (world.streams.clone(), world.writes);
    assert_eq!(run(&mut world), told);
    let again = run_as(&mut world, "job_2", &Err("none".into()));
    let words = "Catalog Merge Candidate application is already complete.";
    assert_eq!(
        (again.status, again.reason.as_deref()),
        ("skipped-not-eligible", Some(words))
    );
    assert_eq!((world.streams, world.writes), (before, writes));
}

#[test]
fn whoever_waits_for_other_appends_has_written_nothing() {
    let mut world = sealed();
    // The set is in use under another id, and not projected yet.
    let set = "catalog.reference-record-ref_theirs";
    let created = json!({ "referenceRecordId": "ref_theirs", "typeKey": "set", "key": "base" });
    world.add(set, "catalog.reference-record.created", created);
    world.add(set, "catalog.reference-record.published", json!({}));
    let told = run(&mut world);
    assert_eq!(told.status, "promoted", "{}", told.value);
    assert_eq!(world.waits, [0, 0]);
    assert!(world.kinds("catalog.reference-record-ref_set").is_empty());
    assert_eq!(world.kinds(set), ["created", "published"]);
}

#[test]
fn whoever_comes_next_finishes_what_was_begun() {
    let whole = {
        let mut world = sealed();
        run(&mut world);
        world
    };
    let (stream, _) = item(&whole);
    for steps in 1..=2 {
        let mut world = sealed();
        run_with(&mut world, "job_1", &Err("none".into()), steps).unwrap();
        assert_eq!(run(&mut world).status, "promoted");
        assert_eq!(world.streams[&stream], whole.streams[&stream]);
    }
    // The plan is kept, and the Item has a part of it.
    for kept in 0..whole.streams[&stream].len() {
        let mut world = whole.clone();
        world.streams.get_mut(CANDIDATE).unwrap().truncate(3);
        world.streams.get_mut(&stream).unwrap().truncate(kept);
        let told = run_as(&mut world, "job_2", &Err("none".into()));
        assert_eq!(told.status, "promoted", "{kept}: {}", told.value);
        assert_eq!(world.streams[&stream], whole.streams[&stream]);
        assert_eq!(world.streams[CANDIDATE].len(), 4);
    }
    let mut world = whole.clone();
    world.streams.get_mut(CANDIDATE).unwrap().truncate(3);
    let other = json!({ "fieldId": "x", "value": 1 });
    world.add(&stream, item::FIELD_SET, other);
    let told = run(&mut world);
    let words =
        "promotion-application-target-history-conflict: unrelated events follow the bound baseline";
    assert_eq!(
        (told.status, told.reason.as_deref()),
        ("failed", Some(words))
    );
    let code = "promotion-application-target-history-conflict";
    assert_eq!(told.value["failureDiagnosticCode"], code);
}

#[test]
fn what_cannot_be_promoted_says_why() {
    let told = run(&mut World::default());
    let words = "Catalog Merge Candidate was not found.";
    assert_eq!(
        (told.status, told.reason.as_deref()),
        ("skipped-not-eligible", Some(words))
    );

    let mut world = sealed();
    world.streams.get_mut(CANDIDATE).unwrap()[0].payload["status"] = "has-conflicts".into();
    let told = run(&mut world);
    let words = "Catalog Merge Candidate is has-conflicts.";
    assert_eq!(told.reason.as_deref(), Some(words));

    let mut world = sealed();
    let mut profile = (*world.versions[0].profile).clone();
    profile["capabilities"] = json!([]);
    world.versions[0].profile = Arc::new(profile);
    let told = run(&mut world);
    assert_eq!(told.value["disposition"], "reference-only");

    let mut world = sealed();
    world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"]["membership"][0]["sourceRecordHash"] =
        "x".into();
    let told = run(&mut world);
    let words = "promotion-plan-blocked:member-revision-missing: o1";
    assert_eq!(told.reason.as_deref(), Some(words));

    let mut world = sealed();
    world.held = vec!["cat_a".into(), "cat_b".into()];
    let told = run(&mut world);
    let code = "promotion-plan-blocked:ambiguous-duplicate-candidates";
    assert_eq!(told.value["failureDiagnosticCode"], code);
    assert_eq!(world.kinds(CANDIDATE), ["created"]);

    let mut world = sealed();
    world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"]["promotionIntent"] =
        "update-catalog-item".into();
    let told = run(&mut world);
    let code = "promotion-plan-blocked:missing-catalog-item-target";
    assert_eq!(told.value["failureDiagnosticCode"], code);
}

#[test]
fn a_stream_that_moves_is_looked_at_again_or_ends_the_try() {
    let note = |stream: &str| {
        let payload = json!({ "observationId": "o1" });
        let entry = Entry {
            kind: "catalog.source-observation.deferred".into(),
            payload,
            corrects: None,
        };
        Some((stream.to_owned(), entry))
    };
    // While its target is looked for.
    let mut world = sealed();
    world.others = vec![note(RECORD), note(RECORD)];
    assert_eq!(run(&mut world).status, "promoted");
    let mut world = sealed();
    world.others = vec![note(RECORD); 3];
    let words = "promotion-target-rediscovery-exhausted";
    assert_eq!(run(&mut world).reason.as_deref(), Some(words));
    // After that: this try ends, and the next one does all of it.
    let mut world = sealed();
    world.others = vec![note(RECORD), None, None];
    let told = run_with(&mut world, "job_1", &Err("none".into()), 9).unwrap_err();
    assert_eq!(told.words, MOVED);
}

#[test]
fn a_store_that_fails_ends_the_try_whatever_was_written() {
    for appends in 0..=1 {
        let mut world = sealed();
        world.appends = Some(appends);
        let told = run_with(&mut world, "job_1", &Err("none".into()), 9).unwrap_err();
        assert_eq!(told.words, MOVED, "{appends}");
    }
}

#[test]
fn a_category_is_waited_for_before_anything_is_written() {
    let mut world = sealed();
    run(&mut world);
    let (stream, _) = item(&world);
    let of = &stream[item::STREAM.len()..];
    let is_own = |asked: &&String| asked.ends_with(&format!(" {of} id-cards"));
    // The hold on its target is the one write before that.
    let asked: Vec<_> = world.asked.iter().filter(is_own).cloned().collect();
    assert_eq!(asked, [format!("1 {of} id-cards")]);
    world.streams.get_mut(CANDIDATE).unwrap().truncate(3);
    (world.writes, world.asked) = (0, Vec::new());
    run(&mut world);
    let asked: Vec<_> = world.asked.iter().filter(is_own).cloned().collect();
    assert_eq!(asked, [format!("1 {of} id-cards")]);
}

pub(super) fn picture(source: &str) -> Value {
    let detail = json!({ "role": "catalog-detail", "density": 1, "publicUrl": "https://a.test/1" });
    json!({ "sourceHash": source, "variants": [detail] })
}

#[test]
fn a_card_has_its_picture_or_a_word_that_it_has_none() {
    let mut world = world_of("one-piece-card-print");
    let told = run_as(&mut world, "job_1", &Ok(Some(picture("a"))));
    assert_eq!(told.status, "promoted", "{}", told.value);
    assert_eq!(told.value.get("diagnosticCode"), None);
    let (_, made) = item(&world);
    assert_eq!(made.told["productAssetSets"], json!([picture("a")]));
    assert_eq!(made.told["imageUrls"], json!(["https://a.test/1"]));

    let mut world = world_of("one-piece-card-print");
    let told = run(&mut world);
    assert_eq!(told.value["diagnosticCode"], "asset-processing-failed");
    assert_eq!(item(&world).1.told["productAssetSets"], json!([]));
    assert_eq!(run(&mut world), told);
}

#[test]
fn a_later_job_corrects_what_the_plan_wrote_and_the_source_changed() {
    let mut world = sealed();
    assert_eq!(run(&mut world).status, "promoted");
    let (stream, _) = item(&world);
    let mut changed = world.streams[RECORD][0].payload.clone();
    changed["normalized"]["rarity"] = "Secret".into();
    changed["sourceRecordHash"] = "h2".into();
    world.add(
        RECORD,
        "catalog.source-observation.changed",
        changed.clone(),
    );

    let told = run_as(&mut world, "job_2", &Err("none".into()));
    assert_eq!(told.status, "promoted", "{}", told.value);
    let last = world.streams[&stream].last().unwrap();
    assert_eq!(
        last.payload,
        json!({ "fieldId": "id-rarity", "value": "Secret" })
    );
    assert_eq!(last.corrects.as_deref(), Some("c1"));
    // Its own correction gives way to a later one, and an operator's value to none.
    changed["normalized"]["rarity"] = "Common".into();
    changed["sourceRecordHash"] = "h3".into();
    world.add(
        RECORD,
        "catalog.source-observation.changed",
        changed.clone(),
    );
    assert_eq!(
        run_as(&mut world, "job_3", &Err("none".into())).status,
        "promoted"
    );
    let by_hand = json!({ "fieldId": "id-rarity", "value": "Mine" });
    world.add(&stream, item::FIELD_SET, by_hand);
    let before = world.streams.clone();
    let told = run_as(&mut world, "job_4", &Err("none".into()));
    assert_eq!(told.status, "skipped-not-eligible");
    assert_eq!(world.streams, before);
}

#[test]
fn a_profile_that_is_withdrawn_meanwhile_adds_nothing_more() {
    let mut world = sealed();
    run(&mut world);
    let mut changed = world.streams[RECORD][0].payload.clone();
    changed["normalized"]["rarity"] = "Secret".into();
    changed["sourceRecordHash"] = "h2".into();
    world.add(RECORD, "catalog.source-observation.changed", changed);
    let rollout = Rollout::read(Work::Promotion, |_| None).unwrap();
    let unit = unit(&rollout, "job_2");
    let Step::Next(rest) = done(begin(&mut world, unit)).unwrap() else {
        panic!("it has a correction");
    };
    let (before, open) = (world.streams.clone(), world.versions.clone());
    world.versions[0].is_active = false;
    world.versions[0].lifecycle = "deprecated".into();
    let finish =
        |world: &mut World| match done(go_on(world, unit, Rest::clone(&rest), None)).unwrap() {
            Step::End(told) => (told.status, told.reason),
            step => panic!("{step:?}"),
        };
    let words = "Catalog Merge Candidate application is already complete.";
    assert_eq!(
        finish(&mut world),
        ("skipped-not-eligible", Some(words.into()))
    );
    assert_eq!(world.streams, before);
    world.versions = open;
    assert_eq!(finish(&mut world), ("promoted", None));
}

#[test]
fn an_event_that_is_too_large_fails_its_unit() {
    let write = Write {
        stream: "s".into(),
        expected: 0,
        events: vec![Written {
            kind: "k".into(),
            payload: json!({ "a": "x".repeat(LARGEST) }),
        }],
    };
    let words = "Event payload is 65544 bytes, which exceeds the 65536 byte limit.";
    assert_eq!(sized(&write).unwrap_err().words, words);
}
