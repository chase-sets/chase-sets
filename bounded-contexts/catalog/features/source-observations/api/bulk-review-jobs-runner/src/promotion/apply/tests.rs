use super::*;
use crate::promotion::{
    Correction, Entry,
    pictures::{Unmade, Why},
    profile::{registry, tests::version},
    rollout::Work,
    tests::{MOVED, World, done},
};
use std::sync::Arc;

pub(super) const CANDIDATE: &str = "catalog.merge-candidate-c1";
pub(super) const RECORD: &str = "catalog.source-observation-o1";
const ACTOR: Actor<'_> = Actor {
    user: "usr_1",
    account: "acc_1",
};

pub(super) fn unit<'a>(rollout: &'a Rollout, job: &'a str) -> Unit<'a> {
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
pub(super) fn run_with(
    world: &mut World,
    job: &str,
    made: &Made,
    steps: usize,
) -> Result<Step, Refusal> {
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

pub(super) fn run_as(world: &mut World, job: &str, made: &Made) -> Told {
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
        assert_eq!(world.kinds(stream), ["bound"]);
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
fn a_stream_that_moves_ends_the_try() {
    let note = |stream: &str| {
        let payload = json!({ "observationId": "o1" });
        let entry = Entry {
            kind: "catalog.source-observation.deferred".into(),
            payload,
            by: None,
            at: None,
        };
        Some((stream.to_owned(), entry))
    };
    // This try ends with nothing of its plan, nor a key of its Item, and the next one does it all.
    let mut world = sealed();
    world.others = vec![note(RECORD)];
    let told = run_with(&mut world, "job_1", &Err("none".into()), 9).unwrap_err();
    assert_eq!(told.words, MOVED);
    assert_eq!(world.kinds(CANDIDATE), ["created"]);
    assert!(is_untouched(&world));
    assert_eq!(run(&mut world).status, "promoted");
    assert!(!is_untouched(&world));
}

fn is_untouched(world: &World) -> bool {
    let mut streams = world.streams.iter();
    let own = [item::STREAM, crate::promotion::keys::STREAM];
    let is_own = |stream: &str| own.iter().any(|of| stream.starts_with(of));
    streams.all(|(stream, history)| !is_own(stream) || history.is_empty())
}

/// The plan of a candidate, before any of it is stored.
fn plan_of(world: &mut World, unit: Unit<'_>) -> Rest {
    for _ in 0..9 {
        match done(begin(world, unit)).unwrap() {
            Step::Again => {}
            Step::Next(rest) => return *rest,
            step => panic!("{step:?}"),
        }
    }
    panic!("it is never planned");
}

#[test]
fn a_plan_is_stored_with_all_it_does() {
    let rollout = Rollout::read(Work::Promotion, |_| None).unwrap();
    let unit = unit(&rollout, "job_1");
    let mut world = sealed();
    let rest = plan_of(&mut world, unit);
    let writes = world.writes;
    let open = world.clone();

    let Step::End(told) = done(go_on(&mut world, unit, rest.clone(), None)).unwrap() else {
        panic!("one step is the whole plan");
    };
    assert_eq!(told.status, "promoted", "{}", told.value);
    assert_eq!(world.writes, writes + 1);
    let (stream, _) = item(&world);
    let at = |stream: &str, from: usize| {
        let history = &world.streams[stream][from..];
        let at: Vec<i64> = history.iter().filter_map(|entry| entry.at).collect();
        (at[0], at[at.len() - 1])
    };
    let (made, kept) = (at(&stream, 0), at(CANDIDATE, 1));
    assert!(made.1 < kept.0, "{made:?} {kept:?}");
    let keys = |stream: &&String| stream.starts_with(crate::promotion::keys::STREAM);
    for key in world.streams.keys().filter(keys) {
        assert!(kept.1 < at(key, 0).0, "{key}");
        assert_eq!(world.streams[key].len(), 1, "{key}");
    }

    // A profile that is withdrawn meanwhile ends the unit, which keeps nothing.
    let mut world = open;
    world.versions[0].is_active = false;
    world.versions[0].lifecycle = "deprecated".into();
    let before = world.streams.clone();
    let Step::End(told) = done(go_on(&mut world, unit, rest, None)).unwrap() else {
        panic!("it is refused");
    };
    let code = "promotion-application-profile-revoked";
    assert_eq!(told.status, "failed");
    assert_eq!(told.value["failureDiagnosticCode"], code);
    assert_eq!((world.streams, world.writes), (before, writes));
}

#[test]
fn another_set_at_the_second_look_ends_the_try() {
    let mut world = sealed();
    run(&mut world);
    let rollout = Rollout::read(Work::Promotion, |_| None).unwrap();
    let recorded = source::fold("o1", &world.streams[RECORD]).unwrap();
    let recorded = [recorded.latest()];
    let authors = authors_of(&mut world, unit(&rollout, "job_1"), &recorded);
    let authors = done(authors).unwrap();
    let mut look = |chosen| done(rests_on(&mut world, &authors[0], "", chosen)).unwrap();
    assert!(!look("ref_set").unwrap().is_empty());
    assert!(look("").is_some());
    assert_eq!(look("ref_other"), None);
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
    let asked: Vec<_> = world.asked.iter().filter(is_own).cloned().collect();
    assert_eq!(asked, [format!("0 {of} id-cards")]);
    world.streams.get_mut(CANDIDATE).unwrap().truncate(3);
    (world.writes, world.asked) = (0, Vec::new());
    run(&mut world);
    let asked: Vec<_> = world.asked.iter().filter(is_own).cloned().collect();
    assert_eq!(asked, [format!("0 {of} id-cards")]);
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

/// A card of TCGdex whose picture is here, if anywhere.
pub(super) fn pokemon(base: Value) -> World {
    let mut world = world_of("pokemon-card");
    told_by(&mut world, "tcgdex");
    let mut profile = (*world.versions[0].profile).clone();
    profile["connector"] = json!({ "kind": "tcgdex-json", "highQualityAssetVariant": "high.webp" });
    // What an applied card lacks is only looked for under a profile that Catalog knows.
    let mut known = registry().iter();
    let known =
        known.find(|of| of["providerKey"] == "tcgdex" && of["normalizedKind"] == "pokemon-card");
    let of = |member| text(known.unwrap(), member).unwrap().to_owned();
    let own = &mut world.versions[0];
    (own.key, own.version) = (of("profileKey"), of("profileVersion"));
    own.profile = Arc::new(profile);
    let pins = [
        (
            r#""sourceProfileKey":"cards""#,
            json!({ "sourceProfileKey": own.key }),
        ),
        (
            r#""sourceProfileVersion":"1""#,
            json!({ "sourceProfileVersion": own.version }),
        ),
    ];
    for history in world.streams.values_mut() {
        let mut written = history[0].payload.to_string();
        for (from, to) in &pins {
            written = written.replace(from, to.to_string().trim_matches(['{', '}']));
        }
        history[0].payload = serde_json::from_str(&written).unwrap();
    }
    let told = &mut world.streams.get_mut(RECORD).unwrap()[0].payload["normalized"];
    (told["imageUrls"], told["imageBaseUrl"]) = (json!([]), base);
    world
}

fn unmade(cause: Option<Cause>) -> Made {
    let words = "Words.".into();
    let why = Why::Answered(403);
    Err(Unmade { words, cause, why })
}

const BASE: &str = "https://assets.tcgdex.net/en/a/1";

#[test]
fn a_new_pokemon_card_waits_for_its_picture_or_goes_without() {
    let mut world = pokemon(BASE.into());
    let told = run_as(&mut world, "job_1", &unmade(Some(Cause::NotFound)));
    assert_eq!(told.status, "promoted", "{}", told.value);
    assert_eq!(told.value["diagnosticCode"], "asset-processing-failed");
    assert_eq!(item(&world).1.told["productAssetSets"], json!([]));

    for (cause, waits) in [(None, false), (Some(Cause::Passing), true)] {
        let (mut world, made) = (pokemon(BASE.into()), unmade(cause));
        let mut steps = 1..9;
        let rest = steps.find_map(|steps| match run_with(&mut world, "job_1", &made, steps) {
            Ok(Step::Picture(_, rest)) => Some(rest),
            _ => None,
        });
        assert_eq!(rest.unwrap().waits_for(&made), waits);
        let told = run_as(&mut world, "job_1", &made);
        let words = "asset-processing-failed: Words.";
        assert_eq!(
            (told.status, told.reason.as_deref()),
            ("failed", Some(words))
        );
    }
}

/// Where Catalog looks for the picture of a promo whose record names none.
pub(super) const WORKED_OUT: &str = "https://assets.tcgdex.net/en/me/mep/1";

/// A card of TCGdex whose record names no picture.
pub(super) fn unnamed() -> World {
    let mut world = pokemon(WORKED_OUT.into());
    let record = &mut world.streams.get_mut(RECORD).unwrap()[0].payload;
    record["sourcePayload"] = json!({ "localId": "1" });
    world
}

#[test]
fn a_card_goes_without_what_is_not_at_an_address_that_was_worked_out() {
    for cause in [Cause::NotFound, Cause::Invalid] {
        let mut world = unnamed();
        let told = run_as(&mut world, "job_1", &unmade(Some(cause)));
        assert_eq!(told.status, "promoted", "{}", told.value);
        assert_eq!(told.value["diagnosticCode"], "asset-processing-failed");
        assert_eq!(item(&world).1.told["productAssetSets"], json!([]));
    }
    // Nor does it matter that the address looks like one, if the record names it itself.
    let mut named = unnamed();
    let record = &mut named.streams.get_mut(RECORD).unwrap()[0].payload;
    record["sourcePayload"]["image"] = WORKED_OUT.into();
    for (mut world, cause) in [(named, Cause::Invalid), (unnamed(), Cause::Passing)] {
        let told = run_as(&mut world, "job_1", &unmade(Some(cause)));
        assert_eq!(told.status, "failed", "{cause:?}");
    }
}

#[test]
fn an_address_that_was_worked_out_gives_way_to_a_later_one() {
    const NAMED: &str = "https://assets.tcgdex.net/en/me/mep-named/1";
    let asked = |world: &World| {
        let mut world = world.clone();
        (1..9).find_map(
            |steps| match run_with(&mut world, "job_2", &Ok(None), steps) {
                Ok(Step::Picture(order, _)) => match *order {
                    Order::Fetch { address, .. } => Some(address),
                    Order::Recut { .. } => None,
                },
                _ => None,
            },
        )
    };
    let mut world = unnamed();
    let told = run_as(&mut world, "job_1", &unmade(Some(Cause::NotFound)));
    assert_eq!(told.status, "promoted", "{}", told.value);
    for (base, expected) in [(json!(NAMED), NAMED), (Value::Null, WORKED_OUT)] {
        let mut world = world.clone();
        let mut changed = world.streams[RECORD][0].payload.clone();
        changed["normalized"]["imageBaseUrl"] = base;
        changed["sourceRecordHash"] = "h2".into();
        world.add(RECORD, "catalog.source-observation.changed", changed);
        assert_eq!(asked(&world), Some(format!("{expected}/high.webp")));
        let told = run_as(&mut world, "job_2", &Ok(Some(picture("a"))));
        assert_eq!(told.status, "promoted", "{}", told.value);
        assert_eq!(
            item(&world).1.told["productAssetSets"],
            json!([picture("a")])
        );
    }
}

pub(super) fn move_card(world: &mut World, compatible: bool) {
    let (stream, current) = item(world);
    for id in [current.blueprint().unwrap(), "bp_moved"] {
        let bp = format!("catalog.blueprint-{id}");
        world.add(&bp, "catalog.blueprint.created", json!({"blueprintId":id}));
        world.add(
            &bp,
            "catalog.blueprint.dimensions-set",
            json!({"dimensionRules":[{"dimensionId":"form","allowedOptionIds":[id]}]}),
        );
    }
    if !compatible {
        world.add(
            "catalog.blueprint-bp_moved",
            "catalog.blueprint.fields-set",
            json!({"fieldRules":[{"fieldId":"other"}]}),
        );
    }
    world.add(
        &stream,
        "catalog.catalog-item.blueprint-assigned",
        json!({"blueprintId":"bp_moved"}),
    );
}

#[test]
fn a_picture_backfill_follows_only_a_move_in_the_same_product_line() {
    for compatible in [false, true] {
        let mut world = pokemon(Value::Null);
        assert_eq!(run(&mut world).status, "promoted");
        move_card(&mut world, compatible);
        let mut changed = world.streams[RECORD][0].payload.clone();
        changed["normalized"]["imageBaseUrl"] = BASE.into();
        changed["sourceRecordHash"] = "h2".into();
        world.add(RECORD, "catalog.source-observation.changed", changed);
        let result = run_with(&mut world, "job_2", &Ok(Some(picture("a"))), 9);
        assert_eq!(
            matches!(result, Ok(Step::End(ref told)) if told.status == "promoted"),
            compatible,
            "{result:?}"
        );
        assert_eq!(
            item(&world).1.told["productAssetSets"] == json!([picture("a")]),
            compatible
        );
    }
}

#[test]
fn an_applied_pokemon_card_gets_the_picture_its_record_names_later() {
    let mut world = pokemon(Value::Null);
    assert_eq!(run(&mut world).status, "promoted");
    let (stream, _) = item(&world);
    let before = world.streams[&stream].len();
    let mut changed = world.streams[RECORD][0].payload.clone();
    changed["normalized"]["imageBaseUrl"] = BASE.into();
    changed["sourceRecordHash"] = "h2".into();
    world.add(RECORD, "catalog.source-observation.changed", changed);

    // Whatever is wrong with it, nobody waits for it.
    for cause in [None, Some(Cause::NotFound), Some(Cause::Passing)] {
        let made = unmade(cause);
        let mut steps = 1..9;
        let rest = steps.find_map(|steps| match run_with(&mut world, "job_2", &made, steps) {
            Ok(Step::Picture(_, rest)) => Some(rest),
            _ => None,
        });
        assert!(!rest.unwrap().waits_for(&made));
        let told = run_as(&mut world, "job_2", &made);
        assert_eq!(told.status, "skipped-not-eligible");
        assert_eq!(told.value["diagnosticCode"], "asset-processing-failed");
        assert_eq!(world.streams[&stream].len(), before);
    }
    // Nor for one that its profile does not say how to ask for.
    let own = world.versions[0].profile.clone();
    let mut profile = (*own).clone();
    profile["connector"] = json!({ "kind": "other" });
    world.versions[0].profile = Arc::new(profile);
    let told = run_as(&mut world, "job_2", &Ok(Some(picture("a"))));
    assert_eq!(
        told.value["diagnosticCode"], "asset-processing-failed",
        "{}",
        told.value
    );
    world.versions[0].profile = own;
    // One that has a picture by its address keeps that.
    let given = json!({ "imageUrls": ["https://pictures.test/operator.webp"] });
    world.add(
        &stream,
        "catalog.catalog-item.image-urls-set",
        given.clone(),
    );
    let told = run_as(&mut world, "job_2", &Ok(Some(picture("a"))));
    assert_eq!(told.status, "skipped-not-eligible");
    assert_eq!(told.value.get("diagnosticCode"), None);
    assert_eq!(item(&world).1.told["imageUrls"], given["imageUrls"]);
    // So does one whose operator took it away.
    let none = json!({ "imageUrls": [] });
    world.add(&stream, item::IMAGES_SET, none.clone());
    let told = run_as(&mut world, "job_2", &Ok(Some(picture("a"))));
    assert_eq!(told.status, "skipped-not-eligible");
    assert_eq!(told.value.get("diagnosticCode"), None);
    assert_eq!(item(&world).1.told["imageUrls"], none["imageUrls"]);
    world.streams.get_mut(&stream).unwrap().truncate(before);

    let told = run_as(&mut world, "job_3", &Ok(Some(picture("a"))));
    assert_eq!(
        (told.status, told.value.get("diagnosticCode")),
        ("promoted", None)
    );
    let kinds: Vec<_> = world.streams[&stream][before..]
        .iter()
        .map(|entry| entry.kind.as_str())
        .collect();
    assert_eq!(kinds, [item::ASSETS_SET]);
    let (_, made) = item(&world);
    assert_eq!(made.told["productAssetSets"], json!([picture("a")]));
    assert_eq!(made.told["imageUrls"], json!([]));
}

#[test]
fn a_cards_one_picture_gives_way_to_the_prints_own() {
    let own = pictures::of_print("base1-4u");
    let shared = picture_at("a", &format!("{BASE}/high.webp"));
    let print = picture_at("b", &own);
    let mut world = pokemon(BASE.into());
    let told = run_as(&mut world, "job_1", &Ok(Some(shared.clone())));
    assert_eq!(told.status, "promoted", "{}", told.value);
    let (stream, _) = item(&world);
    let mut changed = world.streams[RECORD][0].payload.clone();
    changed["normalized"]["imageBaseUrl"] = own.into();
    changed["sourceRecordHash"] = "h2".into();
    world.add(RECORD, "catalog.source-observation.changed", changed);
    let before = world.streams[&stream].len();

    // One that cannot be had leaves the other.
    for cause in [Cause::NotFound, Cause::Passing] {
        let told = run_as(&mut world, "job_2", &unmade(Some(cause)));
        assert_eq!(told.status, "skipped-not-eligible");
        assert_eq!(told.value["diagnosticCode"], "asset-processing-failed");
        assert_eq!(world.streams[&stream].len(), before);
    }
    // And so does an operator who gave the Item another one, or took it away.
    for addresses in [json!(["https://pictures.test/operator.webp"]), json!([])] {
        let given = json!({ "imageUrls": addresses });
        world.add(&stream, item::IMAGES_SET, given);
        let told = run_as(&mut world, "job_2", &Ok(Some(print.clone())));
        assert_eq!(told.status, "skipped-not-eligible");
        assert_eq!(told.value.get("diagnosticCode"), None);
        let (_, kept) = item(&world);
        assert_eq!(kept.told["productAssetSets"], json!([shared]));
    }
    world.streams.get_mut(&stream).unwrap().truncate(before);

    let told = run_as(&mut world, "job_3", &Ok(Some(print.clone())));
    assert_eq!(told.status, "promoted", "{}", told.value);
    let added = world.streams[&stream][before..].iter();
    let kinds: Vec<_> = added.map(|entry| entry.kind.as_str()).collect();
    assert_eq!(kinds, [item::ASSETS_SET]);
    assert_eq!(item(&world).1.told["productAssetSets"], json!([print]));
    let told = run_as(&mut world, "job_4", &Ok(Some(print)));
    assert_eq!(told.status, "skipped-not-eligible");
    assert_eq!(world.streams[&stream].len(), before + 1);
}

/// A picture as it is once it is kept, of a file at that address.
fn picture_at(source: &str, address: &str) -> Value {
    let hash = crate::promotion::keys::sha256(address);
    let mut set = picture(source);
    set["sourcePolicy"] = json!({ "sourceProviderKey": "tcgdex", "sourceUrlHash": hash });
    set
}

#[test]
fn a_picture_is_cut_to_its_card_where_the_prints_own_cannot_be_had() {
    let mut uncut = picture_at("a", &format!("{BASE}/high.webp"));
    uncut["variants"][0]["storageKey"] = "item-a-trim-alpha-v1-detail.webp".into();
    let mut world = pokemon(BASE.into());
    run_as(&mut world, "job_1", &Ok(Some(uncut.clone())));
    let mut changed = world.streams[RECORD][0].payload.clone();
    changed["normalized"]["imageBaseUrl"] = pictures::of_print("base1-4u").into();
    changed["sourceRecordHash"] = "h2".into();
    world.add(RECORD, "catalog.source-observation.changed", changed);

    let lacking = unmade(Some(Cause::NotFound));
    let mut steps = 1..9;
    let asked = steps.find_map(
        |steps| match run_with(&mut world, "job_2", &lacking, steps) {
            Ok(Step::Picture(order, rest)) if matches!(*order, Order::Recut { .. }) => Some(rest),
            _ => None,
        },
    );
    let rollout = Rollout::read(Work::Promotion, |_| None).unwrap();
    let unit = unit(&rollout, "job_2");
    // Where that fails too, its operator reads why the print's own did not come.
    let why = Why::default();
    let words = "Words.".into();
    let made = Some(Err(Unmade {
        words,
        cause: None,
        why,
    }));
    let rest = asked.unwrap();
    let mut step = done(go_on(&mut world, unit, (*rest).clone(), made)).unwrap();
    while let Step::Next(rest) = step {
        step = done(go_on(&mut world, unit, *rest, None)).unwrap();
    }
    let Step::End(told) = step else {
        panic!("{step:?}");
    };
    let why = Why::Answered(403).to_string();
    assert!(told.reason.is_some_and(|told| told.contains(&why)));
    assert_eq!(item(&world).1.told["productAssetSets"], json!([uncut]));

    let mut cut = uncut;
    cut["variants"][0]["storageKey"] = "item-a-card-shape-v1-detail.webp".into();
    let made = Some(Ok(Some(cut.clone())));
    let step = done(go_on(&mut world, unit, *rest, made));
    assert!(!matches!(step, Ok(Step::Picture(..))), "{step:?}");
    assert_eq!(item(&world).1.told["productAssetSets"], json!([cut]));
}

#[test]
fn records_that_name_different_prints_leave_the_picture() {
    let (own, other) = (
        pictures::of_print("base1-4u"),
        pictures::of_print("base1-4s"),
    );
    let second = "catalog.source-observation-o2";
    let mut world = pokemon(BASE.into());
    // The card has a second record.
    let mut twin = world.streams[RECORD][0].payload.clone();
    twin["observationId"] = "o2".into();
    twin["externalKey"] = "card-2".into();
    world.add(second, "catalog.source-observation.recorded", twin);
    let created = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload;
    let mut member = created["snapshot"]["membership"][0].clone();
    member["observationId"] = "o2".into();
    member["externalKey"] = "card-2".into();
    let members = created["snapshot"]["membership"].as_array_mut().unwrap();
    members.push(member);
    let shared = picture_at("a", &format!("{BASE}/high.webp"));
    let told = run_as(&mut world, "job_1", &Ok(Some(shared.clone())));
    assert_eq!(told.status, "promoted", "{}", told.value);
    let say = |world: &mut World, hash: &str, pictures: [&str; 2]| {
        for (stream, address) in [RECORD, second].into_iter().zip(pictures) {
            let mut changed = world.streams[stream][0].payload.clone();
            changed["normalized"]["imageBaseUrl"] = address.into();
            changed["sourceRecordHash"] = hash.into();
            world.add(stream, "catalog.source-observation.changed", changed);
        }
    };
    let print = picture_at("b", &own);

    say(&mut world, "h2", [&own, &other]);
    let told = run_as(&mut world, "job_2", &Ok(Some(print.clone())));
    assert_eq!(told.status, "skipped-not-eligible");
    assert_eq!(item(&world).1.told["productAssetSets"], json!([shared]));

    say(&mut world, "h3", [&own, &own]);
    let told = run_as(&mut world, "job_3", &Ok(Some(print.clone())));
    assert_eq!(told.status, "promoted", "{}", told.value);

    // The other one's does not take turns with the picture the Item has.
    say(&mut world, "h4", [&own, &other]);
    let told = run_as(&mut world, "job_4", &Ok(Some(picture_at("c", &other))));
    assert_eq!(told.status, "skipped-not-eligible");
    assert_eq!(item(&world).1.told["productAssetSets"], json!([print]));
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
    assert_eq!(last.corrects(), Some(&Correction::of("c1")));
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

const UNREADABLE: &str = "|DEACc.";

/// What Scryfall says of a card whose printed name nobody can read: that name, and later its
/// English one with the printed name set aside.
fn say(world: &mut World, kind: &str, name: &str, rarity: &str, card: Value) {
    let mut payload = world.streams[RECORD][0].payload.clone();
    payload["normalized"]["name"] = name.into();
    payload["normalized"]["rarity"] = rarity.into();
    payload["sourceRecordHash"] = format!("{name} {rarity}").into();
    payload["sourcePayload"] = json!({ "card": card });
    let kind = format!("catalog.source-observation.{kind}");
    world.add(RECORD, &kind, payload);
}

/// The same world, but for who told of the card.
fn told_by(world: &mut World, provider: &str) {
    world.versions[0].provider = provider.into();
    for history in world.streams.values_mut() {
        let written = json!(history[0].payload).to_string();
        let written = written.replace(r#""scrydex""#, &json!(provider).to_string());
        history[0].payload = serde_json::from_str(&written).unwrap();
    }
}

/// The Item that has such a name.
fn misnamed(provider: &str) -> (World, String) {
    named(provider, UNREADABLE)
}

/// The Item that was made of a record with this name.
fn named(provider: &str, name: &str) -> (World, String) {
    let mut world = world_of("magic-card-print");
    told_by(&mut world, provider);
    let card = json!({ "printed_name": name });
    say(&mut world, "recorded", name, "Rare", card);
    world.streams.get_mut(RECORD).unwrap().remove(0);
    let created = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"];
    created["proposedCatalogItemFacts"]["name"] = name.into();
    created["membership"][0]["sourceRecordHash"] = format!("{name} Rare").into();
    let told = run(&mut world);
    assert_eq!(told.status, "promoted", "{}", told.value);
    let (stream, item) = item(&world);
    assert_eq!(item.told["title"], plan::localized(name));
    (world, stream)
}

fn set_aside(world: &mut World, rarity: &str) {
    let card = json!({ "unreadable_printed_name": UNREADABLE });
    say(world, "changed", "Fury Sliver", rarity, card);
}

/// What another job adds to the Item.
fn added(world: &mut World, stream: &str) -> Vec<Entry> {
    let before = world.streams[stream].len();
    run_as(world, "job_2", &Err("none".into()));
    world.streams[stream][before..].to_vec()
}

#[test]
fn a_name_nobody_can_read_gives_way_to_the_one_its_source_has_now() {
    let (mut world, stream) = misnamed("scryfall");
    let before = item(&world).1.told;
    set_aside(&mut world, "Land");
    let written = added(&mut world, &stream);
    let title = plan::localized("Fury Sliver");
    let [rarity, revised, field, shown] = written.as_slice() else {
        panic!("{written:?}");
    };
    assert_eq!(rarity.payload["value"], "Land");
    let kinds = [
        "field-value-set",
        "metadata-revised",
        "field-value-set",
        "display-identity-resolved",
    ];
    assert_eq!(
        world.kinds(&stream)[world.streams[&stream].len() - 4..],
        kinds
    );
    assert!(
        written
            .iter()
            .all(|entry| entry.corrects() == Some(&Correction::of("c1")))
    );
    assert_eq!(revised.payload["title"], title);
    for kept in ["languageCode", "subtitle", "description"] {
        assert_eq!(revised.payload[kept], before[kept], "{kept}");
    }
    assert_eq!(
        field.payload,
        json!({ "fieldId": "id-name", "value": title })
    );
    let hash = shown.payload["displayIdentityHash"].as_str().unwrap();
    assert_eq!(hash.len(), 64);
    assert_eq!(
        shown.payload,
        json!({
            "catalogItemId": stream[item::STREAM.len()..],
            "languageCode": "en",
            "title": "Fury Sliver",
            "subtitle": before["subtitle"]["values"]["en"],
            "displayTemplateKey": null,
            "displayTemplateTargetKind": null,
            "displayTemplateTargetId": null,
            "displayIdentityHash": hash,
            "resolverVersion": 3,
            "resolvedAt": "2026-01-01T00:00:00.000Z",
            "resolutionStatus": "degraded",
            "missingTokens": [],
        })
    );
    // It has the name now, and there is nothing left to do.
    assert_eq!(added(&mut world, &stream), []);
}

#[test]
fn an_item_shown_by_a_template_is_renamed_once_the_template_has_all_its_words() {
    let (mut world, stream) = misnamed("scryfall");
    world.add(&stream, item::DISPLAY_RESOLVED, json!({ "title": "x" }));
    set_aside(&mut world, "Land");
    world.is_nameless = true;
    let written = added(&mut world, &stream);
    assert_eq!(written.len(), 1, "{written:?}");
    assert_eq!(written[0].payload["value"], "Land");
    world.is_nameless = false;
    let written = added(&mut world, &stream);
    let [_, _, shown] = written.as_slice() else {
        panic!("{written:?}");
    };
    assert_eq!(shown.payload["displayTemplateKey"], "template");
    assert_eq!(shown.payload["resolutionStatus"], "resolved");
}

#[test]
fn a_name_stays_unless_it_is_still_the_one_that_was_set_aside() {
    let own = plan::localized("Mine");
    let edits: [(&str, Value); 2] = [
        (
            "catalog.catalog-item.metadata-revised",
            json!({ "languageCode": "en", "title": own, "subtitle": null, "description": null }),
        ),
        (
            item::FIELD_SET,
            json!({ "fieldId": "id-name", "value": own }),
        ),
    ];
    for (kind, payload) in edits {
        let (mut world, stream) = misnamed("scryfall");
        world.add(&stream, kind, payload);
        set_aside(&mut world, "Rare");
        assert_eq!(added(&mut world, &stream), [], "{kind}");
    }
    // Somebody names it after it was read and before it is held.
    let (mut world, stream) = misnamed("scryfall");
    set_aside(&mut world, "Land");
    let edit = Entry {
        kind: "catalog.catalog-item.metadata-revised".into(),
        payload: json!({ "languageCode": "en", "title": own, "subtitle": null, "description": null }),
        by: None,
        at: None,
    };
    world.others = vec![Some((stream.clone(), edit))];
    let moved = run_with(&mut world, "job_2", &Err("none".into()), 9).unwrap_err();
    assert_eq!(moved.words, MOVED);
    let written = added(&mut world, &stream);
    let [second] = written.as_slice() else {
        panic!("{written:?}");
    };
    assert_eq!(second.payload["value"], json!("Land"));
    // The provider only spells it another way now, or none of these is Scryfall's.
    let (mut world, stream) = misnamed("scryfall");
    let card = json!({ "printed_name": "Fury Sliver" });
    say(&mut world, "changed", "Fury Sliver", "Rare", card);
    assert_eq!(added(&mut world, &stream), []);
    let (mut world, stream) = misnamed("scrydex");
    set_aside(&mut world, "Rare");
    assert_eq!(added(&mut world, &stream), []);
    // Whoever reviewed the candidate chose the name.
    let (mut world, stream) = misnamed("scryfall");
    let created = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"];
    created["fieldProvenance"] =
        json!([{ "fieldPath": "catalogItem.name", "confidence": "manual" }]);
    set_aside(&mut world, "Rare");
    assert_eq!(added(&mut world, &stream), []);
}

/// The name an Item goes by: its title and its card name are the same one.
fn goes_by(world: &World) -> String {
    let (_, item) = item(world);
    assert_eq!(item.field("id-name"), Some(&item.told["title"]));
    item.told["title"]["values"]["en"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn a_name_tcgdex_corrects_is_corrected_and_can_go_back() {
    let (mut world, stream) = named("tcgdex", "Empoleon");
    let names = [
        "Empoleon LV.X",
        "Empoleon LV. X",
        "Empoleon",
        "Empoleon LV.X",
    ];
    for name in names {
        say(&mut world, "changed", name, "Rare", Value::Null);
        let written = added(&mut world, &stream);
        let [revised, field, shown] = written.as_slice() else {
            panic!("{name}: {written:?}");
        };
        let title = plan::localized(name);
        assert_eq!(revised.kind, "catalog.catalog-item.metadata-revised");
        assert_eq!(revised.payload["title"], title);
        assert_eq!(
            field.payload,
            json!({ "fieldId": "id-name", "value": title })
        );
        assert_eq!(shown.payload["title"], name);
        assert!({ written.iter() }.all(|entry| entry.corrects() == Some(&Correction::of("c1"))));
        assert_eq!(goes_by(&world), name);
        assert_eq!(added(&mut world, &stream), [], "{name}");
    }
}

#[test]
fn a_name_that_is_not_tcgdexs_former_one_stays() {
    let own = plan::localized("Empoleon Level X");
    let edits: [(&str, Value); 2] = [
        (
            "catalog.catalog-item.metadata-revised",
            json!({ "languageCode": "en", "title": own, "subtitle": null, "description": null }),
        ),
        (
            item::FIELD_SET,
            json!({ "fieldId": "id-name", "value": own }),
        ),
    ];
    for (kind, payload) in edits {
        // Before a correction, and after one.
        for (corrected, next) in [(false, "Empoleon LV.X"), (true, "Empoleon")] {
            let (mut world, stream) = named("tcgdex", "Empoleon");
            if corrected {
                say(&mut world, "changed", "Empoleon LV.X", "Rare", Value::Null);
                assert_eq!(added(&mut world, &stream).len(), 3);
            }
            world.add(&stream, kind, payload.clone());
            say(&mut world, "changed", next, "Rare", Value::Null);
            assert_eq!(added(&mut world, &stream), [], "{kind} {corrected}");
        }
    }
    // Whoever reviewed the candidate chose the name.
    let (mut world, stream) = named("tcgdex", "Empoleon");
    let created = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"];
    created["fieldProvenance"] =
        json!([{ "fieldPath": "catalogItem.name", "confidence": "manual" }]);
    say(&mut world, "changed", "Empoleon LV.X", "Rare", Value::Null);
    assert_eq!(added(&mut world, &stream), []);
    // No other provider's name is looked at, and no name of another card.
    let (mut world, stream) = named("scrydex", "Empoleon");
    say(&mut world, "changed", "Empoleon LV.X", "Rare", Value::Null);
    assert_eq!(added(&mut world, &stream), []);
    let (mut world, stream) = named("tcgdex", "Empoleon");
    say(&mut world, "changed", "Infernape LV.X", "Rare", Value::Null);
    let said = world.streams.get_mut(RECORD).unwrap().last_mut().unwrap();
    said.payload["normalized"]["cardNumber"] = "8".into();
    assert_eq!(added(&mut world, &stream), []);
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
        events: vec![Written::new("k", json!({ "a": "x".repeat(LARGEST) }))],
    };
    let words = "Event payload is 65544 bytes, which exceeds the 65536 byte limit.";
    assert_eq!(sized(&write).unwrap_err().words, words);
}
