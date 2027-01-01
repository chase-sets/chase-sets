use super::*;

fn plan(unit: &str, code: &str) -> Plan {
    Plan::read(unit, &BTreeMap::from([("setCode", code.to_owned())])).unwrap()
}

fn read(code: &str, body: &Value) -> Result<(Value, usize), String> {
    let (plan, body) = (plan(SETS, code), body.to_string());
    let file = plan.file(&body)?;
    Ok((file.reference(), file.cards.len()))
}

#[test]
fn a_numbered_set_has_a_file_of_its_own() {
    let of = |code| plan(CARDS, code).url().replace(HOST, "");
    assert_eq!(of(" 1 "), "sets/setdata.1.json");
    assert_eq!(of("q12"), "sets/setdata.Q12.json");
    for code in ["P1", "Q", "D23", "The First Chapter"] {
        assert_eq!(of(code), "allCards.json", "{code}");
    }
    let words = "LorcanaJSON import planning requires setCode.";
    assert_eq!(Plan::read(CARDS, &BTreeMap::new()), Err(words.into()));
    let words = "LorcanaJSON adapter does not support Catalog integration unit 'a:b:c'.";
    assert_eq!(Plan::read("a:b:c", &BTreeMap::new()), Err(words.into()));
}

#[test]
fn a_set_leaves_out_its_promo_cards_and_counts_them() {
    let cards =
        json!([{ "id": 1 }, { "id": 2, "promoGrouping": "P1" }, { "promoGrouping": " " }, 5]);
    let file = json!({
        "metadata": { "formatVersion": "2.3", "generatedOn": "2026-10-01" },
        "code": "1", "name": "The First", "releaseDate": "2023-08-18", "cards": cards,
    });
    let (set, count) = read("1", &file).unwrap();
    assert_eq!((set["cardCount"].as_u64(), count), (Some(4), 3));
    assert_eq!(set["sourceUpdatedAt"], "2026-10-01");
    assert_eq!(set["releaseYear"], "2023");
    let (set, count) = read("q1", &json!({ "name": "Quest", "releaseDate": "2024" })).unwrap();
    assert_eq!((&set["cardCount"], count), (&Value::Null, 0));
    assert_eq!(
        (&set["setCode"], &set["sourceUpdatedAt"]),
        (&json!("Q1"), &json!("2024"))
    );
    let words = "LorcanaJSON set payload did not include a name.";
    assert_eq!(read("1", &json!({ "cards": [] })), Err(words.into()));
    for body in [json!([1]), json!(null), json!({ "name": "a", "cards": {} })] {
        let words = "LorcanaJSON set '1' cannot be read.";
        assert_eq!(read("1", &body), Err(words.into()), "{body}");
    }
    let words = "LorcanaJSON set '1' cannot be read.";
    let body = json!({ "name": "a", "cards": [null] });
    assert_eq!(read("1", &body), Err(words.into()));
}

#[test]
fn a_promo_grouping_is_found_among_all_cards() {
    let cards = json!([{ "promoGrouping": "p1 " }, { "id": 2 }, { "promoGrouping": "P2" }]);
    let file = |sets: Value| json!({ "sets": sets, "cards": cards });
    let sets = json!({ "1": { "name": "The First" }, "x": { "code": "2" } });
    let (set, count) = read("p1", &file(sets.clone())).unwrap();
    assert_eq!((set["cardCount"].as_u64(), count), (Some(1), 1));
    assert_eq!(
        (&set["setName"], &set["releaseDate"]),
        (&json!("P1"), &Value::Null)
    );
    assert!(read("P2", &file(Value::Null)).is_ok());
    let words = "LorcanaJSON allCards.json did not include promo grouping 'THE FIRST'.";
    assert_eq!(read("The First", &file(sets)), Err(words.into()));
    for sets in [
        json!({ "P1": {} }),
        json!({ "a": { "code": "p1" } }),
        json!({ "p1": { "code": " " } }),
    ] {
        let words = "LorcanaJSON promo grouping 'P1' collides with a set code.";
        assert_eq!(read("p1", &file(sets)), Err(words.into()));
    }
}

#[test]
fn a_card_is_recorded_in_each_finish() {
    let of = |foils: Value| {
        let found = finishes(Some(&foils))?;
        let found = found.iter().map(|finish| (finish.key, finish.variant));
        Some(found.collect::<Vec<_>>())
    };
    let (plain, foil) = (Some("Nonfoil"), Some("Foil"));
    assert_eq!(of(Value::Null), Some(vec![(None, None)]));
    assert_eq!(of(json!([])), Some(vec![(None, None)]));
    assert_eq!(of(json!(["None"])), Some(vec![(None, plain)]));
    assert_eq!(of(json!(["Silver", "Magma"])), Some(vec![(None, foil)]));
    let both = Some(vec![(None, plain), (Some("foil"), foil)]);
    assert_eq!(of(json!(["Silver", "None"])), both);
    assert_eq!(of("None".into()), None);

    let plan = plan(CARDS, "1");
    let card = json!({
        "id": 7, "simpleName": "elsa", "number": 41, "foilTypes": ["None", "Silver"], "type": "Character",
        "images": { "full": "a", "thumbnail": "b", "fullFoil": "c" }, "externalLinks": { "tcgPlayerId": 9 },
    });
    let body = json!({ "name": "The First", "cards": [card] }).to_string();
    let file = plan.file(&body).unwrap();
    let payloads = file.payloads(file.cards[0]).unwrap();
    let said = payloads.iter().map(|payload| {
        let sold = &payload["externalCatalogItemReferences"][0]["externalKey"];
        json!([
            payload["observationId"],
            payload["externalKey"],
            sold,
            payload["imageUrls"]
        ])
    });
    let wanted = [
        json!(["lorcanajson_card_en_7", "card:7", "product:9", ["a", "b"]]),
        json!([
            "lorcanajson_card_en_7_foil",
            "card:7:foil",
            "product:9:foil",
            ["c"]
        ]),
    ];
    assert_eq!(said.collect::<Vec<_>>(), wanted);
}
