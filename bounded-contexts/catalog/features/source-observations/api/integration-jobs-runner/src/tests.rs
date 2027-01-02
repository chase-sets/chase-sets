mod jobs;
mod runs;
mod text;

use crate::scryfall::{self, CARDS, PICTURES, Plan};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[test]
fn a_set_is_asked_for_by_its_code_and_a_card_by_its_id() {
    let of = |values: &[(&'static str, &str)]| {
        let values = values
            .iter()
            .map(|(name, value)| (*name, (*value).to_owned()));
        Plan::read(CARDS, &values.collect::<BTreeMap<_, _>>())
    };
    let set = of(&[("setCode", " tsp ")]).unwrap();
    assert_eq!(
        set.url(),
        "https://api.scryfall.com/cards/search?q=set%3Atsp&unique=prints"
    );
    assert_eq!(set.place(2), "/cards/search page 2");
    let card = of(&[("cardId", "c1")]).unwrap();
    assert_eq!(
        (card.url().as_str(), card.place(1).as_str()),
        ("https://api.scryfall.com/cards/c1", "/cards/:id")
    );
    let words = "Scryfall import planning requires setCode, cardId, or exactName.";
    assert_eq!(
        of(&[("productId", "1"), ("setCode", " ")]),
        Err(words.into())
    );
    let words = "Scryfall adapter does not support Catalog integration unit 'a:b:c'.";
    assert_eq!(Plan::read("a:b:c", &BTreeMap::new()), Err(words.into()));
}

#[test]
fn a_page_says_its_cards_and_where_the_next_ones_are() {
    let of = |body: &str| {
        let (cards, next) = Plan::Set("tsp".into()).cards(body)?;
        Some((
            cards
                .iter()
                .map(|card| card.get().to_owned())
                .collect::<Vec<_>>()
                .join("|"),
            next,
        ))
    };
    let next = "https://api.scryfall.com/cards/search?page=2";
    let page = json!({ "data": [{ "id": 1 }, 2], "has_more": true, "next_page": next }).to_string();
    assert_eq!(of(&page), Some((r#"{"id":1}|2"#.into(), Some(next.into()))));
    let last = page.replace("true", "false");
    assert_eq!(of(&last).unwrap().1, None);
    assert_eq!(of("{}"), Some((String::new(), None)));
    for wrong in ["", "[]", "<html>", r#"{"data":5}"#, r#"{"data":[}"#] {
        assert_eq!(of(wrong), None, "{wrong}");
    }
}

fn payloads(unit: &str, card: Value) -> Result<Vec<String>, String> {
    asked(&Plan::Set("tsp".into()), unit, card)
}

fn asked(plan: &Plan, unit: &str, card: Value) -> Result<Vec<String>, String> {
    let text = card.to_string();
    let card = serde_json::from_str(&text).unwrap();
    let payloads = scryfall::payloads(plan, unit, card)?;
    Ok(payloads.iter().map(js::stringify).collect())
}

#[test]
fn a_world_championship_deck_is_a_set_of_its_own() {
    let plan = |member: &'static str, value: &str| {
        Plan::read(CARDS, &BTreeMap::from([(member, value.to_owned())]))
    };
    let deck = plan("setCode", "WC97-JK").unwrap();
    assert_eq!(
        (deck.url().as_str(), deck.place(2).as_str()),
        (
            "https://api.scryfall.com/cards/search?q=set%3Awc97&unique=prints",
            "/cards/search page 2"
        )
    );
    let whole = plan("setName", "wc97").unwrap_err();
    assert!(whole.contains("one deck at a time"), "{whole}");
    for expression in ["\"wc97\"", "wc97,ptc"] {
        let refused = plan("setName", expression).unwrap_err();
        assert!(refused.contains("is not a Scryfall set code"), "{refused}");
    }

    let sent = |set: &str, number: &str| {
        json!({
            "id": "c1", "set": set, "set_id": "u1", "set_name": "World Championship Decks 1997",
            "collector_number": number, "tcgplayer_id": 5,
        })
    };
    let of = |plan: &Plan, number: &str| asked(plan, CARDS, sent("wc97", number));
    let name = "World Championship Decks 1997: Janosch K\u{fc}hn, Red-White-Blue Speed Control";
    for number in ["jk352", "jk122sb"] {
        let own = format!(
            r#"{{"kind":"single-card","card":{{"id":"c1","set":"wc97-jk","set_id":"wc97-jk","set_name":"{name}","collector_number":"{number}","tcgplayer_id":5}}}}"#
        );
        assert_eq!(of(&deck, number), Ok(vec![own.clone()]));
        // By its id alone it is from its deck too.
        assert_eq!(of(&Plan::Card("c1".into()), number), Ok(vec![own]));
    }
    for number in ["js122sb", "jk0a", "jk0b", "00", "0"] {
        assert_eq!(of(&deck, number), Ok(Vec::new()), "{number}");
    }
    // A year that comes with another set is not recorded at all.
    let answer = |sets: [&str; 2]| {
        let cards = sets.map(|set| sent(set, "jk352").to_string());
        let cards = cards.map(|card| serde_json::value::RawValue::from_string(card).unwrap());
        Plan::Set("tsp".into()).refused(&cards)
    };
    assert_eq!(answer(["tsp", "wc97"]), Some(whole));
    assert_eq!(answer(["tsp", "plst"]), None);
    let bio = of(&Plan::Card("c1".into()), "jk0a").unwrap_err();
    assert!(bio.contains("is not imported"), "{bio}");
    let other = asked(&Plan::Card("c1".into()), CARDS, sent("tsp", "jk352")).unwrap();
    assert!(other[0].contains(r#""set":"tsp","set_id":"u1""#));
}

#[test]
fn a_card_is_recorded_once_for_each_finish() {
    let of = |finishes: Value| {
        let card = json!({
            "id": "c1", "tcgplayer_id": 5, "prices": {}, "tcgplayer_etched_id": 7, "finishes": finishes, "z": 1,
        });
        payloads(CARDS, card).unwrap()
    };
    let whole = |finishes: &str| {
        format!(
            r#"{{"kind":"single-card","card":{{"id":"c1","tcgplayer_id":5,"tcgplayer_etched_id":7,"finishes":{finishes},"z":1}}}}"#
        )
    };
    let foil = |finishes: &str, id: u8, finish: &str| {
        format!(
            r#"{{"kind":"single-card","card":{{"id":"c1","finishes":{finishes},"z":1,"tcgplayer_id":{id}}},"finish":{{{finish}}}}}"#
        )
    };
    let (only, beside) = (
        r#""key":"foil","variant":"Foil""#,
        r#""key":"foil","variant":"Foil","tcgplayerPrinting":"foil""#,
    );
    let etched = r#""key":"etched","variant":"Etched Foil""#;
    for plain in [r#"["nonfoil"]"#, r#"["glossy"]"#, "null"] {
        assert_eq!(of(serde_json::from_str(plain).unwrap()), [whole(plain)]);
    }
    let all = r#"["etched","foil","nonfoil"]"#;
    assert_eq!(
        of(serde_json::from_str(all).unwrap()),
        [whole(all), foil(all, 5, beside), foil(all, 7, etched)]
    );
    assert_eq!(of(json!(["foil"])), [foil(r#"["foil"]"#, 5, only)]);

    // An etched card without a product of its own has the card's, if that is its only finish.
    let of = |finishes: Value| {
        payloads(CARDS, json!({ "id": "c1", "tcgplayer_id": 5, "tcgplayer_etched_id": null, "finishes": finishes })).unwrap()
    };
    assert!(of(json!(["etched"]))[0].contains(r#""tcgplayer_id":5"#));
    assert!(!of(json!(["foil", "etched"]))[1].contains("tcgplayer_id"));
}

#[test]
fn a_printed_name_that_nobody_can_read_is_set_aside() {
    let of = |lang: Value, name: Value| {
        let card = json!({ "id": "c1", "printed_name": name, "lang": lang, "z": 1 });
        payloads(CARDS, card).unwrap().remove(0)
    };
    let kept = |lang: &str, name: &str| {
        let card = format!(r#"{{"id":"c1","printed_name":{name},"lang":{lang},"z":1}}"#);
        format!(r#"{{"kind":"single-card","card":{card}}}"#)
    };
    let aside = |lang: &str, name: &str| {
        let card = format!(r#"{{"id":"c1","lang":{lang},"z":1,"unreadable_printed_name":{name}}}"#);
        format!(r#"{{"kind":"single-card","card":{card}}}"#)
    };
    for lang in ["en", "ja", "zht", ""] {
        assert_eq!(
            of(lang.into(), "A".into()),
            kept(&format!("{lang:?}"), "\"A\"")
        );
    }
    assert_eq!(of(Value::Null, "A".into()), kept("null", "\"A\""));
    assert_eq!(
        of("ph".into(), "|DEACc.".into()),
        aside("\"ph\"", "\"|DEACc.\"")
    );
    assert_eq!(of("qya".into(), Value::Null), aside("\"qya\"", "null"));
    let nameless = json!({ "id": "c1", "lang": "ph" });
    let nameless = payloads(CARDS, nameless).unwrap().remove(0);
    assert_eq!(
        nameless,
        r#"{"kind":"single-card","card":{"id":"c1","lang":"ph"}}"#
    );
}

#[test]
fn a_two_sided_card_has_its_fronts_picture() {
    let of = |card: Value| payloads(CARDS, card).unwrap().remove(0);
    let said = |card: &str| format!(r#"{{"kind":"single-card","card":{card}}}"#);
    let faces =
        json!([{ "image_uris": { "normal": "front" } }, { "image_uris": { "normal": "back" } }]);
    let sides = r#"[{"image_uris":{"normal":"front"}},{"image_uris":{"normal":"back"}}]"#;
    // Beside its other members, before a name that is set aside.
    let card = json!({ "id": "c", "printed_name": "|A.", "lang": "ph", "card_faces": faces });
    let expected = format!(
        r#"{{"id":"c","lang":"ph","card_faces":{sides},"image_uris":{{"normal":"front"}},"unreadable_printed_name":"|A."}}"#
    );
    assert_eq!(of(card), said(&expected));
    // Its own picture is the card's, and a card that names none keeps its place for it.
    let own = json!({ "id": "c", "image_uris": { "normal": "own" }, "card_faces": faces });
    let expected = format!(r#"{{"id":"c","image_uris":{{"normal":"own"}},"card_faces":{sides}}}"#);
    assert_eq!(of(own), said(&expected));
    let none = json!({ "id": "c", "image_uris": null, "card_faces": faces });
    let expected =
        format!(r#"{{"id":"c","image_uris":{{"normal":"front"}},"card_faces":{sides}}}"#);
    assert_eq!(of(none), said(&expected));
    // Two halves printed on one side say nothing of pictures.
    let halves = json!({ "id": "c", "card_faces": [{ "name": "A" }, { "name": "B" }] });
    let expected = r#"{"id":"c","card_faces":[{"name":"A"},{"name":"B"}]}"#;
    assert_eq!(of(halves), said(expected));

    let card = json!({ "id": "c", "card_faces": [{ "image_uris": { "normal": "front" } }] });
    let record = payloads(PICTURES, card).unwrap().remove(0);
    assert!(record.ends_with(r#""imageUris":{"normal":"front"}}"#));
}

#[test]
fn a_picture_record_says_the_pictures_beside_the_card() {
    let of = |card: Value| payloads(PICTURES, card).unwrap().remove(0);
    let card = json!({ "id": 9, "image_uris": { "normal": "a" } });
    assert_eq!(
        of(card),
        r#"{"kind":"image-evidence","card":{"id":9,"image_uris":{"normal":"a"}},"imageUris":{"normal":"a"}}"#
    );
    assert_eq!(
        of(json!({ "id": "c" })),
        r#"{"kind":"image-evidence","card":{"id":"c"},"imageUris":{}}"#
    );
    for card in [
        json!({}),
        json!({ "id": " " }),
        json!({ "id": null }),
        json!([]),
    ] {
        assert_eq!(
            payloads(CARDS, card),
            Err("Scryfall card payload is missing id.".into())
        );
    }
}
