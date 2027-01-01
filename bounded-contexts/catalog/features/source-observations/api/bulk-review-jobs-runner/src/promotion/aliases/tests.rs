use super::*;
use crate::promotion::tests::{MOVED, World, done};

fn alias(text: &str, review: &str) -> Alias {
    Alias {
        kind: ITEM.into(),
        key: " Card-1 ".into(),
        text: text.into(),
        language: "EN".into(),
        source_language: Some("ja".into()),
        of: EQUIVALENT.into(),
        confidence: "exact".into(),
        review: review.into(),
        provider: " Scrydex".into(),
        observation: Some("o1".into()),
        category: "official-english-source".into(),
        profile: "Cards".into(),
        version: "1".into(),
        fingerprint: "m".into(),
        ..Alias::default()
    }
}

fn of_set(text: &str, review: &str) -> Alias {
    Alias {
        kind: RECORD.into(),
        key: "Set".into(),
        of: "set-equivalent".into(),
        ..alias(text, review)
    }
}

fn records() -> Map<String, Value> {
    Map::from_iter([("set".to_owned(), "ref_set".into())])
}

fn planned(aliases: Vec<Alias>, published: &[&str]) -> Plan {
    let published = published.iter().map(|hash| (*hash).to_owned()).collect();
    plan(aliases, "cat_1", &records(), &published).unwrap()
}

fn promoted(world: &mut World) -> Result<(), Refusal> {
    done(promote(world, "o1", "cat_1", &records()))
}

/// The one stream of a name.
fn stream(world: &World) -> String {
    let mut streams = world.streams.keys();
    let own = streams.find(|stream| stream.starts_with(STREAM));
    own.unwrap().clone()
}

#[test]
fn a_name_is_kept_in_one_form() {
    let alias = alias("  Big \u{3000} CARD ", "accepted").built().unwrap();
    assert_eq!(alias.text, "Big \u{3000} CARD");
    assert_eq!(alias.normalized, "big card");
    assert_eq!((&alias.key[..], &alias.language[..]), ("card-1", "en"));
    assert_eq!(
        (&alias.provider[..], &alias.profile[..]),
        ("scrydex", "cards")
    );
    assert_eq!(alias.evidence, json!({}));
    let same = Alias {
        text: "big card".into(),
        ..alias.clone()
    };
    assert_eq!(same.built().unwrap().hash, alias.hash);
    let other = Alias {
        id: Some("cat_1".into()),
        ..alias.clone()
    };
    assert_ne!(other.built().unwrap().hash, alias.hash);
}

#[test]
fn a_name_that_is_none_is_refused() {
    let refused = |alias: Alias| alias.built().unwrap_err().words;
    let words = "Alias candidates require non-empty alias text.";
    assert_eq!(refused(alias(" ", "pending")), words);
    let mut other = alias("Card", "pending");
    other.of = "nickname".into();
    assert_eq!(refused(other), "Unknown Catalog Alias type 'nickname'.");
    let mut other = alias("Card", "pending");
    other.confidence = "sure".into();
    assert_eq!(refused(other), "Unknown Catalog Alias confidence 'sure'.");
    let mut other = alias("Card", "pending");
    other.of = "set-equivalent".into();
    let words = "Alias type 'set-equivalent' does not match target kind 'catalog-item'.";
    assert_eq!(refused(other), words);
}

#[test]
fn only_an_accepted_name_becomes_a_fact() {
    let aliases = [
        "pending",
        "accepted",
        "auto-accepted",
        "rejected",
        "revoked",
    ];
    let aliases = aliases.map(|review| alias(review, review)).to_vec();
    let plan = planned(aliases, &[]);
    let told = plan.proposals.iter();
    let told: Vec<_> = told
        .map(|(of, is_fact)| (&of.review[..], *is_fact))
        .collect();
    let expected = [
        ("pending", false),
        ("accepted", true),
        ("auto-accepted", true),
    ];
    assert_eq!(told, expected);
    assert_eq!(plan.retractions, []);
    // What is known of the record of another type stays a candidate.
    let mut other = of_set("Base", "accepted");
    other.key = "series".into();
    let plan = planned(vec![other], &[]);
    assert_eq!(plan.aliases[0].id, None);
    assert_eq!(
        (&plan.proposals[0].0.review[..], plan.proposals[0].1),
        ("pending", false)
    );
}

#[test]
fn a_name_that_was_taken_back_in_review_is_withdrawn_once() {
    let rejected = planned(vec![alias("Card", "rejected")], &[]).aliases;
    let hash = &rejected[0].hash;
    let plan = planned(vec![rejected[0].clone(), rejected[0].clone()], &[hash]);
    let words = "Alias candidate was rejected in review; retracting the promoted alias fact.";
    assert_eq!(plan.retractions, [(hash.clone(), words)]);
    assert_eq!(plan.proposals, []);
}

#[test]
fn the_strongest_source_has_the_official_name() {
    let of = |category: &str| Alias {
        category: category.into(),
        ..alias("Card", "accepted")
    };
    let of = [
        of("provider-same-id-localized-endpoint"),
        of(OFFICIAL[1]),
        of("fan-site"),
    ];
    let facts = |aliases: Vec<Alias>| {
        let plan = planned(aliases, &[]);
        let facts = plan.proposals.iter().map(|(_, is_fact)| *is_fact);
        facts.collect::<Vec<_>>()
    };
    assert_eq!(facts(of.to_vec()), [false, true, false]);
    assert_eq!(facts(of[2..].to_vec()), [true]);
    // Without one that counts, none of several does.
    let other = Alias {
        category: "wiki".into(),
        ..of[2].clone()
    };
    assert_eq!(facts(vec![of[2].clone(), other]), [false, false]);
}

#[test]
fn names_are_proposed_and_accepted_once() {
    let mut world = World {
        aliases: vec![alias("Card", "pending")],
        ..World::default()
    };
    promoted(&mut world).unwrap();
    let stream = stream(&world);
    assert_eq!(world.kinds(&stream), ["proposed"]);
    let proposed = &world.streams[&stream][0].payload;
    assert_eq!(proposed["target"]["targetId"], "cat_1");
    assert_eq!(proposed["reviewStatus"], "pending");
    // Somebody accepted it since.
    world.aliases[0].review = "accepted".into();
    for _ in 0..2 {
        promoted(&mut world).unwrap();
        assert_eq!(world.kinds(&stream), ["proposed", "accepted"]);
    }
    // One that was accepted before it was proposed is a fact from the first.
    let mut other = world.clone();
    other.streams.clear();
    promoted(&mut other).unwrap();
    assert_eq!(other.kinds(&stream), ["proposed"]);
    assert_eq!(
        other.streams[&stream][0].payload["reviewStatus"],
        "accepted"
    );
    // One with other evidence has to be looked at again.
    world.aliases[0].evidence = json!({ "a": 1 });
    promoted(&mut world).unwrap();
    assert_eq!(world.kinds(&stream), ["proposed", "accepted", "proposed"]);
    assert_eq!(world.streams[&stream][2].payload["reviewStatus"], "pending");
}

#[test]
fn a_name_is_revoked_if_it_was_a_fact() {
    let mut world = World {
        aliases: vec![alias("Card", "accepted")],
        ..World::default()
    };
    promoted(&mut world).unwrap();
    let stream = stream(&world);
    let hash = stream[STREAM.len()..].to_owned();
    world.aliases[0].review = "revoked".into();
    world.published = vec![("cat_1", hash)];
    promoted(&mut world).unwrap();
    assert_eq!(world.kinds(&stream), ["proposed", "revoked"]);
    promoted(&mut world).unwrap();
    assert_eq!(world.streams[&stream].len(), 2);
    world.streams.get_mut(&stream).unwrap().truncate(1);
    world.streams.get_mut(&stream).unwrap()[0].payload["reviewStatus"] = "pending".into();
    let words = "Only accepted or auto-accepted aliases can be revoked; alias is 'pending'.";
    assert_eq!(promoted(&mut world).unwrap_err().words, words);
}

#[test]
fn a_candidate_keeps_the_target_that_was_found_before() {
    let mut other = of_set("Base", "pending");
    other.key = "series".into();
    let mut world = World {
        aliases: vec![alias("Card", "pending"), other],
        known: Some("ref_old".into()),
        ..World::default()
    };
    promoted(&mut world).unwrap();
    let ids: Vec<_> = world.kept.iter().map(|(of, _)| of.id.as_deref()).collect();
    assert_eq!(ids, [Some("cat_1"), Some("ref_old")]);
    for (alias, before) in &world.kept {
        assert_ne!(&alias.hash, before);
        assert_eq!(alias.hashed(None), *before);
    }
}

#[test]
fn a_name_someone_else_writes_too_ends_the_try() {
    let mut world = World {
        aliases: vec![alias("Card", "pending")],
        ..World::default()
    };
    let hash = planned(world.aliases.clone(), &[]).aliases[0].hash.clone();
    let entry = Entry {
        kind: "catalog.alias.rejected".into(),
        payload: json!({ "reviewStatus": "rejected" }),
        corrects: None,
        at: None,
    };
    world.others = vec![Some((format!("{STREAM}{hash}"), entry))];
    assert_eq!(promoted(&mut world).unwrap_err().words, MOVED);
}

#[test]
fn of_the_same_name_of_several_cards_the_last_is_kept() {
    let of = |observation: &str, text: &str| {
        let alias = Alias {
            observation: Some(observation.into()),
            ..of_set(text, "pending")
        };
        alias.built().unwrap()
    };
    let found = vec![of("o1", "Base"), of("o1", "Card"), of("o2", "base")];
    let before = found[0].hashed(None);
    let told = |kept: Vec<(Alias, String)>| {
        let told = kept.into_iter().map(|(alias, hash)| {
            assert_eq!(hash, alias.hashed(None));
            assert_eq!(alias.hash, alias.hashed(alias.id.as_deref()));
            (alias.observation.unwrap(), alias.text, alias.id)
        });
        told.collect::<Vec<_>>()
    };
    let row = |observation: &str, text: &str, id: Option<&str>| {
        (
            observation.to_owned(),
            text.to_owned(),
            id.map(str::to_owned),
        )
    };
    let last = [row("o2", "base", None), row("o1", "Card", None)];
    assert_eq!(told(kept(found.clone(), &HashMap::new()).unwrap()), last);
    // One with a target is a row of its own.
    let targets = HashMap::from([(("o1".to_owned(), before), "ref_1".to_owned())]);
    let both = [
        row("o1", "Base", Some("ref_1")),
        row("o1", "Card", None),
        row("o2", "base", None),
    ];
    assert_eq!(told(kept(found, &targets).unwrap()), both);
}
