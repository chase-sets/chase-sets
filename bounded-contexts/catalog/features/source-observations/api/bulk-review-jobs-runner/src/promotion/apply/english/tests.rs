use super::super::tests::{CANDIDATE, RECORD, item, pokemon, run_as, run_with, unit};
use super::*;
use crate::promotion::{aliases::Name, item::Item, pictures::Made, rollout::Rollout, tests::World};

const NAME: &str = "ニャローテ";

fn unmade() -> Made {
    Err("none".into())
}

fn run(world: &mut World, job: &str) -> Told {
    run_as(world, job, &unmade())
}

fn card(name: &str, numbers: Value) -> Value {
    json!({ "category": "Pokemon", "name": name, "dexId": numbers })
}

/// The Japanese card, of which its provider says this.
fn world(says: Value) -> World {
    let mut world = pokemon(Value::Null);
    let own = &mut world.streams.get_mut(RECORD).unwrap()[0].payload;
    own["languageCode"] = "ja".into();
    own["normalized"]["languageCode"] = "ja".into();
    own["normalized"]["name"] = NAME.into();
    own["sourcePayload"] = says;
    let snapshot = &mut world.streams.get_mut(CANDIDATE).unwrap()[0].payload["snapshot"];
    snapshot["identity"]["languageCode"] = "ja".into();
    snapshot["proposedCatalogItemFacts"]["name"] = NAME.into();
    world
}

/// Its provider says something else from now on.
fn says(world: &mut World, hash: &str, says: Value) {
    let mut own = world.streams[RECORD][0].payload.clone();
    own["sourcePayload"] = says;
    own["sourceRecordHash"] = hash.into();
    world.add(RECORD, "catalog.source-observation.changed", own);
}

/// Each stream of a name, with what became of it.
fn names(world: &World) -> Vec<(String, Vec<&str>)> {
    let streams = world.streams.keys();
    let own = streams.filter(|stream| stream.starts_with(aliases::STREAM));
    own.map(|stream| (stream.clone(), world.kinds(stream)))
        .collect()
}

/// The titles the Item was shown by.
fn titles(world: &World) -> Vec<Value> {
    let (stream, _) = item(world);
    let events = world.streams[&stream].iter();
    let shown = events.filter(|entry| entry.kind == DISPLAY_RESOLVED);
    shown.map(|entry| entry.payload["title"].clone()).collect()
}

/// The row of the one name there is, as its projection writes it.
fn project(world: &mut World) {
    let (stream, _) = names(world).remove(0);
    let payload = world.streams[&stream][0].payload.clone();
    let of = |member: &str| text(&payload, member).unwrap().to_owned();
    world.names = vec![Name {
        hash: of("aliasHash"),
        category: text(&payload["provenance"], "sourceCategory")
            .unwrap()
            .into(),
        review: of("reviewStatus"),
        alias: identity::Alias {
            text: of("aliasText"),
            normalized: of("normalizedAliasText"),
            language: of("aliasLanguageCode"),
            kind: of("aliasType"),
            confidence: of("confidence"),
        },
    }];
}

const SHOWN: &str = "Floragato (ニャローテ)";
const SKIPPED: &str = "skipped-not-eligible";

#[test]
fn a_card_is_named_after_its_species_once_its_own_facts_say_so() {
    let named = |name: &str, numbers: Value| english(&card(name, numbers)).map(|of| of.text);
    for (name, number, told) in [
        (NAME, 907, "Floragato"),
        ("カプ・コケコ", 785, "Tapu Koko"),
        ("テツノワダチex", 990, "Iron Treads ex"),
        ("リザードン EX", 6, "Charizard EX"),
        ("リザードンGX", 6, "Charizard GX"),
        ("リザードンV", 6, "Charizard V"),
        ("リザードンVMAX", 6, "Charizard VMAX"),
        ("リザードンVSTAR", 6, "Charizard VSTAR"),
        ("カイリューBREAK", 149, "Dragonite BREAK"),
        ("ミュウツーV-UNION", 150, "Mewtwo V-UNION"),
        ("ポリゴンZ", 474, "Porygon-Z"),
        (" ポリゴン\u{ff3a}", 474, "Porygon-Z"),
        ("カモネギ", 83, "Farfetch'd"),
    ] {
        assert_eq!(named(name, json!([number])).as_deref(), Some(told));
        assert_eq!(
            named(name, json!([f64::from(number)])).as_deref(),
            Some(told)
        );
    }
    for (name, numbers) in [
        ("ピカチュウ&ゼクロムGX", json!([25, 644])),
        ("ピカチュウ&ゼクロムGX", json!([25])),
        ("アローラ ダグトリオ", json!([51])),
        ("ヒートロトム", json!([479])),
        ("メガルカリオex", json!([448])),
        ("ナンジャモのカイデン", json!([940])),
        ("リザードンLV.X", json!([6])),
        ("リザードンGx", json!([6])),
        (NAME, json!([906])),
        ("ミュウツー", json!([151])),
        (NAME, json!([0])),
        (NAME, json!([-907])),
        (NAME, json!([907.5])),
        (NAME, json!(["907"])),
        (NAME, json!([])),
        (NAME, json!(907)),
        (NAME, Value::Null),
    ] {
        assert_eq!(named(name, numbers), None, "{name}");
    }
    let mut spaced = card(NAME, json!([907]));
    spaced["category"] = " POKEMON ".into();
    assert!(english(&spaced).is_some());
    let mut trainer = card(NAME, json!([907]));
    trainer["category"] = "Trainer".into();
    for other in [trainer, Value::Null, NAME.into(), json!({ "name": NAME })] {
        assert_eq!(english(&other), None);
    }
    let told = english(&card("ミライドンex", json!([1008]))).unwrap();
    assert_eq!((told.number, told.suffix.as_deref()), (1008, Some("ex")));
}

#[test]
fn the_species_are_those_of_the_incumbent() {
    let read = |text: &str| serde_json::from_str::<Value>(text).unwrap();
    let own = read(include_str!("../../../../species.json"));
    let theirs = include_str!("../../../../../providers/tcgdex/pokemon-species-names.json");
    assert_eq!(own, read(theirs));
    assert_eq!(SPECIES.len(), 1025);
}

#[test]
fn a_promoted_card_is_shown_by_both_names() {
    let mut world = world(card(NAME, json!([907])));
    let told = run(&mut world, "job_1");
    assert_eq!(told.status, "promoted", "{}", told.value);
    assert_eq!(titles(&world), [SHOWN]);
    let (stream, target) = item(&world);
    assert_eq!(target.told["title"], plan::localized(NAME));
    let shown = &world.streams[&stream].last().unwrap().payload;
    assert_eq!(shown["displayTemplateKey"], Value::Null);
    assert_eq!(shown["resolutionStatus"], "degraded");

    let [(name, kinds)] = names(&world).try_into().unwrap();
    assert_eq!(kinds, ["proposed"]);
    let fact = &world.streams[&name][0].payload;
    assert_eq!(
        (&fact["aliasText"], &fact["reviewStatus"], &fact["actor"]),
        (
            &json!("Floragato"),
            &json!("auto-accepted"),
            &json!("system")
        )
    );
    assert_eq!(
        (&fact["aliasLanguageCode"], &fact["sourceLanguageCode"]),
        (&json!("en"), &json!("ja"))
    );
    assert_eq!(
        fact["evidence"],
        json!({
            "evidenceKind": "dex-id-and-card-name",
            "rule": "species-card-name-v1",
            "dexId": [907],
            "suffix": null,
            "sourceCategory": "species-card-name",
            "policyVersion": "alias-source-governance-v1",
            "governedReviewState": "auto-accepted",
            "governedOfficial": true,
        })
    );
    // Its candidate is kept with it.
    let kept: Vec<_> = world.kept.iter().map(|(of, _)| of.hash.as_str()).collect();
    assert_eq!(kept, [&name[aliases::STREAM.len()..]]);

    // The same unit again, others before the names are projected, and one after.
    let before = world.streams.clone();
    assert_eq!(run(&mut world, "job_1"), told);
    assert_eq!(run(&mut world, "job_2").status, SKIPPED);
    project(&mut world);
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);
    assert_eq!(world.streams, before);
}

#[test]
fn whoever_comes_next_names_a_card_that_has_no_name_yet() {
    let mut whole = world(card(NAME, json!([907])));
    let told = run(&mut whole, "job_1");
    // Its unit stopped between the two.
    let mut stopped = (1..9).map(|steps| {
        let mut world = world(card(NAME, json!([907])));
        run_with(&mut world, "job_1", &unmade(), steps).unwrap();
        world
    });
    let is_applied = |of: &World| of.kinds(CANDIDATE).last() == Some(&"promotion-applied");
    let mut world = stopped.find(is_applied).unwrap();
    assert_eq!(names(&world), []);
    let mut other = world.clone();
    assert_eq!(run(&mut world, "job_1"), told);
    assert_eq!(world.streams, whole.streams);
    // A unit of another job says that it did something.
    let named = run(&mut other, "job_2");
    assert_eq!((named.status, &named.reason), ("promoted", &None));
    assert_eq!(
        named.value["appliedCatalogItemId"],
        told.value["appliedCatalogItemId"]
    );
    assert_eq!(titles(&other), [SHOWN]);
}

#[test]
fn a_name_follows_the_record_and_whoever_reviews_it() {
    let mut world = world(card(NAME, json!([907])));
    run(&mut world, "job_1");
    project(&mut world);
    let (stream, _) = names(&world).remove(0);
    let named = world.clone();
    // The record does not settle it any more.
    says(&mut world, "h2", card(NAME, json!([906])));
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    assert_eq!(world.kinds(&stream), ["proposed", "revoked"]);
    let revoked = &world.streams[&stream][1].payload;
    assert_eq!(
        revoked["reason"],
        "The provider's record no longer settles this name."
    );
    assert_eq!(titles(&world), [SHOWN, NAME]);
    // Its row may still say otherwise.
    let before = world.streams.clone();
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);
    assert_eq!(world.streams, before);

    // Somebody revoked it.
    let mut world = named.clone();
    let revoked = json!({ "reviewStatus": "revoked", "actor": "operator", "reason": "Wrong." });
    world.add(&stream, "catalog.alias.revoked", revoked);
    world.names.clear();
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);
    assert_eq!(world.kinds(&stream), ["proposed", "revoked"]);
    assert_eq!(titles(&world), [SHOWN, NAME]);

    // Somebody accepted another one, which counts for less than the official one and is all there
    // is without it.
    let mut world = named;
    world.names[0].category = "curated-operator-mapping".into();
    world.names[0].hash = "other".into();
    world.names[0].alias.text = "Theirs".into();
    world.names[0].alias.confidence = "manual".into();
    says(&mut world, "h2", card(NAME, Value::Null));
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    assert_eq!(titles(&world), [SHOWN, "Theirs (ニャローテ)"]);
}

#[test]
fn some_items_are_left_as_they_are() {
    let nameless = card("ミカンのまなざし", Value::Null);
    let mut unsettled = world(nameless.clone());
    assert_eq!(run(&mut unsettled, "job_1").status, "promoted");
    assert_eq!((names(&unsettled), titles(&unsettled)), (vec![], vec![]));

    let is_left = |change: &dyn Fn(&mut World, &str)| {
        let mut world = world(nameless.clone());
        run(&mut world, "job_1");
        says(&mut world, "h2", card(NAME, json!([907])));
        let (stream, _) = item(&world);
        change(&mut world, &stream);
        let before = world.streams.clone();
        let told = run(&mut world, "job_2");
        assert_eq!(world.streams, before, "{}", told.value);
        assert_eq!(told.status, SKIPPED, "{:?}", told.reason);
    };
    // Retitled or archived.
    is_left(&|world, stream| {
        let title = plan::localized("Floragato, staff promo");
        let revised = json!({
            "languageCode": "ja", "title": title, "subtitle": null, "description": null,
        });
        world.add(stream, "catalog.catalog-item.metadata-revised", revised);
    });
    is_left(&|world, stream| {
        world.add(stream, "catalog.catalog-item.draft-removed", json!({}));
    });
    // What its record says now is of another product, cannot be read, or was rejected.
    is_left(&|world, _| {
        let last = world.streams.get_mut(RECORD).unwrap().last_mut().unwrap();
        last.payload["normalized"]["cardNumber"] = "8".into();
    });
    is_left(&|world, _| {
        let last = world.streams.get_mut(RECORD).unwrap().last_mut().unwrap();
        let own = last.payload.as_object_mut().unwrap();
        own.remove("sourcePayload");
        own.insert("sourcePayloadEncoding".into(), "json".into());
        own.insert("sourcePayloadChunkCount".into(), 0.into());
    });
    is_left(&|world, _| {
        world.add(RECORD, "catalog.source-observation.rejected", json!({}));
    });
}

#[test]
fn only_a_japanese_card_of_its_own_item_may_be_named() {
    let mut world = world(card(NAME, json!([907])));
    run(&mut world, "job_1");
    let load = super::super::loaded(&mut world, "c1");
    let candidate = crate::promotion::tests::done(load).unwrap();
    assert!(may_be_named(&candidate));
    let changes: [fn(&mut Candidate); 3] = [
        |of| of.plan.as_mut().unwrap()["mode"] = Mode::Link.name().into(),
        |of| of.snapshot.as_mut().unwrap()["identity"]["languageCode"] = "en".into(),
        |of| of.snapshot.as_mut().unwrap()["membership"][0]["providerKey"] = "scrydex".into(),
    ];
    for change in changes {
        let mut other = candidate.clone();
        change(&mut other);
        assert!(!may_be_named(&other));
    }
}

#[test]
fn an_item_shown_by_a_template_keeps_the_words_of_the_template() {
    let mut world = world(card(NAME, json!([907])));
    run(&mut world, "job_1");
    let (stream, _) = item(&world);
    let shown = json!({ "title": "x", "subtitle": null, "displayTemplateKey": "template" });
    world.add(&stream, DISPLAY_RESOLVED, shown);
    world.is_nameless = true;
    assert_eq!(run(&mut world, "job_2").status, SKIPPED);
    world.is_nameless = false;
    assert_eq!(run(&mut world, "job_2").status, "promoted");
    let by_template = "Floragato [ニャローテ]";
    assert_eq!(titles(&world), [SHOWN, "x", by_template]);
    assert_eq!(run(&mut world, "job_3").status, SKIPPED);
}

#[test]
fn an_item_that_moves_is_read_again_three_times_at_most() {
    let applied = || {
        let mut world = world(card("ミカンのまなざし", Value::Null));
        run(&mut world, "job_1");
        says(&mut world, "h2", card(NAME, json!([907])));
        world
    };
    let rollout = Rollout::read(crate::promotion::rollout::Work::Promotion, |_| None).unwrap();
    for moves in 1..=3 {
        let mut world = applied();
        let (stream, _) = item(&world);
        let note = Entry {
            kind: crate::promotion::item::FIELD_SET.into(),
            payload: json!({ "fieldId": "note", "value": "x" }),
            corrects: None,
            at: None,
        };
        let candidate = crate::promotion::tests::done(super::super::loaded(&mut world, "c1"));
        let applied = Applied {
            candidate: candidate.unwrap(),
            told: super::super::skipped("c1", "Words."),
        };
        world.others = vec![Some((stream.clone(), note)); moves];
        let told = finish(&mut world, unit(&rollout, "job_2"), applied);
        let told = crate::promotion::tests::done(told);
        assert_eq!(told.is_ok(), moves < TRIES, "{moves}");
        assert_eq!(names(&world).len(), usize::from(moves < TRIES));
        let (_, item): (_, Item) = item(&world);
        assert!(item.field("note").is_some());
    }
}
