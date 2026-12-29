use super::*;
use crate::promotion::tests::{Row, World, done};

const SET: &str = "catalog.reference-record-ref_p_set_base_1";
const TYPE: &str = "catalog.reference-type-rft_set";

fn profile() -> Value {
    let path = |path: &str| json!({ "kind": "path", "path": path });
    json!({
        "displayName": "P",
        "referenceHierarchyMapping": {
            "providerReferenceIdPrefix": "ref_p",
            "targetRecordRuleKey": "set",
            "referenceTypes": [{
                "referenceTypeId": "rft_set", "typeKey": "set", "name": "Set",
                "descriptionText": "A set.", "attributeKeys": ["tcgdex-id"],
            }],
            "referenceRecords": [
                {
                    "ruleKey": "game", "typeKey": "game",
                    "recordId": { "kind": "static", "referenceRecordId": "ref_game" },
                    "key": { "kind": "static", "value": "Game" },
                    "name": { "kind": "static", "value": "Game" },
                    "description": { "kind": "static", "value": "The game." },
                },
                {
                    "ruleKey": "set", "typeKey": "set",
                    "requiredPaths": ["set.name"],
                    "recordId": {
                        "kind": "provider", "typeKey": "set", "providerValuePaths": ["none", "set.id"],
                    },
                    "key": path("set.id"),
                    "name": path("set.name"),
                    "description": {
                        "kind": "template", "template": "{name} of {game}.",
                        "values": { "name": path("set.name"), "game": path("nowhere") },
                    },
                    "attributes": [
                        { "attributeKey": "tcgdex-id", "value": path("set.id") },
                        { "attributeKey": "size", "value": path("set.size"), "optional": true },
                    ],
                    "relationships": [
                        { "relationshipType": "part-of", "ruleKey": "none", "fallbackRuleKey": "game" },
                    ],
                },
            ],
        },
    })
}

fn card() -> Value {
    json!({ "kind": "card", "language": "ja", "set": { "id": " Base.1 ", "name": "Base" } })
}

fn resolve(
    world: &mut World,
    profile: &Value,
    card: &Value,
    scope: &str,
) -> Result<Resolved, String> {
    // The steps of a unit: each finds what the one before it wrote.
    for _ in 0..3 {
        let mut search = Hierarchy::new(world, true);
        let found = done(search.resolve(profile, card, scope));
        if search.pause.is_none() {
            return found.map_err(|refusal| refusal.words);
        }
    }
    panic!("a search ends");
}

fn made() -> World {
    let mut world = World::default();
    resolve(&mut world, &profile(), &card(), "").unwrap();
    world
}

#[test]
fn a_set_that_is_not_there_is_made_and_the_next_card_finds_it() {
    let mut world = World::default();
    let resolved = resolve(&mut world, &profile(), &card(), "").unwrap();
    assert_eq!(resolved.target, "ref_p_set_base_1");
    let by_type = json!({ "game": "ref_game", "set": "ref_p_set_base_1" });
    assert_eq!(Value::Object(resolved.by_type.clone()), by_type);
    for stream in [SET, TYPE, "catalog.reference-record-ref_game"] {
        assert_eq!(world.kinds(stream), ["created", "published"]);
    }
    let created = &world.streams[SET][0].payload;
    assert_eq!(created["key"], "base-1");
    assert_eq!(created["description"], localized("Base of ."));
    assert_eq!(created["attributes"], json!({ "tcgdex-id": " Base.1 " }));
    let game = json!([{ "relationshipType": "part-of", "referenceId": "ref_game" }]);
    assert_eq!(created["relationships"], game);
    // Nothing is projected yet, and still nothing is made twice.
    assert_eq!(resolve(&mut world, &profile(), &card(), ""), Ok(resolved));
    assert_eq!(world.streams[SET].len(), 2);
}

#[test]
fn a_look_writes_nothing_and_names_what_it_rests_on() {
    let mut world = World::default();
    let mut look = Hierarchy::new(&mut world, false);
    let target = done(look.material(&profile(), &card(), "")).unwrap();
    assert_eq!(target, "ref_p_set_base_1");
    let game = "catalog.reference-record-ref_game";
    let expected = [(SET.to_owned(), 0), (game.to_owned(), 0)];
    assert_eq!(look.versions, HashMap::from(expected));
    assert!(world.streams.is_empty());
}

#[test]
fn the_scope_of_a_card_is_its_set() {
    let mut world = World::default();
    let scope = |world: &mut World, of: &str| {
        let stream = format!("{RECORDS}ref_scope");
        let payload = json!({ "referenceRecordId": "ref_scope", "typeKey": of, "key": "k" });
        world.add(&stream, "catalog.reference-record.created", payload);
        world.add(&stream, "catalog.reference-record.published", json!({}));
    };
    scope(&mut world, "set");
    let target = |world: &mut World| {
        let resolved = resolve(world, &profile(), &card(), "ref_scope");
        resolved.unwrap().target
    };
    assert_eq!(target(&mut world), "ref_scope");
    assert!(world.kinds(SET).is_empty());
    let stream = format!("{RECORDS}ref_scope");
    world.add(&stream, "catalog.reference-record.deprecated", json!({}));
    assert_eq!(target(&mut world), "ref_p_set_base_1");
    let mut world = World::default();
    scope(&mut world, "series");
    assert_eq!(target(&mut world), "ref_p_set_base_1");
}

fn row(id: &'static str, key: &'static str, attributes: Value, is_open: bool) -> Row {
    Row {
        id,
        of: "set",
        key,
        attributes,
        is_open,
    }
}

#[test]
fn a_set_under_another_key_is_found_by_its_id_at_the_provider() {
    let mut world = made();
    let own = json!({ "tcgdex-id": " Base.1 " });
    let stream = format!("{RECORDS}ref_own");
    let payload = json!({
        "referenceRecordId": "ref_own", "typeKey": "set", "key": "own", "attributes": own,
    });
    world.add(&stream, "catalog.reference-record.created", payload);
    // One that is not in use gives way to one that is.
    world.rows = vec![
        row("ref_p_set_base_1", "base-1", json!({}), false),
        row("ref_own", "own", own.clone(), true),
    ];
    let resolved = resolve(&mut world, &profile(), &card(), "").unwrap();
    assert_eq!(resolved.target, "ref_own");
    assert_eq!(world.kinds(&stream), ["created", "published"]);

    world.rows.push(row("ref_two", "two", own, true));
    let told = resolve(&mut world, &profile(), &card(), "").unwrap_err();
    let words =
        "promotion-reference-provider-attribute-ambiguous:set:tcgdex-id= Base.1 :ref_own,ref_two";
    assert_eq!(told, words);
    assert!(is_unresolvable(&Refusal::plain(told)));
}

#[test]
fn a_record_whose_stream_says_something_else_is_refused() {
    let mut world = made();
    world.add(SET, "catalog.reference-record.deprecated", json!({}));
    let told = |world: &mut World| resolve(world, &profile(), &card(), "").unwrap_err();
    let words = format!("promotion-reference-history-invalid:{SET}");
    assert_eq!(told(&mut world), words);
    // A record the projection still has and the store does not.
    let mut world = World {
        rows: vec![row("ref_old", "base-1", json!({}), true)],
        ..World::default()
    };
    let words = "promotion-reference-history-invalid:catalog.reference-record-ref_old";
    assert_eq!(told(&mut world), words);
    let mut world = made();
    world.add(
        TYPE,
        "catalog.reference-type.created",
        json!({ "referenceTypeId": "rft_set" }),
    );
    assert_eq!(
        told(&mut world),
        format!("promotion-reference-history-invalid:{TYPE}")
    );
}

#[test]
fn a_card_without_what_names_its_set_leads_nowhere() {
    let mut card = card();
    card["set"]["name"] = " ".into();
    let told = resolve(&mut World::default(), &profile(), &card, "").unwrap_err();
    let told = Refusal {
        code: Some("promotion-reference-target-unresolved".into()),
        ..Refusal::plain(told)
    };
    let words = "P reference hierarchy did not resolve target record 'set'.";
    assert_eq!(told.words, words);
    assert!(is_unresolvable(&told));
    assert!(!is_unresolvable(&Refusal::blocked("ambiguous-target", "")));
    assert!(!is_unresolvable(&Refusal::plain("other")));
}

#[test]
fn each_language_has_its_own_set() {
    let mut profile = profile();
    profile["referenceHierarchyMapping"]["referenceRecords"][1]["languageEdition"] = json!({
        "languageCodePath": "language", "attributeKey": "languages", "unqualifiedLanguageCode": "en",
    });
    let mut world = World::default();
    let resolved = resolve(&mut world, &profile, &card(), "").unwrap();
    assert_eq!(resolved.target, "ref_p_set_ja_base_1");
    let created = &world.streams["catalog.reference-record-ref_p_set_ja_base_1"][0].payload;
    assert_eq!(created["key"], "ja-base-1");
    assert_eq!(created["attributes"]["languages"], json!(["ja"]));

    // The plain language takes one that says none, and refuses one of another.
    let mut card = card();
    card["language"] = "EN".into();
    let mut world = made();
    assert_eq!(
        resolve(&mut world, &profile, &card, "").unwrap().target,
        "ref_p_set_base_1"
    );
    let revised =
        json!({ "typeKey": "set", "key": "base-1", "attributes": { "languages": ["ja"] } });
    world.add(SET, "catalog.reference-record.revised", revised);
    let told = resolve(&mut world, &profile, &card, "").unwrap_err();
    assert_eq!(
        told,
        format!("promotion-reference-language-edition-conflict:{SET}")
    );
}

#[test]
fn a_sealed_yugioh_product_is_of_the_set_it_says_it_is_a_box_of() {
    let product =
        |sets: Value| json!({ "kind": "yugioh-sealed-product", "boxOfSetEvidence": sets });
    let mut world = World::default();
    let told = |world: &mut World, sets| {
        resolve(world, &json!({}), &product(sets), "").map(|resolved| resolved.target)
    };
    let words = |words: &str| Err(format!("{SEALED} {words}"));
    let none = "no Yu-Gi-Oh! Set Reference Record id was observed in boxOf evidence.";
    assert_eq!(told(&mut world, json!([" "])), words(none));
    let two = "boxOf evidence resolves ambiguously to 2 Yu-Gi-Oh! sets.";
    assert_eq!(told(&mut world, json!(["a", "b", " a"])), words(two));
    let missing = "Yu-Gi-Oh! Set Reference Record 'a' is missing.";
    assert_eq!(told(&mut world, json!(["a"])), words(missing));
    let set = |id| row(id, id, json!({ "ygojson-set-id": "a" }), false);
    world.rows = vec![set("one")];
    assert_eq!(told(&mut world, json!(["a"])), Ok("one".into()));
    world.rows.push(set("two"));
    let many = "Yu-Gi-Oh! Set Reference Record 'a' is ambiguous (2 matches).";
    assert_eq!(told(&mut world, json!(["a"])), words(many));
}

#[test]
fn a_dollar_in_a_value_is_read_as_the_incumbent_reads_it() {
    assert_eq!(replaced("a {x} b {x}", "{x}", "1"), "a 1 b 1");
    assert_eq!(replaced("a {x} b", "{x}", "$$5 $& $1 $"), "a $5 {x} $1 $ b");
    assert_eq!(replaced("a{x}b", "{x}", "[$`|$']"), "a[a|b]b");
}

/// Looks for the set of a card of one game until nothing is left to write, as a unit does.
fn target_of(world: &mut World, game: &str, provider: &str) -> Result<String, String> {
    let mut profile = profile();
    profile["referenceHierarchyMapping"]["providerReferenceIdPrefix"] = provider.into();
    let mut card = card();
    card["kind"] = format!("{game}-test").into();
    for _ in 0..3 {
        let mut search = Hierarchy::new(world, true);
        let found = done(search.resolve(&profile, &card, ""));
        match search.pause {
            Some(Pause::Busy) => return Err("busy".into()),
            Some(Pause::Wrote) => {}
            None => {
                let found = found.map_err(|told| told.words)?;
                let mut look = Hierarchy::new(world, false);
                let seen = done(look.material(&profile, &card, "")).unwrap();
                assert_eq!(seen, found.target);
                return Ok(found.target);
            }
        }
    }
    panic!("a search ends");
}

const MAGIC: &str = "catalog.reference-record-ref_m_set_base_1";
const LORCANA: &str = "catalog.reference-record-ref_l_set_base_1";

fn key_of<'a>(world: &'a World, stream: &str) -> &'a str {
    text(&world.streams[stream][0].payload, "key").unwrap()
}

#[test]
fn a_set_gives_way_to_the_set_of_another_game_that_holds_its_key() {
    let mut world = World::default();
    let target = target_of(&mut world, "magic", "ref_m");
    assert_eq!(target, Ok("ref_m_set_base_1".into()));
    world.games.insert("ref_m_set_base_1", "magic");
    for _ in 0..2 {
        let target = target_of(&mut world, "lorcana", "ref_l");
        assert_eq!(target, Ok("ref_l_set_base_1".into()));
    }
    assert_eq!(key_of(&world, MAGIC), "base-1");
    assert_eq!(key_of(&world, LORCANA), "lorcana-base-1");
    assert_eq!(world.kinds(LORCANA), ["created", "published"]);

    // Another provider of the same game finds it, before and after it is projected.
    world.games.insert("ref_l_set_base_1", "lorcana");
    let other = target_of(&mut world, "lorcana", "ref_other");
    assert_eq!(other, Ok("ref_l_set_base_1".into()));
    world.rows = vec![
        row("ref_m_set_base_1", "base-1", json!({}), true),
        row("ref_l_set_base_1", "lorcana-base-1", json!({}), true),
    ];
    let holds = world.holds;
    let other = target_of(&mut world, "lorcana", "ref_other");
    assert_eq!(other, Ok("ref_l_set_base_1".into()));
    // One that is in use needs nobody's leave.
    assert_eq!(world.holds, holds);

    // A set of a third game has a key too, and one whose both keys are held has none.
    let third = target_of(&mut world, "pokemon", "ref_p");
    assert_eq!(third, Ok("ref_p_set_base_1".into()));
    let taken = json!({
        "referenceRecordId": "ref_taken", "typeKey": "expansion", "key": "Yugioh Base 1",
    });
    let stream = format!("{RECORDS}ref_taken");
    world.add(&stream, "catalog.reference-record.created", taken);
    let none = target_of(&mut world, "yugioh", "ref_y");
    let words = "promotion-reference-set-key-unavailable:set:base-1";
    assert_eq!(none, Err(words.into()));
}

#[test]
fn a_set_of_no_known_game_is_taken_by_its_key() {
    let mut world = World::default();
    let target = target_of(&mut world, "other", "ref_m");
    assert_eq!(target, Ok("ref_m_set_base_1".into()));
    let target = target_of(&mut world, "lorcana", "ref_l");
    assert_eq!(target, Ok("ref_m_set_base_1".into()));
}

#[test]
fn a_set_is_created_only_while_nobody_else_creates_one() {
    let mut world = World {
        is_busy: true,
        ..World::default()
    };
    let target = target_of(&mut world, "lorcana", "ref_l");
    assert_eq!(target, Err("busy".into()));
    // What needs no lease is written, and by a step that ended before it was asked for.
    let game = "catalog.reference-record-ref_game";
    assert_eq!(world.kinds(game), ["created", "published"]);
    assert!(world.kinds(LORCANA).is_empty());
    assert_eq!(world.holds, 1);

    world.is_busy = false;
    let target = target_of(&mut world, "lorcana", "ref_l");
    assert_eq!(target, Ok("ref_l_set_base_1".into()));
    assert_eq!((world.holds, key_of(&world, LORCANA)), (2, "base-1"));
}

#[test]
fn the_versions_an_answer_rests_on_include_those_that_name_a_game() {
    let mut world = World::default();
    let line = json!({
        "referenceRecordId": "ref_line", "typeKey": "product-line", "key": "magic-the-gathering",
    });
    let of = [json!({ "relationshipType": "part-of", "referenceId": "ref_line" })];
    let held = json!({
        "referenceRecordId": "ref_held", "typeKey": "expansion", "key": "base-1",
        "relationships": of,
    });
    for (id, payload) in [("ref_line", line), ("ref_held", held)] {
        let stream = format!("{RECORDS}{id}");
        world.add(&stream, "catalog.reference-record.created", payload);
    }
    let mut card = card();
    card["kind"] = "lorcana-test".into();
    let mut look = Hierarchy::new(&mut world, false);
    let target = done(look.material(&profile(), &card, "")).unwrap();
    assert_eq!(target, "ref_p_set_base_1");
    assert_eq!(look.versions["catalog.reference-record-ref_line"], 1);
    assert_eq!(look.versions[SET], 0);
}

#[test]
fn a_lorcana_set_reads_the_same_under_either_providers_name_for_it() {
    let set = json!({
        "kind": "lorcana-set-reference", "setId": "TFC", "setCode": "TFC",
        "setName": "The First Chapter", "releaseDate": "2023-08-18",
    });
    let said = json!({
        "id": "TFC", "code": "TFC", "name": "The First Chapter", "release_date": "2023-08-18",
    });
    let read = payload(&set);
    assert_eq!((&read["set"], &read["expansion"]), (&said, &said));
    let mut product = set;
    product["kind"] = "lorcana-sealed-product".into();
    let both = json!({ "set": said, "expansion": said });
    assert_eq!(payload(&product)["sealedProduct"], both);
    product["setName"] = Value::Null;
    let neither = json!({ "set": null, "expansion": null });
    assert_eq!(payload(&product)["sealedProduct"], neither);
}
