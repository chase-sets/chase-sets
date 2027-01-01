use super::*;
use chase_sets_projection_runner::js;
use serde_json::json;

fn plan(unit: &str, values: &[(&'static str, &str)]) -> Result<Plan, String> {
    let values = values.iter().map(|(name, of)| (*name, (*of).to_owned()));
    Plan::read(unit, &values.collect())
}

#[test]
fn a_set_goes_by_its_name_before_its_code() {
    let named = [("setCode", "SDY"), ("setName", " Starter Deck ")];
    let name = || "Starter Deck".to_owned();
    assert_eq!(plan(SETS, &named), Ok(Plan::Reference(name())));
    assert_eq!(plan(CARDS, &named), Ok(Plan::Named(name())));
    assert_eq!(
        plan(CARDS, &[("setCode", "SDY")]),
        Ok(Plan::Coded("SDY".into()))
    );
    assert_eq!(
        plan(CARDS, &[("cardId", "46986414")]),
        Ok(Plan::Card("46986414".into()))
    );
    let words = "YGOPRODeck set import planning requires setName or setCode.";
    assert_eq!(plan(SETS, &[("cardId", "1")]), Err(words.into()));
    let words = "YGOPRODeck card import planning requires setName, setCode, cardId, or cardName.";
    assert_eq!(plan(CARDS, &[("productId", "1")]), Err(words.into()));
    let words = "YGOPRODeck adapter does not support Catalog integration unit 'a:b:c'.";
    assert_eq!(plan("a:b:c", &[]), Err(words.into()));
    assert_eq!(
        cards_url("cardset", "Yugi's Deck: A*b~\u{e9}"),
        "https://db.ygoprodeck.com/api/v7/cardinfo.php?cardset=Yugi%27s+Deck%3A+A*b%7E%C3%A9"
    );
}

#[test]
fn a_list_of_sets_is_looked_through() {
    let sets = json!([
        { "set_name": "SDY", "set_code": "X" }, { "set_name": "Starter", "set_code": "sdy" },
        { "set_name": "Other", "set_code": "ot" },
    ])
    .to_string();
    let of = |wanted| {
        found(&sets, wanted)
            .unwrap()
            .map(|set| set["set_code"].clone())
    };
    assert_eq!(of("sdy"), Some("X".into()));
    assert_eq!(of("OT"), Some("ot".into()));
    assert_eq!(of("none"), None);
    let words = "YGOPRODeck request failed: No.";
    assert_eq!(found(r#"{"error":"No."}"#, "a"), Err(words.into()));
    for body in ["<html>", "[null]", "{}", "5"] {
        assert_eq!(found(body, "a"), Err(UNREADABLE.into()), "{body}");
    }
}

#[test]
fn a_page_says_its_cards_and_where_the_next_ones_are() {
    let of = |body: &str| page(body).map(|(cards, next)| (cards.len(), next));
    assert_eq!(
        of(r#"{"data":[1,2],"meta":{"next_page":"u"}}"#),
        Ok((2, Some("u".into())))
    );
    for body in [
        "{}",
        r#"{"data":null,"meta":null,"error":5}"#,
        r#"{"data":[],"meta":{"next_page":""}}"#,
    ] {
        assert_eq!(of(body), Ok((0, None)), "{body}");
    }
    let words = "YGOPRODeck request failed: No.";
    assert_eq!(of(r#"{"error":"No.","data":[1]}"#), Err(words.into()));
    for body in ["", "null", r#"{"data":{}}"#, r#"{"meta":{"next_page":5}}"#] {
        assert_eq!(of(body), Err(UNREADABLE.into()), "{body}");
    }
}

fn read(card: Value) -> Result<Card, String> {
    Card::read(&serde_json::value::to_raw_value(&card).unwrap())
}

#[test]
fn a_rarity_is_none_where_it_is_a_note() {
    let of = |text: &str| rarity(Some(&text.into()));
    for note in [
        " ",
        "12",
        "New",
        "new artwork",
        "Reprint",
        "FORCE-SMW",
        "Debut",
        "Oceania debut",
        "2002-debut",
    ] {
        assert_eq!(of(note), None, "{note}");
    }
    for (text, told) in [
        (" Ultra Rare ", "Ultra Rare"),
        ("predebut", "predebut"),
        ("a\ndebut", "a\ndebut"),
        ("Short Print", "Common"),
        ("CR", "Collector's Rare"),
        ("Starfoil", "Starfoil Rare"),
        ("Newer", "Newer"),
    ] {
        assert_eq!(of(text).as_deref(), Some(told));
    }
}

#[test]
fn a_card_is_recorded_once_for_each_print() {
    let print = |set: &str, code: &str, rarity: &str| json!({ "set_name": set, "set_code": code, "set_rarity": rarity, "set_price": "1", "x": 0 });
    let card = json!({
        "id": 5, "card_sets": [
            print("A", "A-1", "New"), print("a ", "a-1", "Rare"), print("A", "A-1", "rare"), print("A", "A-1", "Short Print"),
            print("B", "B-1", "Reprint"), print("B", "B-1", "7"),
        ],
        "card_prices": [], "card_images": [{ "image_url": "u" }, { "image_url": " u " }],
    });
    let card = read(card).unwrap();
    let told = |set: &str| {
        let payloads = card.in_set(set, "at").unwrap();
        payloads
            .iter()
            .map(|one| js::stringify(&one["selectedPrint"]))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        told(" A"),
        [
            r#"{"set_name":"a ","set_code":"a-1","x":0,"set_rarity":"Rare"}"#,
            r#"{"set_name":"A","set_code":"A-1","x":0,"set_rarity":"Common"}"#,
        ]
    );
    assert_eq!(told("b"), [r#"{"set_name":"B","set_code":"B-1","x":0}"#]);
    assert!(told("c").is_empty());
    let alone = card.alone("at").unwrap();
    let members: Vec<_> = alone.as_object().unwrap().keys().collect();
    assert_eq!(
        members,
        ["kind", "card", "selectedPrint", "imageUrls", "sourceUrl"]
    );
    assert_eq!(alone["imageUrls"], json!(["u"]));
    let kept: Vec<_> = alone["card"].as_object().unwrap().keys().collect();
    assert_eq!(kept, ["id", "card_images", "card_sets"]);
    assert_eq!(
        alone["card"]["card_sets"][0],
        json!({ "set_name": "A", "set_code": "A-1", "set_rarity": "New", "x": 0 })
    );
}

#[test]
fn a_print_of_a_card_with_several_pictures_has_the_scan_listed_for_it() {
    let pictures = |card: Value| {
        let mut card = card;
        card["id"] = 1.into();
        let card = read(card).unwrap();
        let told = card.in_set("Starter", "at").unwrap();
        let urls = told.iter().map(|one| one["imageUrls"][0].as_str());
        urls.map(|url| url.map(str::to_owned)).collect::<Vec<_>>()
    };
    let print = |code: &str, rarity: &str| json!({ "set_name": "Starter", "set_code": code, "set_rarity": rarity });
    let prints = json!([
        print(" SDY-006 ", " Ultra Rare "),
        print("SDY-006", "Common"),
        print("SDY-999", "Ultra Rare"),
        print("SDY-006", "New"),
        { "set_name": "Starter", "set_rarity": "Ultra Rare" },
    ]);
    let card = |name: &str, images: Value| json!({ "name": name, "card_sets": prints, "card_images": images });
    let scan = Some("https://ms.yugipedia.com//8/84/DarkMagician-SDY-NA-UR-1E.png".to_owned());
    let listed = vec![scan, None, None, None];
    for images in [
        json!([{ "image_url": "a" }, { "image_url": "b" }]),
        json!([{ "image_url": "a" }, {}]),
    ] {
        assert_eq!(pictures(card(" Dark Magician ", images)), listed);
    }
    let two = json!([{ "image_url": "a" }, { "image_url": "b" }]);
    assert_eq!(pictures(card("Vorse Raider", two)), vec![None; 4]);
    let one = json!([{ "image_url": "a" }, { "image_url": " a" }]);
    assert_eq!(
        pictures(card("Dark Magician", one)),
        vec![Some("a".to_owned()); 4]
    );
    for none in [json!([]), json!([{}, {}])] {
        assert_eq!(pictures(card("Dark Magician", none)), vec![None; 4]);
    }
}

#[test]
fn a_card_without_prints_or_with_several_pictures_says_so() {
    let pictures = |images: Value| {
        let card = read(json!({ "id": "1", "card_sets": null, "card_images": images })).unwrap();
        js::stringify(&card.alone("at").unwrap())
    };
    assert_eq!(
        pictures(Value::Null),
        r#"{"kind":"single-card","card":{"id":"1","card_images":null},"selectedPrint":null,"sourceUrl":"at"}"#
    );
    for images in [
        json!([{ "image_url": "a" }, { "image_url": "b" }]),
        json!([{ "image_url": "a" }, {}]),
        json!([{}]),
    ] {
        assert!(!pictures(images).contains("imageUrls"));
    }
    let nameless = read(json!({ "card_sets": [{ "set_name": "A" }] })).unwrap();
    let words = "YGOPRODeck card payload is missing id.";
    assert_eq!(nameless.in_set("a", "at"), Err(words.into()));
    assert_eq!(nameless.in_set("b", "at"), Ok(Vec::new()));
    for wrong in [
        json!(5),
        json!({ "card_sets": [null] }),
        json!({ "card_sets": {} }),
        json!({ "card_images": [1] }),
    ] {
        assert_eq!(read(wrong).err(), Some(UNREADABLE.into()));
    }
}
