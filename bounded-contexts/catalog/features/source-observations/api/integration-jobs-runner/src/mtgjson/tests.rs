use super::*;

#[test]
fn a_set_is_asked_for_by_its_code_or_else_its_name() {
    let of = |unit: &str, values: &[(&'static str, &str)]| {
        let values = values.iter().map(|(name, of)| (*name, (*of).to_owned()));
        Plan::read(unit, &values.collect::<BTreeMap<_, _>>())
    };
    let plan = of(CARDS, &[("setName", "Time Spiral"), ("setCode", " tsp ")]).unwrap();
    assert_eq!(plan.url(), "https://mtgjson.com/api/v5/TSP.json");
    assert_eq!((plan.code.as_str(), plan.has_cards), ("tsp", true));
    let plan = of(SETS, &[("setName", "LEA")]).unwrap();
    assert_eq!((plan.code.as_str(), plan.has_cards), ("LEA", false));
    let words = "MTGJSON import planning requires setCode.";
    for values in [[("cardId", "1")], [("setCode", " ")]] {
        assert_eq!(of(CARDS, &values), Err(words.into()));
    }
    let words = "MTGJSON adapter does not support Catalog integration unit 'a:b:c'.";
    assert_eq!(of("a:b:c", &[]), Err(words.into()));
}

#[test]
fn a_year_of_world_championship_decks_is_imported_as_a_set_and_not_as_cards() {
    let of = |unit, code: &str| Plan::read(unit, &BTreeMap::from([("setName", code.to_owned())]));
    let words = "MTGJSON keeps World Championship Decks 1997 (wc97) in one set, but here each deck is a set of its own. Import its decks from Scryfall: wc97-js, wc97-jk, wc97-pm, wc97-sg.";
    for code in ["WC97", " wc97 ", "WC97-JK"] {
        assert_eq!(of(CARDS, code), Err(words.into()), "{code}");
    }
    // Nor are they where the file of another set turns out to be a year's.
    let body = r#"{"data":{"code":"WC97","cards":[{"uuid":"u1"}]}}"#;
    assert_eq!(File::read(&plan(), body).err(), Some(words.into()));
    let set = of(SETS, "WC97").unwrap();
    assert!(File::read(&set, body).is_ok());
}

fn plan() -> Plan {
    Plan {
        code: "tsp".into(),
        has_cards: true,
    }
}

#[test]
fn a_record_keeps_what_identifies_its_set_and_the_card_as_it_was_sent() {
    let body = r#"{"data":{"tokens":[{"name":"\ud83d"}],"type":"expansion","name":null,"code":"TSP","cards":[
        {"uuid":"u1","finishes":["foil","etched","nonfoil"],"2":0,"1":0},{"uuid":"u2","finishes":["foil"]},7]},"meta":null}"#;
    let file = File::read(&plan(), body).unwrap();
    let url = r#""sourceUrl":"https://mtgjson.com/api/v5/TSP.json""#;
    let set = r#""meta":{},"set":{"code":"TSP","name":null,"type":"expansion"}"#;
    assert_eq!(
        js::stringify(&file.reference()),
        format!(r#"{{"kind":"set-reference",{set},{url}}}"#)
    );
    let records = file.cards.iter().map(|card| {
        let payloads = file.payloads(card).unwrap();
        payloads.iter().map(js::stringify).collect::<Vec<_>>()
    });
    let records: Vec<_> = records.collect();
    let record = |card: &str, finish: &str| {
        format!(r#"{{"kind":"single-card",{set},"card":{card}{finish},{url}}}"#)
    };
    let foil = r#","finish":{"key":"foil","variant":"Foil"}"#;
    let etched = r#","finish":{"key":"etched","variant":"Etched Foil"}"#;
    let first = r#"{"1":0,"2":0,"uuid":"u1","finishes":["foil","etched","nonfoil"]}"#;
    assert_eq!(
        records,
        [
            vec![
                record(first, ""),
                record(first, foil),
                record(first, etched)
            ],
            vec![record(r#"{"uuid":"u2","finishes":["foil"]}"#, foil)],
            vec![record("7", "")],
        ]
    );
}

#[test]
fn a_file_that_is_none_says_so() {
    let of = |body: &str| File::read(&plan(), body).map(|file| file.cards.len());
    let none = "MTGJSON set 'tsp' response did not include data.";
    for body in [
        "null",
        "[]",
        "{}",
        r#"{"data":null}"#,
        r#"{"data":0}"#,
        r#"{"data":""}"#,
    ] {
        assert_eq!(of(body), Err(none.into()), "{body}");
    }
    let wrong = "MTGJSON set 'tsp' cannot be read.";
    for body in [
        "",
        "<html>",
        r#"{"data":{}"#,
        r#"{"data":{"cards":{}}}"#,
        r#"{"data":{"name":"\ud83d"}}"#,
    ] {
        assert_eq!(of(body), Err(wrong.into()), "{body}");
    }
    for body in [
        r#"{"data":[1]}"#,
        r#"{"data":"x"}"#,
        r#"{"data":{"cards":null}}"#,
    ] {
        assert_eq!(of(body), Ok(0), "{body}");
    }
    let file = File::read(&plan(), r#"{"data":{"cards":[null]}}"#).unwrap();
    let refused = file.payloads(file.cards[0]);
    assert_eq!(refused, Err("MTGJSON card payload cannot be read.".into()));
}

#[test]
fn finishes_are_read_from_a_list_or_a_text() {
    let keys = |listed: Value| {
        let finishes = finishes(Some(&listed))?.into_iter();
        Some(finishes.map(|of| of.map(|of| of.key)).collect::<Vec<_>>())
    };
    for listed in [
        json!(null),
        json!([]),
        json!(""),
        json!([5, null]),
        json!("Foil"),
    ] {
        assert_eq!(keys(listed), Some(vec![None]));
    }
    assert_eq!(keys(json!([5, "foil"])), Some(vec![Some("foil")]));
    assert_eq!(keys(json!("etched")), Some(vec![Some("etched")]));
    // A foil stands in this text too.
    assert_eq!(keys(json!("nonfoil")), Some(vec![None, Some("foil")]));
    for unread in [json!(5), json!(false), json!({ "foil": true })] {
        assert_eq!(keys(unread), None);
    }
}
