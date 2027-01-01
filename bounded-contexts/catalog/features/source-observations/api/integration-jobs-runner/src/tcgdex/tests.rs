use super::*;
use crate::{
    job::Scope,
    normalize::{Contract, Observation},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::profile::{Row, Version};

/// As much of the profile as a card is read with.
fn profile() -> Value {
    let rule = |key: &str, sources: &[&str], name: &str, order: i64, pricing: &[&str]| {
        json!({ "variantKey": key, "sourceKeys": sources, "displayName": name, "sortOrder": order,
            "parallelSet": order >= 30, "pricingKeys": pricing })
    };
    let marketplace = |provider: &str, member: &str, record: &str, scope: &str| {
        json!({ "providerKey": provider, "target": "catalog-item-reference",
            "externalKeyPrefix": "product:", "containerKeys": ["thirdParty"], "valueKeys": [member],
            "recordIdKeys": [record], "pricingRootKeys": [provider], "pricingScope": scope,
            "languageCodes": ["en", "ja"] })
    };
    json!({
        "providerKey": "tcgdex",
        "connector": {
            "kind": "tcgdex-json",
            "baseUrl": "https://api.tcgdex.net/v2",
            "highQualityAssetVariant": "high.webp",
            "endpoints": {
                "expansionList": "/{language}/sets",
                "expansionDetail": "/{language}/sets/{expansionId}",
                "productDetail": "/{language}/cards/{cardId}",
                "seriesDetail": "/{language}/series/{seriesId}",
            },
        },
        "normalizedObservationMapping": {
            "variantRules": [
                rule("standard", &["normal", "standard"], "Standard Set", 0,
                    &["normal", "standard", "unlimited"]),
                rule("holofoil", &["holo", "holofoil"], "Standard Set Foil", 10,
                    &["holo", "holofoil", "unlimited-holofoil"]),
                rule("shadowless", &["shadowless"], "Shadowless", 15, &[]),
                rule("1st-edition", &["firstedition", "1st-edition"], "1st Edition", 20,
                    &["1st-edition", "firstEdition", "1st-edition-holofoil"]),
                rule("reverse-holo", &["reverse", "reverseholo"], "Reverse Foil", 30,
                    &["reverse-holofoil", "reverse-holo", "reverse"]),
                rule("poke-ball", &["pokeball", "poke-ball"], "Poke Ball", 40, &[]),
                rule("master-ball", &["masterball", "master-ball"], "Master Ball", 50, &[]),
            ],
            "unknownVariantLabelPrefix": "Unclassified Variant",
        },
        "externalReferenceExtractionRules": { "rules": [
            marketplace("tcgplayer", "tcgplayer", "productId", "by-variant"),
            marketplace("cardmarket", "cardmarket", "idProduct", "card"),
        ] },
    })
}

fn plan() -> Plan {
    let values = [
        ("setId", " SV08.5 "),
        ("seriesId", "sv"),
        ("languageCode", "en"),
    ];
    let values = values.map(|(member, value)| (member, value.to_owned()));
    Plan::read(CARDS, &BTreeMap::from(values), &profile()).unwrap()
}

/// Each variant a card is recorded as, with what it is linked to. The first is marked with a star.
fn read(set: &str, card: &Value) -> Vec<String> {
    let card = variants::corrected(card, set).unwrap();
    let printed = variants::printed(&profile(), &card);
    let references = references::by_variant(&profile(), &card, &printed, "en");
    let told = printed.iter().zip(references).map(|(variant, references)| {
        let keys = references.iter().map(|(of, key)| format!(" {of} {key}"));
        let star = if variant.is_primary { "*" } else { "" };
        format!("{}{star}{}", variant.name, keys.collect::<String>())
    });
    told.collect()
}

fn sold(product: u32, sections: &[&str]) -> Value {
    let sections = sections.iter();
    let sections = sections.map(|of| ((*of).to_owned(), json!({ "productId": product })));
    json!({ "tcgplayer": sections.collect::<Map<_, _>>() })
}

#[test]
fn a_set_and_its_cards_are_asked_for_where_the_profile_says() {
    let plan = plan();
    assert_eq!(plan.set_url(), "https://api.tcgdex.net/v2/en/sets/sv08.5");
    let card = "https://api.tcgdex.net/v2/en/cards/exu-%3F";
    assert_eq!(plan.card_url("exu-?"), card);
    assert!(plan.card_url("exu-?").starts_with(HOST));
    let english = [
        (Entity::Card, "https://api.tcgdex.net/v2/en/cards/S%201-1"),
        (Entity::Set, "https://api.tcgdex.net/v2/en/sets/S%201-1"),
        (
            Entity::Series,
            "https://api.tcgdex.net/v2/en/series/S%201-1",
        ),
    ];
    let japanese = Plan {
        language: "ja".into(),
        ..plan
    };
    for (of, url) in english {
        assert_eq!(japanese.english_url(of, " S 1-1 ").as_deref(), Some(url));
    }

    let refused = |unit: &str, profile: &Value| Plan::read(unit, &BTreeMap::new(), profile);
    let words = "TCGdex expansion import planning requires a setId or expansionId scope value.";
    assert_eq!(refused(CARDS, &profile()), Err(words.into()));
    let words = "TCGdex adapter does not support Catalog integration unit 'other'.";
    assert_eq!(refused("other", &profile()), Err(words.into()));
    let words = "Catalog provider '' does not use the TCGdex JSON connector.";
    assert_eq!(refused(CARDS, &json!({})), Err(words.into()));
}

#[test]
fn the_observations_of_a_card_have_ids_that_can_be_told_beforehand() {
    let plan = plan();
    assert_eq!(
        plan.observation(" SV08.5-001 ", None),
        "tcgdex_en_sv08_5_001"
    );
    let known = plan.known("a-1", &profile());
    assert_eq!(known[4], "tcgdex_en_a_1_reverse_holo");
    let facts = json!({ "variants": { "normal": true, "wPromo": true, "holo": false } });
    let beside = plan.beside("a-1", &facts, &profile());
    assert!(beside.contains(&"tcgdex_en_a_1_w_promo".to_owned()));
    assert!(beside.contains(&"tcgdex_en_a_1_poke_ball".to_owned()));
    assert!(!beside.contains(&"tcgdex_en_a_1_holofoil".to_owned()));
}

#[test]
fn the_prints_of_a_card_are_told_apart() {
    let first = json!(["1st-edition"]);
    let charizard = json!({
        "variants": { "firstEdition": true, "holo": true, "normal": false },
        "variants_detailed": [
            { "type": "holo", "subtype": "unlimited", "thirdParty": { "tcgplayer": 1, "cardmarket": 9 } },
            { "type": "holo", "subtype": "shadowless", "stamp": first, "thirdParty": { "tcgplayer": 2, "cardmarket": 8 } },
            { "type": "holo", "subtype": "shadowless", "thirdParty": { "tcgplayer": 2, "cardmarket": 8 } },
            { "type": "holo", "subtype": "1999-2000-copyright", "thirdParty": {} },
        ],
        "pricing": { "tcgplayer": { "holofoil": { "productId": 1 } }, "cardmarket": { "idProduct": 9 } },
    });
    let prints = [
        "Standard Set Foil* tcgplayer product:1 cardmarket product:9",
        "Shadowless tcgplayer product:2",
        "1st Edition tcgplayer product:2:1st-edition",
    ];
    assert_eq!(read("base1", &charizard), prints);

    // The ordinary print is only a special copy, so none has the card's own key.
    let copied = json!({
        "variants": { "holo": true, "normal": true },
        "variants_detailed": [
            { "type": "holo", "thirdParty": { "tcgplayer": 3 } },
            { "type": "normal", "stamp": ["a-champion"], "thirdParty": { "tcgplayer": 4 } },
        ],
    });
    assert_eq!(
        read("swsh10.5", &copied),
        ["Standard Set Foil tcgplayer product:3"]
    );
    // Nor is a jumbo one.
    let jumbo = json!({
        "variants": { "holo": true },
        "variants_detailed": [{ "type": "holo", "size": "jumbo", "thirdParty": { "tcgplayer": 5 } }],
    });
    assert_eq!(read("sv1", &jumbo), ["Standard Set Foil*"]);
    assert_eq!(read("sv1", &json!({})), ["Standard Set*"]);
    let unknown = json!({ "variants": { "wPromo": true } });
    assert_eq!(read("sv1", &unknown), ["Unclassified Variant - W Promo*"]);
}

#[test]
fn ball_patterns_are_not_the_plain_reverse_foil() {
    let of = |foil: &str| json!({ "type": "reverse", "foil": foil });
    let (poke, master, plain) = (of("pokeball"), of("masterball"), of(""));
    let stamped = json!({ "type": "reverse", "foil": "pokeball", "stamp": ["a-prize"] });
    let jumbo = json!({ "type": " reverse ", "size": "jumbo" });
    let listed = |reverses: &[&Value], pricing: Value| {
        let mut details = vec![json!({ "type": "normal" })];
        details.extend(reverses.iter().copied().cloned());
        let marks = json!({ "normal": true, "reverse": true });
        let card = json!({ "variants": marks, "variants_detailed": details, "pricing": pricing });
        read("SV2a", &card)
            .iter()
            .any(|name| name.starts_with("Reverse Foil"))
    };
    let none = Value::Null;
    assert!(!listed(&[&poke], none.clone()));
    assert!(!listed(&[&poke, &master, &jumbo], none.clone()));
    assert!(!listed(&[&poke], sold(7, &["normal"])));
    assert!(listed(&[], none.clone()));
    assert!(listed(&[&jumbo], none.clone()));
    for other in [&plain, &of("energy"), &stamped] {
        assert!(listed(&[&poke, other], none.clone()), "{other}");
    }
    assert!(listed(&[&poke], sold(7, &["normal", "reverse-holofoil"])));

    // The mark that is left out was the card's own, and no other variant takes its key.
    let alone = json!({ "variants": { "reverse": true }, "variants_detailed": [master] });
    assert_eq!(read("SV2a", &alone), ["Master Ball"]);
}

#[test]
fn the_word_none_is_no_rarity() {
    let rarity = |set: &str, number: Value, about: Value| {
        let card = json!({ "localId": number, "rarity": "None", "set": about, "name": "A" });
        let card = variants::corrected(&card, set).unwrap();
        let members: Vec<_> = card.as_object().unwrap().keys().cloned().collect();
        assert_eq!(
            members.contains(&"rarity".into()),
            !card["rarity"].is_null()
        );
        card["rarity"].as_str().map(str::to_owned)
    };
    let of = |count: Value| json!({ "cardCount": { "official": count } });
    let unmarked = Some("No rarity mark".to_owned());
    for (set, number, count) in [
        ("S12a", json!("048"), 172),
        ("S12a", json!(172), 172),
        ("SV7", json!("095"), 102),
        ("sv7", json!("094"), 102),
    ] {
        assert_eq!(
            rarity(set, number.clone(), of(count.into())),
            unmarked,
            "{set} {number}"
        );
    }
    for (set, number, about) in [
        ("SV8a", json!("207"), of(json!(187))),
        ("xy8", json!("146a"), of(json!(162))),
        ("xy8", json!("+1"), of(json!(162))),
        ("xy8", json!("000"), of(json!(162))),
        ("xy8", json!(1.5), of(json!(162))),
        ("xy8", json!(""), of(json!(162))),
        ("xy8", Value::Null, of(json!(162))),
        ("xy8", json!("1"), of(Value::Null)),
        ("xy8", json!("1"), Value::Null),
        ("SV7", json!("094"), of(json!(102))),
        ("SV8a", json!(187), of(json!(187))),
    ] {
        assert_eq!(rarity(set, number.clone(), about), None, "{set} {number}");
    }
    assert_eq!(
        rarity("svp", json!("207"), of(json!(1))),
        Some("Promo".into())
    );
    let known = json!({ "localId": "1", "rarity": "none" });
    assert_eq!(variants::corrected(&known, "sv1").unwrap(), known);
}

#[test]
fn what_tcgdex_records_wrongly_is_put_right() {
    let ordinary =
        json!({ "firstEdition": false, "holo": false, "normal": true, "reverse": false });
    let filled = json!([{ "type": "normal", "size": "standard", "variantId": "generated" }]);
    let generated = |pricing: Value| json!({ "variants": ordinary, "variants_detailed": filled, "pricing": pricing });
    let prints = [
        "Standard Set Foil* tcgplayer product:7",
        "Reverse Foil tcgplayer product:7:reverse-holofoil",
    ];
    let foils = generated(sold(7, &["holofoil", "reverse-holofoil"]));
    assert_eq!(read("xy4", &foils), prints);
    // Prices by edition say nothing of a finish.
    let editions = generated(sold(7, &["unlimited-holofoil"]));
    assert_eq!(variants::corrected(&editions, "ecard1").unwrap(), editions);
    // Nor do prices that name no product, and this is a common card.
    let mut unsold = generated(json!({ "tcgplayer": { "holofoil": { "lowPrice": 1 } } }));
    (unsold["localId"], unsold["rarity"]) = ("1".into(), "Common".into());
    assert_eq!(variants::corrected(&unsold, "xy4").unwrap(), unsold);

    let promo =
        json!({ "variants": ordinary, "rarity": "Rare", "pricing": sold(8, &["holofoil"]) });
    assert_eq!(
        read("smp", &promo),
        ["Standard Set Foil* tcgplayer product:8"]
    );
    assert_eq!(
        variants::corrected(&promo, "smp").unwrap()["rarity"],
        "Promo"
    );

    let logo = json!({ "variants": ordinary, "variants_detailed": [
        { "type": "normal" }, { "type": "normal", "stamp": ["set-logo"] },
    ] });
    assert_eq!(read("ex13", &logo), ["Standard Set*", "Reverse Foil"]);
    assert_eq!(read("ex5", &logo), ["Standard Set*"]);
    let reverse = json!({ "variants": { "reverse": true } });
    assert_eq!(read("base1", &reverse), ["Standard Set*"]);

    for unread in [
        json!([]),
        json!({ "variants_detailed": 1 }),
        json!({ "variants_detailed": [1] }),
    ] {
        assert_eq!(variants::corrected(&unread, "sv1"), None);
    }
}

#[test]
fn a_card_tcgdex_knows_no_version_of_has_the_finish_it_was_printed_in() {
    const STANDARD: &[&str] = &["Standard Set*"];
    const FOIL: &[&str] = &["Standard Set Foil*"];
    const BOTH: &[&str] = &["Standard Set Foil*", "Reverse Foil"];
    const UNKNOWN: &[&str] = &["Unclassified Variant - Unknown Finish*"];
    let filled = json!([{ "type": "normal", "size": "standard", "variantId": "generated" }]);
    let known = json!([{ "type": "normal", "size": "standard", "variantId": "3takscxpcqodqyjz" }]);
    let card = |number: &str, name: &str, rarity: &str, detailed: &Value| {
        json!({
            "localId": number, "name": name, "rarity": rarity,
            "variants": { "firstEdition": false, "holo": false, "normal": true, "reverse": false },
            "variants_detailed": detailed,
        })
    };
    for (set, number, name, rarity, printed) in [
        ("sma", "SV1", "Scyther", "Shiny rare", FOIL),
        ("sma", "SV87", "Silvally", "Secret Rare", FOIL),
        ("sma", "SV46", "Charizard-GX", "Shiny rare", FOIL),
        ("xyp", "XY01", "Chespin", "Promo", FOIL),
        ("xyp", "XY33", "Regirock", "Promo", STANDARD),
        ("xyp", "XY150a", "Yveltal-EX", "Promo", FOIL),
        ("xyp", "XY176", "Champions Festival", "Promo", UNKNOWN),
        ("bwp", "BW14", "Tepig", "Common", STANDARD),
        ("bwp", "BW77", "Victini", "Common", UNKNOWN),
        ("sm9", "10", "Shaymin \u{25c7}", "Rare", FOIL),
        ("sm9", "133", "Bill's Analysis", "Rare", BOTH),
        ("sm115", "51", "Bill's Analysis", "Rare", STANDARD),
        ("sm9", "172", "Misty's Favor", "Ultra Rare", FOIL),
        ("sm9", "54", "Nidoran", "Common", STANDARD),
        ("sm9", "127", "Farfetch'd", "Uncommon", STANDARD),
        ("xy12", "109", "Exeggutor", "Secret Rare", STANDARD),
        ("xy4", "24a", "M Manectric-EX", "Rare", FOIL),
        ("xy10", "105a", "N", "Ultra Rare", UNKNOWN),
        ("xy6", "92a", "Trainers' Mail", "Uncommon", UNKNOWN),
        ("xy4", "5", "A card nobody has looked up", "Rare", UNKNOWN),
        (
            "mep",
            "1",
            "A promo nobody has looked up",
            "Common",
            UNKNOWN,
        ),
    ] {
        let of = |detailed| read(set, &card(number, name, rarity, detailed));
        assert_eq!(of(&filled), printed, "{set}-{number}");
        // What TCGdex knows of a card is left as it is.
        assert_eq!(of(&known), STANDARD, "{set}-{number}");
    }
    let radiant = |number| read("bw11", &card(number, "a", "Common", &known));
    assert_eq!(radiant("RC4"), FOIL);
    assert_eq!(radiant("RC1"), STANDARD);
}

#[test]
fn a_card_is_recorded_without_its_prices() {
    let about = r#"{"id":"sv08.5","name":"Prismatic","releaseDate":"2025-01-17","cards":[{"id":"sv08.5-1"}],
        "cardCount":{"official":131,"total":180},"tcgOnline":"PRE"}"#;
    let set = Set::read(about).unwrap();
    assert_eq!(set.cards, ["sv08.5-1"]);
    for unread in ["[]", "{}", r#"{"cards":[{}]}"#, r#"{"cards":1}"#, "<html>"] {
        assert_eq!(Set::read(unread), None);
    }
    let card = json!({
        "id": "sv08.5-1", "localId": 1, "name": "Exeggcute", "image": "https://assets.tcgdex.net/1",
        "variants": { "reverse": true, "normal": true },
        "variants_detailed": [{ "type": "normal", "pricing": 1 }], "pricing": { "tcgplayer": null },
    });
    let payloads = plan()
        .payloads(&profile(), &set, "https://api.tcgdex.net/1", &card)
        .unwrap();
    let [first, second] = payloads.as_slice() else {
        panic!("two prints")
    };
    assert_eq!(first["observationId"], "tcgdex_en_sv08_5_1");
    assert_eq!(second["externalKey"], "sv08.5-1:reverse-holo");
    assert_eq!(first["imageDisclaimer"], Value::Null);
    let told = second["imageDisclaimer"].as_str().unwrap();
    assert!(told.contains("represents the Reverse Foil variant"));
    assert_eq!(first["sourcePayload"].get("pricing"), None);
    assert_eq!(
        first["sourcePayload"]["variants_detailed"],
        json!([{ "type": "normal" }])
    );
    let facts = &first["catalogHashMaterial"]["normalized"];
    assert_eq!(facts["cardNumber"], "1");
    assert_eq!(facts["expansionAbbreviation"], "PRE");
    assert_eq!(facts["expansionCardCount"], 131);
    assert_eq!(facts["seriesId"], "sv");
    assert_eq!(facts["releaseYear"], 2025);
    let [second, first] = [second, first].map(|of| &of["catalogHashMaterial"]["normalized"]);
    assert_eq!(Plan::order(&profile(), second, first), Ordering::Greater);
    let url = "https://api.tcgdex.net/1";
    assert_eq!(
        plan().payloads(&profile(), &set, url, &json!({ "name": "None" })),
        None
    );
}

#[test]
fn a_set_says_what_it_lacks() {
    let missing = |about: Value, unnumbered: &[&str]| {
        let mut set = json!({ "id": "sv1", "name": "Scarlet" });
        for (member, value) in about.as_object().unwrap() {
            set[member] = value.clone();
        }
        Set::read(&set.to_string()).unwrap().missing(unnumbered)
    };
    let two = json!([{ "id": "sv1-1" }, { "id": "sv1-2" }]);
    for whole in [
        Value::Null,
        json!({}),
        json!({ "total": 2, "official": 9 }),
        json!({ "total": 1 }),
        json!({ "total": null, "official": 2 }),
    ] {
        let whole = json!({ "cards": two, "cardCount": whole });
        assert_eq!(missing(whole, &[]), Vec::<String>::new());
    }
    let fewer = json!({ "cards": two, "cardCount": { "total": null, "official": 3 } });
    let told = [
        "TCGdex lists 2 of the 3 cards of Scarlet.",
        "TCGdex gives no collector number for 6 of the cards of Scarlet, so they were left out: a, b, c, d, e and more.",
    ];
    assert_eq!(missing(fewer, &["a", "b", "c", "d", "e", "f"]), told);
    let five = missing(json!({ "cards": two }), &["a", "b", "c", "d", "e"]);
    assert!(five[0].ends_with("left out: a, b, c, d, e."));

    for empty in [
        json!({}),
        json!({ "cards": null }),
        json!({ "cards": [], "cardCount": { "total": 0, "official": 5 } }),
    ] {
        let told = missing(empty, &[]);
        assert_eq!(told, ["TCGdex lists no cards for Scarlet."]);
    }
    let stated = missing(json!({ "cardCount": { "total": 5 } }), &[]);
    assert_eq!(stated, ["TCGdex lists 0 of the 5 cards of Scarlet."]);
}

#[test]
fn a_card_has_a_number_unless_it_is_blank() {
    for number in [json!(0), json!("0"), json!(" 1a ")] {
        assert!(has_number(&json!({ "localId": number })));
    }
    for number in [json!(""), json!(" "), Value::Null] {
        assert!(!has_number(&json!({ "localId": number })));
    }
    assert!(!has_number(&json!({})));
}

#[test]
fn a_gallery_card_has_its_picture_under_the_main_set() {
    let pictured = |set: &str, language: &str, image: Value| {
        let about = json!({ "id": set, "name": "Set", "cards": [] }).to_string();
        let plan = Plan {
            language: language.into(),
            ..plan()
        };
        let card = json!({
            "id": format!("{set}-GG35"), "localId": "GG35", "name": "Card", "image": image,
            "variants": { "normal": true, "reverse": true },
        });
        let set = Set::read(&about).unwrap();
        let payloads = plan.payloads(&profile(), &set, "https://api.tcgdex.net/1", &card);
        let [first, second] = payloads.unwrap().try_into().unwrap();
        for told in [&first, &second] {
            let facts = &told["catalogHashMaterial"]["normalized"];
            assert_eq!(facts["imageBaseUrl"], told["imageBaseUrl"]);
            assert_eq!(facts["imageUrls"], told["sourceImageUrls"]);
        }
        let [base, urls] = ["imageBaseUrl", "sourceImageUrls"].map(|of| first[of].clone());
        (base, urls, !second["imageDisclaimer"].is_null())
    };
    let own = "https://assets.tcgdex.net/ja/swsh/swsh12.5/GG35";
    let urls = json!([format!("{own}/high.webp")]);
    for none in [Value::Null, "".into()] {
        let told = pictured("swsh12.5gg", "ja", none.clone());
        assert_eq!(told, (own.into(), urls.clone(), true));
        assert_eq!(
            pictured("swsh12.5", "ja", none),
            (Value::Null, json!([]), false)
        );
    }
    let named = "https://assets.tcgdex.net/en/other/1";
    let told = pictured("swsh9tg", "en", named.into());
    assert_eq!(
        told,
        (named.into(), json!([format!("{named}/high.webp")]), true)
    );
}

#[test]
fn names_are_in_the_order_of_the_incumbent() {
    let names = [
        "a-b",
        "a_b",
        "a",
        "A",
        "ab",
        "Ab",
        "a1",
        "b",
        "firstEdition",
        "holo",
        "wPromo",
    ];
    let mut sorted = names;
    sorted.sort_by(|left, right| compared(left, right));
    // What `localeCompare` makes of them.
    let order = [
        "a",
        "A",
        "a_b",
        "a-b",
        "a1",
        "ab",
        "Ab",
        "b",
        "firstEdition",
        "holo",
        "wPromo",
    ];
    assert_eq!(sorted, order);
    assert_eq!(year(" 1999-01-09"), Some(199));
    assert_eq!(year("soon"), None);
}

fn contract() -> Contract {
    let path = |path: &str| json!({ "selector": { "kind": "path", "path": path, "required": true, "nullPolicy": "diagnostic" }, "redaction": "none" });
    let contract = Contract::read(&json!({
        "providerKey": "tcgdex", "profileKey": "pokemon-tcg", "profileVersion": "1",
        "sourceObservation": { "observationId": path("a"), "externalKey": path("a"),
            "sourceUrl": path("a"), "sourceUpdatedAt": path("a"), "sourcePayload": path("a") },
        "normalizedObservation": { "outputKind": "pokemon-card", "languageCode": path("a"),
            "fields": {}, "hashMaterial": [] },
    }));
    contract.unwrap()
}

/// A variant of a card with other facts of it.
fn observed(external: &str, change: &Value) -> Observation {
    let mut normalized = json!({
        "languageCode": "en", "name": " Mew  ex ", "category": "Pokemon", "setId": "sv1",
        "setName": "Scarlet", "seriesId": "sv", "seriesName": "Violet",
        "cardVariantKey": "reverse-holo", "cardVariantIsPrimaryImage": false,
    });
    for (member, value) in change.as_object().unwrap() {
        normalized[member] = value.clone();
    }
    Observation {
        id: "o1".into(),
        external: external.into(),
        url: String::new(),
        language: "en".into(),
        hash: String::new(),
        updated_at: None,
        normalized,
        payload: Value::Null,
    }
}

#[test]
fn a_card_its_set_and_its_series_have_the_names_tcgdex_gives_them() {
    let found =
        |external: &str, change: Value| aliases::found(&contract(), &observed(external, &change));
    let names = found("sv1-1:reverse-holo", json!({}));
    let told: Vec<_> = names
        .iter()
        .map(|of| (&of.key[..], &of.text[..], &of.evidence["providerId"]))
        .collect();
    let ids = ["sv", "sv1", "sv1-1"].map(Value::from);
    let own = [
        ("series", "Violet", &ids[0]),
        ("expansion", "Scarlet", &ids[1]),
        ("card-name", "Mew  ex", &ids[2]),
    ];
    assert_eq!(told, own);
    assert_eq!(names[2].normalized, "mew ex");
    assert!(names.iter().all(|of| of.review == "pending"));
    // The variant that stands for the card has the id of the card itself.
    let whole = json!({ "cardVariantIsPrimaryImage": true });
    let names = found("sv1-1", whole);
    assert_eq!(names[2].evidence["providerId"], "sv1-1");
    let unserial = found("sv1-1", json!({ "seriesName": null }));
    assert_eq!(unserial.len(), 2);
    for without in ["name", "category", "setName"] {
        assert_eq!(found("sv1-1", json!({ without: " " })), []);
    }
}

#[test]
fn another_language_has_the_english_names_of_the_same_ids_too() {
    let name = |sent: Value| english_name(&sent.to_string(), " S1-1 ");
    let called = json!({ "id": " S1-1", "name": " Mew " });
    assert_eq!(name(called).as_deref(), Some("Mew"));
    for other in [
        json!({ "id": "s1-1", "name": "Mew" }),
        json!({ "id": "S1-1", "name": " " }),
        json!({ "id": "S1-1", "name": 7 }),
        json!([]),
    ] {
        assert_eq!(name(other), None);
    }
    assert_eq!(english_name("<html>", "S1-1"), None);

    let english = aliases::English {
        card: Some("Mew".into()),
        set: Some("Shield".into()),
        series: None,
    };
    let told = |change: Value, numbers: Value| {
        let of = observed("S1-1", &change);
        let names = aliases::mirrored(&contract(), &of, &numbers, &english);
        let names = names.into_iter();
        names
            .map(|of| {
                assert_eq!((&of.language[..], &of.review[..]), ("en", "pending"));
                let known = &of.evidence["dexId"];
                format!("{} {} {} {known}", of.of, of.text, of.confidence)
            })
            .collect::<Vec<_>>()
    };
    let japanese = json!({ "languageCode": "ja" });
    let own = [
        "set-equivalent Shield high null",
        "official-equivalent Mew high null",
    ];
    let mut all = own.map(str::to_owned).to_vec();
    assert_eq!(told(japanese.clone(), json!([0, "1"])), all);
    let trainer = json!({ "languageCode": "ja", "category": "Trainer" });
    assert_eq!(told(trainer, json!([151])), all);
    all.push("species-name Mew candidate [151,0]".into());
    assert_eq!(told(japanese, json!([151, "x", 0])), all);
    assert_eq!(told(json!({}), json!([151])), [""; 0]);
}

#[test]
fn an_import_that_names_no_set_means_those_tcgdex_lists() {
    let query = json!({
        "operation": "tcgdex-list-expansions",
        "output": { "valuePath": "expansionId", "labelPath": "name", "parentValuePath": "seriesId" },
    });
    let version = |unit: &str, change: fn(&mut Value)| {
        let mut profile = profile();
        profile["capabilities"] = json!(["provider-option-query"]);
        change(&mut profile);
        let row = Row {
            provider: "tcgdex".into(),
            unit: unit.into(),
            profile,
            ..Row::default()
        };
        Version::read(row).unwrap()
    };
    let plain = version(CARDS, |_| ());
    let read = |said: Value, sent: Value| {
        let sets = sets::Sets::read(&Scope::read(&said), &plain, &query).unwrap();
        let targets = sets.targets(&sent.to_string()).map(|targets| {
            let told = targets
                .iter()
                .map(|target| format!("{}|{}|{}", target.id, target.name, json!(target.values)));
            told.collect::<Vec<_>>()
        });
        (sets.url, targets)
    };
    let listed = json!([
        { "id": " A1 ", "name": "One ", "logo": 5 }, { "id": "2", "name": true },
        { "id": "a3" }, { "id": "a4", "name": " " }, { "name": "Five" }, 6,
        { "id": 7, "name": "Seven" }, { "id": " ", "name": "Eight" }, { "id": null, "name": "Nine" },
    ]);
    let of = |id: &str, series: &str| json!({ "expansionId": id, "languageCode": "Zh-TW", "seriesId": series, "setId": id });
    assert_eq!(
        read(json!({ "language": " Zh-TW " }), listed.clone()),
        (
            "https://api.tcgdex.net/v2/zh-tw/sets".into(),
            Some(vec![
                format!("A1|One|{}", crate::json::ordered(of("A1", ""))),
                format!("2|true|{}", crate::json::ordered(of("2", ""))),
            ])
        )
    );
    // Its series is the one the answer names, or the one that was asked for.
    let one = json!({ "id": "a1", "name": "One" });
    for (id, series) in [
        (json!("SWSH "), "SWSH"),
        (json!(""), "Sw Sh"),
        (Value::Null, "Sw Sh"),
    ] {
        let sent = json!({ "id": id, "name": "Any", "sets": [one] });
        assert_eq!(
            read(json!({ "language": "Zh-TW", "seriesId": "Sw Sh" }), sent),
            (
                "https://api.tcgdex.net/v2/zh-tw/series/sw%20sh".into(),
                Some(vec![format!(
                    "a1|One|{}",
                    crate::json::ordered(of("a1", series))
                )])
            )
        );
    }
    for sent in [json!({}), json!(null), json!([null]), json!("sets")] {
        assert_eq!(read(json!({}), sent).1, None);
    }
    let series = json!({ "seriesId": "swsh" });
    for sent in [
        json!([]),
        json!(null),
        json!({ "id": "swsh", "sets": null }),
    ] {
        assert_eq!(read(series.clone(), sent).1, None);
    }
    assert_eq!(read(json!({}), json!([])).1, Some(Vec::new()));

    let refused = |version: &Version, query: &Value| {
        let sets = sets::Sets::read(&Scope::default(), version, query);
        sets.err().unwrap()
    };
    let another = version("tcgdex:pokemon:any-other:source-observation-import", |_| ());
    let words = "TCGdex adapter does not support Catalog integration unit 'tcgdex:pokemon:any-other:source-observation-import'.";
    assert_eq!(refused(&another, &query), words);
    let unable = version(CARDS, |profile| profile["capabilities"] = json!([]));
    let words = "Catalog integration provider 'tcgdex' does not support runtime option queries.";
    assert_eq!(refused(&unable, &query), words);
    let words =
        "Catalog integration option query operation 'other' is not available in this runtime.";
    assert_eq!(refused(&plain, &json!({ "operation": "other" })), words);
    let mut needy = query.clone();
    needy["parentValue"] = json!({ "required": true, "diagnosticText": "Name a series." });
    assert_eq!(refused(&plain, &needy), "Name a series.");
    let elsewhere = version(CARDS, |profile| {
        profile["connector"]["kind"] = json!("other")
    });
    let words = "Catalog provider 'tcgdex' does not use the TCGdex JSON connector.";
    assert_eq!(refused(&elsewhere, &query), words);
}
