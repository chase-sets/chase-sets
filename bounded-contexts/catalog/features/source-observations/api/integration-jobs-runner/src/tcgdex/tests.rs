use super::{variants::Place, *};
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
                rule("shadowless-red-cheeks", &["shadowless-red-cheek"], "Shadowless - Red Cheeks", 16, &[]),
                rule("1999-2000-print", &["1999-2000"], "1999-2000 Print", 17, &[]),
                rule("1st-edition", &["firstedition", "1st-edition"], "1st Edition", 20,
                    &["1st-edition", "firstEdition", "1st-edition-holofoil"]),
                rule("reverse-holo", &["reverse", "reverseholo"], "Reverse Foil", 30,
                    &["reverse-holofoil", "reverse-holo", "reverse"]),
                rule("parallel-set", &["parallel-set"], "Parallel Set", 30, &[]),
                rule("energy-foil", &["energy", "energy-foil"], "Energy Foil", 31, &[]),
                rule("firework-foil", &["firework", "firework-foil"], "Firework Foil", 32, &[]),
                rule("set-logo", &["set-logo"], "Set Logo Stamp", 33, &[]),
                rule("poke-ball", &["pokeball", "poke-ball"], "Poke Ball", 40, &[]),
                rule("master-ball", &["masterball", "master-ball"], "Master Ball", 50, &[]),
                rule("dusk-ball", &["duskball", "dusk-ball"], "Dusk Ball", 60, &[]),
                rule("special-cosmos", &["special:foil:cosmos"], "Cosmos Foil", 110, &[]),
                rule("special-pre-release-staff", &["special:pre-release+staff"], "Staff Stamp", 111, &[]),
                rule("special-snowflake", &["special:snowflake"], "Snowflake Stamp", 112, &[]),
                rule("error-no-symbol", &["special:error-no-symbol"], "Error - No Symbol", 200, &[]),
                rule("error-red-cheeks-1st-edition", &["special:error-red-cheeks-1st-edition"], "Error - Red Cheeks (1st Edition)", 201, &[]),
                rule("error-holo-cutout", &["special:error-holo-cutout"], "Error - Holo Cutout", 202, &[]),
                rule("error-no-holo", &["special:error-no-holo"], "Error - No Holo", 203, &[]),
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

/// An English set that does not state how many cards it has.
fn of(set: &str) -> Place<'_> {
    Place {
        set,
        language: "en",
        printed: None,
    }
}

/// Each variant a card is recorded as, with what it is linked to. The first is marked with a star.
fn read(set: &str, card: &Value) -> Vec<String> {
    read_in(set, "en", card)
}

/// The same of a card in another language.
fn read_in(set: &str, language: &str, card: &Value) -> Vec<String> {
    let place = Place {
        language,
        ..of(set)
    };
    let card = variants::corrected(card, place).unwrap();
    let printed = variants::printed(&profile(), &card);
    let references = references::by_variant(&profile(), &card, &printed, language);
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
    assert_eq!(known[6], "tcgdex_en_a_1_reverse_holo");
    assert!(known.contains(&"tcgdex_en_a_1_error_no_symbol".to_owned()));
    let facts = json!({ "variants": { "normal": true, "wPromo": true, "holo": false } });
    let beside = plan.beside("a-1", &facts, &profile());
    assert!(beside.contains(&"tcgdex_en_a_1_w_promo".to_owned()));
    assert!(beside.contains(&"tcgdex_en_a_1_poke_ball".to_owned()));
    assert!(beside.contains(&"tcgdex_en_a_1_1st_edition".to_owned()));
    assert!(!beside.contains(&"tcgdex_en_a_1_holofoil".to_owned()));
}

#[test]
fn a_print_that_did_not_come_in_a_booster_pack_is_an_item_of_its_own() {
    let card = |marks: Value, more: &[Value]| {
        let plain = [
            json!({ "type": "normal", "thirdParty": { "tcgplayer": 1 } }),
            json!({ "type": "reverse", "thirdParty": { "tcgplayer": 1 } }),
        ];
        let details = [&plain[..], more].concat();
        json!({ "variants": marks, "variants_detailed": details })
    };
    let marks = json!({ "normal": true, "reverse": true, "holo": true });
    let cosmos = json!({ "type": "holo", "foil": "cosmos", "thirdParty": { "tcgplayer": 3 } });
    let staff = json!({ "type": "holo", "stamp": ["staff", "pre-release"], "thirdParty": { "tcgplayer": 4 } });
    let glaceon = card(marks.clone(), &[cosmos.clone(), staff]);
    let own = [
        "Standard Set* tcgplayer product:1",
        "Cosmos Foil tcgplayer product:3",
        "Reverse Foil tcgplayer product:1:reverse-holofoil",
        "Staff Stamp tcgplayer product:4",
    ];
    assert_eq!(read("dp5", &glaceon), own);
    // The only holo keeps the key an Item made before the foil had a name has.
    let corrected = variants::corrected(&glaceon, of("dp5")).unwrap();
    let printed = variants::printed(&profile(), &corrected);
    let keys: Vec<_> = printed.iter().map(|of| of.key.as_str()).collect();
    let known = [
        "standard",
        "holofoil",
        "reverse-holo",
        "special-pre-release-staff",
    ];
    assert_eq!(keys, known);
    // Beside a plain holo it has one of its own.
    let holo = json!({ "type": "holo", "thirdParty": { "tcgplayer": 2 } });
    let beside = read("dp5", &card(marks.clone(), &[cosmos.clone(), holo]));
    assert_eq!(beside[1], "Standard Set Foil tcgplayer product:2");
    assert_eq!(beside[3], "Cosmos Foil tcgplayer product:3");

    // Without a normal print or a plain holo, packs had the holo with this foil.
    let only = json!({ "variants": { "holo": true, "reverse": true }, "variants_detailed": [
        cosmos.clone(),
        { "type": "reverse", "thirdParty": { "tcgplayer": 1 } },
        { "type": "normal", "subtype": "no-e-reader" },
    ] });
    let in_packs = [
        "Standard Set Foil* tcgplayer product:3",
        "Reverse Foil tcgplayer product:1",
    ];
    assert_eq!(read("dp5", &only), in_packs);

    let marks = json!({ "normal": true, "reverse": true });
    let snow = |finish: &str| json!({ "type": finish, "stamp": "snowflake" });
    assert_eq!(
        read("dp5", &card(marks.clone(), &[snow("normal")])).len(),
        3
    );
    for (set, language) in [("svp", "en"), ("pop7", "en"), ("dp5", "de")] {
        let printed = read_in(set, language, &card(marks.clone(), &[snow("normal")]));
        assert_eq!(printed.len(), 2, "{set} {language}");
    }
    // Two finishes under one name, an oversized card, a misprint and a name the profile does not have.
    let left_out = [
        vec![snow("normal"), snow("holo")],
        vec![json!({ "type": "normal", "stamp": ["snowflake"], "size": "jumbo" })],
        vec![json!({ "type": "normal", "stamp": ["snowflake"], "subtype": "d-edition-error" })],
        vec![json!({ "type": "normal", "stamp": ["a-champion"] })],
        vec![json!({ "type": "reverse", "foil": "cosmos" })],
        // Words that only look like a known name, and a name TCGdex states itself.
        vec![json!({ "type": "normal", "stamp": ["snowflake", "?"] })],
        vec![json!({ "type": "holo", "foil": "snowflake" })],
        vec![json!({ "type": "holo", "stamp": ["1st-edition"], "foil": "cosmos" })],
        vec![json!({ "type": "normal", "stamp": ["pre-release+staff"] })],
        vec![json!({ "type": "normal", "stamp": ["snowflake"], "subtype": [] })],
        vec![json!({ "type": "normal", "stamp": ["snowflake"], "foil": 5 })],
        vec![json!({ "type": "normal", "stamp": ["a-champion"], "specialPrint": "snowflake" })],
    ];
    for more in &left_out {
        assert_eq!(read("dp5", &card(marks.clone(), more)).len(), 2, "{more:?}");
    }
    let stated = json!({ "type": "normal", "stamp": ["snowflake"], "specialPrint": "snowflake" });
    assert_eq!(
        read_in("dp5", "de", &card(marks.clone(), &[stated])).len(),
        2
    );

    // TCGdex can write the finish in another way, and a misprint is no plain holo.
    let marks = json!({ "normal": true, "holofoil": true });
    let misprint =
        json!({ "type": "holo", "subtype": "no-e-reader", "thirdParty": { "tcgplayer": 7 } });
    for more in [vec![cosmos.clone()], vec![misprint, cosmos.clone()]] {
        let printed = read("dp5", &card(marks.clone(), &more));
        assert_eq!(printed[1], "Cosmos Foil tcgplayer product:3", "{more:?}");
        assert_eq!(printed.len(), 2);
    }
    let holo = json!({ "type": "holofoil", "thirdParty": { "tcgplayer": 2 } });
    let beside = read("dp5", &card(marks.clone(), &[holo, cosmos]));
    assert_eq!(beside[1], "Standard Set Foil tcgplayer product:2");
    assert_eq!(beside[2], "Cosmos Foil tcgplayer product:3");
    // The product of the whole card is not the special print's.
    let mut whole = card(marks, &[json!({ "type": "holo", "foil": "cosmos" })]);
    whole["thirdParty"] = json!({ "tcgplayer": 9 });
    whole["pricing"] = json!({ "tcgplayer": { "holofoil": { "productId": 9 } } });
    assert_eq!(read("dp5", &whole)[1], "Cosmos Foil");

    // A card without an ordinary print is the print it is.
    let only = json!({ "variants": { "holo": true }, "variants_detailed": [snow("holo")] });
    assert_eq!(read("dp5", &only), ["Standard Set Foil*"]);
}

#[test]
fn an_error_never_displaces_the_ordinary_products() {
    let mut jungle = json!({"localId": "3", "variants": {"holo": true, "firstEdition": true}, "variants_detailed": [
        {"type": "holo", "thirdParty": {"tcgplayer": 1, "cardmarket": 2}},
        {"type": "holo", "subtype": "missing-expansion-symbol", "thirdParty": {"tcgplayer": 1, "cardmarket": 2}},
        {"type": "holo", "stamp": ["1st-edition"], "thirdParty": {"tcgplayer": 1, "cardmarket": 2}}
    ]});
    let ordinary = [
        "Unlimited Foil* tcgplayer product:1",
        "1st Edition tcgplayer product:1:1st-edition",
    ];
    for number in 1..=16 {
        jungle["localId"] = json!(number.to_string());
        assert_eq!(
            read("base2", &jungle),
            [ordinary[0], ordinary[1], "Error - No Symbol"]
        );
    }
    assert_eq!(read_in("base2", "fr", &jungle).len(), 2);
    jungle["localId"] = json!("17");
    assert_eq!(read("base2", &jungle), ordinary);
    let dragonite = json!({"localId": "5", "variants": {"holo": true, "firstEdition": true}, "variants_detailed": [
        {"type": "holo", "thirdParty": {"tcgplayer": 1, "cardmarket": 2}},
        {"type": "holo", "stamp": ["1st-edition"], "thirdParty": {"tcgplayer": 1, "cardmarket": 2}},
        {"type": "holo", "subtype": "no-holo-error", "thirdParty": {"tcgplayer": 1, "cardmarket": 2}},
        {"type": "holo", "stamp": ["1st-edition"], "subtype": "no-holo-error", "thirdParty": {"tcgplayer": 1}}
    ]});
    assert_eq!(
        read("base5", &dragonite),
        [ordinary[0], ordinary[1], "Error - No Holo"]
    );
    let zapdos = json!({"localId": "15", "variants": {"holo": true}, "variants_detailed": [
        {"type": "holo", "thirdParty": {"tcgplayer": 3}},
        {"type": "holo", "subtype": "evolution-box-error"}
    ]});
    assert_eq!(
        read("base3", &zapdos),
        [
            "Standard Set Foil* tcgplayer product:3",
            "Error - Holo Cutout"
        ]
    );
}

#[test]
fn red_cheeks_keeps_its_cardmarket_product_and_splits_only_the_tcgplayer_key() {
    let pikachu = json!({"localId": "58", "variants": {"normal": true, "firstEdition": true}, "variants_detailed": [
        {"type": "normal", "subtype": "unlimited", "thirdParty": {"tcgplayer": 42402}},
        {"type": "normal", "subtype": "shadowless", "thirdParty": {"tcgplayer": 107055}},
        {"type": "normal", "subtype": "shadowless", "stamp": ["1st-edition"], "thirdParty": {"tcgplayer": 107055}},
        {"type": "normal", "subtype": "shadowless-red-cheek", "thirdParty": {"tcgplayer": 147229, "cardmarket": 660170}},
        {"type": "normal", "subtype": "shadowless-red-cheek", "stamp": ["1st-edition"], "thirdParty": {"tcgplayer": 147229, "cardmarket": 660170}}
    ]});
    assert_eq!(
        read("base1", &pikachu),
        [
            "Unlimited* tcgplayer product:42402",
            "Shadowless tcgplayer product:107055",
            "Shadowless - Red Cheeks tcgplayer product:147229 cardmarket product:660170",
            "1st Edition tcgplayer product:107055:1st-edition",
            "Error - Red Cheeks (1st Edition) tcgplayer product:147229:1st-edition",
        ]
    );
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
        "Unlimited Foil* tcgplayer product:1 cardmarket product:9",
        "Shadowless tcgplayer product:2",
        "1999-2000 Print",
        "1st Edition tcgplayer product:2:1st-edition",
    ];
    assert_eq!(read("base1", &charizard), prints);
    // The same copyright line is no print of its own in Fossil, nor known of another language.
    let others = [prints[0], prints[1], prints[3]];
    assert_eq!(read("base3", &charizard), others);
    assert_eq!(read_in("base1", "de", &charizard).len(), others.len());
    // A stored profile version without the name goes on as before.
    let mut older = profile();
    let rules = &mut older["normalizedObservationMapping"]["variantRules"];
    let rules = rules.as_array_mut().unwrap();
    rules.retain(|rule| rule["variantKey"] != "1999-2000-print");
    let corrected = variants::corrected(&charizard, of("base1")).unwrap();
    let printed = variants::printed(&older, &corrected).into_iter();
    let names: Vec<_> = printed.map(|variant| variant.name).collect();
    assert_eq!(names, ["Unlimited Foil", "Shadowless", "1st Edition"]);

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
fn a_first_edition_stamp_is_a_print_of_its_own_without_its_mark() {
    const ORDINARY: &[&str] = &["Standard Set*"];
    const BOTH: &[&str] = &["Unlimited*", "1st Edition"];
    let plain = json!({ "type": "normal", "size": "standard" });
    let with = |members: Value| {
        let mut detail = plain.clone();
        detail
            .as_object_mut()
            .unwrap()
            .extend(members.as_object().unwrap().clone());
        detail
    };
    for (said, printed) in [
        (json!({ "stamp": ["1st-edition"] }), BOTH),
        (json!({ "stamp": ["1st edition"] }), BOTH),
        (json!({ "stamp": [" 1st Edition "] }), BOTH),
        (
            json!({ "stamp": "1ST-EDITION", "subtype": "unlimited" }),
            BOTH,
        ),
        (json!({ "stamp": ["1st-edition-error"] }), ORDINARY),
        (json!({ "stamp": ["1st-movie"] }), ORDINARY),
        (json!({ "stamp": ["1st  edition"] }), ORDINARY),
        (json!({ "stamp": ["1st edition", "staff"] }), ORDINARY),
        (
            json!({ "stamp": ["1st edition"], "foil": "cosmos" }),
            ORDINARY,
        ),
        (
            json!({ "stamp": ["1st edition"], "size": "jumbo" }),
            ORDINARY,
        ),
    ] {
        let card = json!({
            "variants": { "firstEdition": false, "normal": true },
            "variants_detailed": [plain, with(said.clone()), with(said.clone())],
        });
        assert_eq!(read_in("E2", "ja", &card), printed, "{said}");
    }

    // It never takes the card's own key, whatever else TCGdex leaves out, and the ordinary print that is
    // marked but not listed stays.
    let stamped = json!([with(json!({ "stamp": ["1st Edition"] }))]);
    for marks in [
        json!({ "firstEdition": false, "normal": true }),
        json!({ "firstEdition": true, "normal": true }),
        Value::Null,
    ] {
        let card = json!({ "variants": marks, "variants_detailed": stamped });
        assert_eq!(read_in("BW8a", "ja", &card), BOTH, "{marks}");
    }
    // Where it is all a card is marked as, it is the card.
    let alone = json!({ "variants": { "firstEdition": true }, "variants_detailed": stamped });
    assert_eq!(read_in("E1", "ja", &alone), ["1st Edition*"]);

    // The editions share the card's products the same way with the mark and without it.
    let of_both = json!({ "cardmarket": 784485, "tcgplayer": 613042 });
    for mark in [true, false] {
        let card = json!({
            "variants": { "firstEdition": mark, "normal": true },
            "variants_detailed": [
                with(json!({ "stamp": ["1st-edition"], "thirdParty": of_both })),
                with(json!({ "subtype": "unlimited", "thirdParty": of_both })),
            ],
        });
        let prints = [
            "Unlimited* tcgplayer product:613042",
            "1st Edition tcgplayer product:613042:1st-edition",
        ];
        assert_eq!(read_in("ADV1", "ja", &card), prints, "{mark}");
    }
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
    for other in [&plain, &stamped] {
        assert!(listed(&[&poke, other], none.clone()), "{other}");
    }
    assert!(listed(&[&poke], sold(7, &["normal", "reverse-holofoil"])));

    // The mark that is left out was the card's own, and no other variant takes its key.
    let alone = json!({ "variants": { "reverse": true }, "variants_detailed": [master] });
    assert_eq!(read("SV2a", &alone), ["Master Ball"]);
}

#[test]
fn a_reverse_foil_is_named_by_its_look() {
    let sold_as = self::sold;
    let of = |foil: &str| json!({ "type": "reverse", "foil": foil });
    let named = |set: &str, reverses: &[Value]| {
        let mut details = vec![json!({ "type": "normal" })];
        details.extend(reverses.iter().cloned());
        let marks = json!({ "normal": true, "reverse": true });
        let names = read(
            set,
            &json!({ "variants": marks, "variants_detailed": details }),
        );
        names[1..].join(", ")
    };
    let logo = json!({ "type": "reverse", "stamp": ["set-logo"] });
    for (set, reverses, names) in [
        ("sv1", vec![of("")], "Reverse Foil"),
        ("me02.5", vec![of("energy")], "Energy Foil"),
        (
            "me02.5",
            vec![of("duskball"), of("energy")],
            "Energy Foil, Dusk Ball",
        ),
        (
            "M2a",
            vec![of(""), of("energy")],
            "Reverse Foil, Energy Foil",
        ),
        ("dp5", vec![of(""), of("league")], "Reverse Foil"),
        ("sve", vec![of("tinsel")], "Parallel Set"),
        ("sve", vec![of("energy"), of("tinsel")], "Energy Foil"),
        ("sve", vec![of("energy"), of("firework")], "Parallel Set"),
        ("lc", vec![of("")], "Firework Foil"),
        ("ex7", vec![logo.clone()], "Set Logo Stamp"),
        ("ex15", vec![of("")], "Set Logo Stamp"),
        ("bw1", vec![logo], "Reverse Foil"),
    ] {
        assert_eq!(named(set, &reverses), names, "{set} {reverses:?}");
    }

    // The look moves neither the card's own print nor its product, and a jumbo has none.
    let holo = json!({
        "variants": { "normal": true, "reverse": true },
        "variants_detailed": [{ "type": "normal" }, { "type": "reverse" }],
        "pricing": sold_as(12, &["holofoil", "reverse-holofoil"]),
    });
    for (set, name) in [("ex7", "Set Logo Stamp"), ("lc", "Firework Foil")] {
        let reverse = format!("{name} tcgplayer product:12:reverse-holofoil");
        let prints = ["Standard Set Foil* tcgplayer product:12", &reverse];
        assert_eq!(read(set, &holo), prints);
    }
    let jumbo = json!({ "variants": { "normal": true }, "variants_detailed": [
        { "type": "normal" }, { "type": "reverse", "size": "jumbo" },
    ] });
    assert_eq!(read("ex7", &jumbo), ["Standard Set*"]);
    assert_eq!(named("swsh1", &[of("quickball")]), "Reverse Foil");

    // A stored profile version can have no rule for a name.
    let mut older = profile();
    let rules = older["normalizedObservationMapping"]["variantRules"].as_array_mut();
    let known = ["standard", "holofoil", "reverse-holo", "poke-ball"];
    rules
        .unwrap()
        .retain(|rule| known.contains(&rule["variantKey"].as_str().unwrap()));
    for foil in ["duskball", "energy", "tinsel"] {
        let card = json!({ "variants": { "normal": true, "reverse": true },
            "variants_detailed": [{ "type": "normal" }, of(foil), of("pokeball")] });
        let printed = variants::printed(&older, &card).into_iter();
        let names: Vec<_> = printed.map(|variant| variant.name).collect();
        assert_eq!(names, ["Standard Set", "Reverse Foil", "Poke Ball"]);
    }

    // A look beside a plain one has its own product, and the card's reverse foil keeps its key.
    let sold = |foil: &str, product: u32| json!({ "type": "reverse", "foil": foil, "thirdParty": { "tcgplayer": product } });
    let card = json!({
        "variants": { "normal": true, "reverse": true },
        "variants_detailed": [
            { "type": "normal", "thirdParty": { "tcgplayer": 1 } }, sold("duskball", 2), sold("energy", 3),
        ],
    });
    let prints = [
        "Standard Set* tcgplayer product:1",
        "Energy Foil tcgplayer product:3",
        "Dusk Ball tcgplayer product:2",
    ];
    assert_eq!(read("me02.5", &card), prints);
    let keys = variants::printed(&profile(), &card).into_iter();
    let keys: Vec<_> = keys.map(|variant| variant.key).collect();
    assert_eq!(keys, ["standard", "reverse-holo", "dusk-ball"]);
}

#[test]
fn the_cards_of_a_gallery_have_its_rarities() {
    let rarity = |set: &str, number: &str, language: &str| {
        let place = Place {
            language,
            ..of(set)
        };
        let card = json!({ "localId": number, "rarity": "Rare" });
        variants::corrected(&card, place).unwrap()["rarity"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    for (set, number, expected) in [
        ("swsh9tg", "TG12", "Trainer Gallery Holo Rare"),
        ("swsh9tg", "TG13", "Trainer Gallery Holo Rare V or VMAX"),
        ("swsh10tg", "TG23", "Trainer Gallery Holo Rare V or VMAX"),
        ("swsh11tg", "TG12", "Trainer Gallery Holo Rare V or VMAX"),
        ("swsh12tg", "TG23", "Trainer Gallery Ultra Rare"),
        ("swsh12tg", "TG30", "Trainer Gallery Secret Rare"),
        ("swsh12.5gg", "GG34", "Galarian Gallery Holo Rare"),
        ("swsh12.5gg", "GG35", "Galarian Gallery Ultra Rare"),
        ("swsh12.5gg", "GG67", "Galarian Gallery Secret Rare"),
        ("swsh12.5gg", "GG71", "Rare"),
        ("swsh12.5gg", "GG0", "Rare"),
        ("swsh12.5gg", "GG", "Rare"),
        ("swsh12.5gg", "GG+1", "Rare"),
        ("swsh12.5", "GG01", "Rare"),
    ] {
        assert_eq!(rarity(set, number, "en"), expected, "{set} {number}");
        assert_eq!(rarity(set, number, "fr"), "Rare");
    }
}

#[test]
fn the_word_none_is_no_rarity() {
    let rarity = |set: &str, number: Value, about: Value| {
        let card = json!({ "localId": number, "rarity": "None", "set": about, "name": "A" });
        let card = variants::corrected(&card, self::of(set)).unwrap();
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
    assert_eq!(variants::corrected(&known, self::of("sv1")).unwrap(), known);
}

#[test]
fn a_japanese_card_tcgdex_has_no_rarity_for_has_the_printed_one() {
    let read = |set: &str, language: &str, number: &str, stated: Option<Value>| {
        let about = json!({ "cardCount": { "official": 100 } });
        let mut card = json!({ "localId": number, "set": about, "name": "A" });
        if let Some(stated) = stated {
            card["rarity"] = stated;
        }
        let place = Place {
            language,
            ..of(set)
        };
        let card = variants::corrected(&card, place).unwrap();
        card.get("rarity").cloned()
    };
    for (set, number, rarity) in [
        ("S9", "013", "Triple Rare"),
        ("S9", "101", "Ultra Rare"),
        ("S9", "124", "Hyper rare"),
        ("S9", "127", "Secret Rare"),
        ("S9a", "026", "Radiant Rare"),
        ("S9a", "071", "Character Rare"),
        ("S9a", "084", "Character Super Rare"),
        ("S12", "122", "Hyper rare"),
        ("SV2P", "083", "Illustration rare"),
        ("SV2P", "084", "Ultra Rare"),
        ("SV5a", "055", "ACE SPEC Rare"),
        ("SV7", "103", "Illustration rare"),
        ("SV7", "135", "Hyper rare"),
        ("SV8", "95", "ACE SPEC Rare"),
        ("SV8a", "187", "ACE SPEC Rare"),
        ("SV8a", "207", "Special illustration rare"),
    ] {
        for stated in [
            None,
            Some("None".into()),
            Some("".into()),
            Some(Value::Null),
        ] {
            let told = read(set, "JA", number, stated);
            assert_eq!(told, Some(rarity.into()), "{set} {number}");
        }
    }
    let unmarked = Some("No rarity mark".into());
    for (set, language, number, stated, told) in [
        ("S9a", "ja", "071", Some("Rare"), Some("Rare".into())),
        ("S9", "ja", "012", None, None),
        ("S9", "ja", "012", Some("None"), unmarked),
        ("S9", "ja", "128", Some("None"), None),
        ("S9", "ja", "000", None, None),
        ("S9", "ja", "13a", None, None),
        ("S9", "ja", "012", Some(""), Some("".into())),
        ("S9a", "zh-tw", "071", None, None),
        ("s9a", "ja", "071", None, None),
        ("SV8a", "ja", "238", None, None),
    ] {
        let read = read(set, language, number, stated.map(Value::from));
        assert_eq!(read, told, "{set} {language} {number}");
    }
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
    assert_eq!(
        variants::corrected(&editions, of("ecard1")).unwrap(),
        editions
    );
    // Nor do prices that name no product, and this is a common card.
    let mut unsold = generated(json!({ "tcgplayer": { "holofoil": { "lowPrice": 1 } } }));
    (unsold["localId"], unsold["rarity"]) = ("1".into(), "Common".into());
    assert_eq!(variants::corrected(&unsold, of("xy4")).unwrap(), unsold);

    let promo =
        json!({ "variants": ordinary, "rarity": "Rare", "pricing": sold(8, &["holofoil"]) });
    assert_eq!(
        read("smp", &promo),
        ["Standard Set Foil* tcgplayer product:8"]
    );
    assert_eq!(
        variants::corrected(&promo, of("smp")).unwrap()["rarity"],
        "Promo"
    );

    let logo = json!({ "variants": ordinary, "variants_detailed": [
        { "type": "normal" }, { "type": "normal", "stamp": ["set-logo"] },
    ] });
    assert_eq!(read("ex13", &logo), ["Standard Set*", "Set Logo Stamp"]);
    assert_eq!(read("ex5", &logo), ["Standard Set*"]);
    let reverse = json!({ "variants": { "reverse": true } });
    assert_eq!(read("base1", &reverse), ["Standard Set*"]);

    for unread in [
        json!([]),
        json!({ "variants_detailed": 1 }),
        json!({ "variants_detailed": "normal" }),
        json!({ "variants_detailed": [{ "type": "normal" }, null] }),
    ] {
        assert_eq!(variants::corrected(&unread, of("sv1")), None);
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
fn a_japanese_holo_that_tcgdex_marks_as_ordinary_is_a_foil() {
    const STANDARD: &[&str] = &["Standard Set*"];
    const FOIL: &[&str] = &["Standard Set Foil*"];
    let card = |number: &str, count: u32| {
        json!({
            "localId": number, "name": "A card", "rarity": "None",
            "set": { "cardCount": { "official": count } },
            "variants": { "holo": false, "normal": true, "reverse": false },
            "variants_detailed": [{ "type": "normal" }],
        })
    };
    for (set, language, number, count, printed) in [
        ("S12a", "ja", "048", 172, FOIL),
        ("S12a", "JA", "048", 172, FOIL),
        ("S12a", "ja", "047", 172, STANDARD),
        ("S12a", "ja", "048a", 172, STANDARD),
        ("S12a", "th", "048", 172, STANDARD),
        ("s12a", "ja", "048", 172, STANDARD),
        ("S8b", "ja", "003", 184, FOIL),
        ("S8b", "ja", "154", 184, FOIL),
        ("S8b", "ja", "001", 184, STANDARD),
        ("SV8a", "ja", "100", 187, FOIL),
        ("M2a", "ja", "010", 193, FOIL),
        ("E1", "ja", "103", 128, FOIL),
        ("E1", "ja", "71", 128, STANDARD),
    ] {
        let read = read_in(set, language, &card(number, count));
        assert_eq!(read, printed, "{set}-{number} in {language}");
    }

    // Its editions and its reverse foils stay, and a filled-in version is made a foil as well.
    let place = Place {
        language: "ja",
        ..of("SV8a")
    };
    let mut holo = card("005", 187);
    holo["variants"]["reverse"] = true.into();
    holo["variants_detailed"] = json!([
        { "type": "normal", "variantId": "generated" }, { "type": "normal", "stamp": ["1st edition"] },
        { "type": "reverse", "foil": "masterball" }, { "type": "reverse" },
    ]);
    let read = variants::corrected(&holo, place).unwrap();
    let marks = json!({ "holo": true, "normal": false, "reverse": true });
    assert_eq!(read["variants"], marks);
    assert_eq!(
        read["variants_detailed"],
        json!([
            { "type": "holo", "variantId": "generated" }, { "type": "holo", "stamp": ["1st edition"] },
            { "type": "reverse", "foil": "masterball" }, { "type": "reverse" },
        ])
    );
    // What TCGplayer sells it as goes first, and so does a holo that TCGdex knows of.
    let mut priced = card("005", 187);
    priced["pricing"] = sold(7, &["normal"]);
    let printings = read_in("SV8a", "ja", &priced);
    assert!(printings[0].starts_with("Standard Set*"), "{printings:?}");
    holo["variants"]["holo"] = true.into();
    let read = variants::corrected(&holo, place).unwrap();
    assert_eq!(read["variants"], holo["variants"]);
}

#[test]
fn a_card_without_a_rarity_mark_has_its_mirror_in_two_japanese_sets() {
    const STANDARD: &[&str] = &["Standard Set*"];
    const FOIL: &[&str] = &["Standard Set Foil*"];
    const MIRRORED: &[&str] = &["Standard Set*", "Reverse Foil"];
    const FOIL_MIRRORED: &[&str] = &["Standard Set Foil*", "Reverse Foil"];
    let card = |set: &str, number: &str, rarity: &str, kind: &str| {
        let count = if set == "SM8b" { 150 } else { 173 };
        json!({
            "localId": number, "name": "A card", "rarity": rarity,
            "set": { "cardCount": { "official": count } },
            "variants": { "normal": kind == "normal", "holo": kind == "holo", "reverse": false },
            "variants_detailed": [{ "type": kind }],
        })
    };
    for (set, number, language, rarity, kind, printed) in [
        ("SM12a", "135", "ja", "None", "normal", MIRRORED),
        ("SM12a", "135", "JA", "None", "normal", MIRRORED),
        ("SM12a", "006", "ja", "None", "normal", FOIL_MIRRORED),
        ("SM8b", "001", "ja", "None", "normal", MIRRORED),
        ("SM8b", "110", "ja", "None", "normal", FOIL_MIRRORED),
        ("SM12a", "021", "ja", "Rare Holo", "holo", FOIL),
        ("SM12a", "001", "ja", "Double rare", "holo", FOIL),
        ("SM12a", "174", "ja", "Ultra Rare", "holo", FOIL),
        ("SM12a", "011", "ja", "None", "normal", FOIL),
        ("SM12a", "012", "ja", "Rare Holo", "holo", MIRRORED),
        ("SM12a", "135", "th", "None", "normal", STANDARD),
        ("SM12", "001", "ja", "None", "normal", STANDARD),
    ] {
        let read = read_in(set, language, &card(set, number, rarity, kind));
        assert_eq!(read, printed, "{set}-{number} in {language}");
    }

    // Whatever TCGdex marks or TCGplayer sells, the ordinary print is the card itself.
    let filled = json!([{ "type": "normal", "size": "standard", "variantId": "generated" }]);
    let ordinary = json!({ "normal": true, "holo": false, "reverse": false });
    let none = json!({ "normal": false, "holo": false, "reverse": false });
    for (number, rarity, about, printed) in [
        ("135", "None", json!({}), MIRRORED),
        ("135", "None", json!({ "variants": none }), MIRRORED),
        (
            "135",
            "None",
            json!({ "variants": ordinary, "variants_detailed": filled }),
            MIRRORED,
        ),
        (
            "006",
            "None",
            json!({ "variants": ordinary, "variants_detailed": filled }),
            FOIL_MIRRORED,
        ),
        (
            "012",
            "Rare Holo",
            json!({ "variants": { "holo": true }, "variants_detailed": filled }),
            MIRRORED,
        ),
        (
            "012",
            "Rare Holo",
            json!({ "variants": { "holo": true }, "pricing": sold(7, &["holofoil"]) }),
            MIRRORED,
        ),
    ] {
        let mut card = card("SM12a", number, rarity, "normal");
        let members = card.as_object_mut().unwrap();
        members.shift_remove("variants");
        members.shift_remove("variants_detailed");
        members.extend(about.as_object().unwrap().clone());
        let read = read_in("SM12a", "ja", &card);
        // Without what it is sold as, which is told beside each.
        let names: Vec<_> = read
            .iter()
            .map(|of| of.split(" tcgplayer").next().unwrap())
            .collect();
        assert_eq!(names, printed, "{number} {about}");
    }

    // Two cards of SM12a have each other's rarity at TCGdex.
    for (number, rarity, language, told) in [
        ("011", "None", "ja", "Rare Holo"),
        ("012", "Rare Holo", "ja", "No rarity mark"),
        ("012", "Rare Holo", "th", "Rare Holo"),
    ] {
        let place = Place {
            language,
            ..of("SM12a")
        };
        let card = card("SM12a", number, rarity, "normal");
        let read = variants::corrected(&card, place).unwrap();
        assert_eq!(read["rarity"], told, "{number} in {language}");
    }
}

#[test]
fn a_card_of_an_asian_set_is_not_ordinary_only_because_tcgdex_marks_it_so() {
    const STANDARD: &[&str] = &["Standard Set*"];
    const FOIL: &[&str] = &["Standard Set Foil*"];
    const UNKNOWN: &[&str] = &["Unclassified Variant - Unknown Finish*"];
    let marks = json!({ "firstEdition": false, "holo": false, "normal": true, "reverse": false });
    let known = json!([{ "type": "normal", "size": "standard", "variantId": "endfynwn4n10gzq" }]);
    let card = |number: &str, name: &str, count: Value| {
        json!({
            "localId": number, "name": name, "rarity": "None", "variants": marks,
            "set": { "cardCount": { "official": count } }, "variants_detailed": known,
        })
    };
    for (set, language, number, name, count, printed) in [
        ("SV8a", "ja", "142", "Neo Upper Energy", 187, FOIL),
        ("SV8a", "JA", "142", "Neo Upper Energy", 187, FOIL),
        ("SV8a", "ja", "188", "A secret card", 187, FOIL),
        ("SV7", "ja", "094", "An ACE SPEC", 102, FOIL),
        ("SV7a", "ja", "065", "A secret card", 64, FOIL),
        ("SV8a", "zh-tw", "142", "Neo Upper Energy", 187, UNKNOWN),
        ("SV8a", "zh-tw", "188", "A secret card", 187, UNKNOWN),
        ("SV8a", "ja", "1", "\u{30bf}\u{30de}", 187, STANDARD),
        ("SV-P", "ja", "197", "A promo", 0, UNKNOWN),
        ("S-P", "ja", "1", "A promo", 0, UNKNOWN),
        ("M-P", "ja", "1", "A promo", 0, UNKNOWN),
        ("SV11W", "ja", "20", "\u{30ec}\u{30b7}ex", 86, UNKNOWN),
        ("SV11W", "ja", "20", "Example", 86, STANDARD),
        ("MC", "ja", "743", "Above the count", 742, UNKNOWN),
        ("MC", "ja", "743a", "Above the count", 742, STANDARD),
        ("SM7a", "ja", "61", "Above the count", 60, STANDARD),
        ("SVabc", "ja", "61", "Above the count", 60, STANDARD),
        ("sv08", "en", "250", "Of an English set", 191, STANDARD),
    ] {
        let read = read_in(set, language, &card(number, name, count.into()));
        assert_eq!(read, printed, "{set}-{number} in {language}");
    }

    // The set says how many cards it has where the card does not. All of them together say nothing.
    for (set, number, own, stated, printed) in [
        ("SV8a", "188", Value::Null, Some(187.0), FOIL),
        ("SV8a", "188", json!(0), Some(187.0), FOIL),
        ("SV8a", "188", json!(187), Some(200.0), FOIL),
        ("SV8a", "101", Value::Null, Some(187.0), STANDARD),
        ("MF", "41", Value::Null, Some(40.0), UNKNOWN),
        ("MF", "41", Value::Null, None, STANDARD),
    ] {
        let place = Place {
            set,
            language: "ja",
            printed: stated,
        };
        let card = card(number, "A card", own);
        let read = variants::corrected(&card, place).unwrap();
        let printings = variants::printed(&profile(), &read);
        let names: Vec<_> = printings
            .iter()
            .map(|of| format!("{}{}", of.name, if of.is_primary { "*" } else { "" }))
            .collect();
        assert_eq!(names, printed, "{set}-{number}");
        assert_eq!(read["set"], card["set"]);
        // Only a card's own count tells whether it was printed without a mark for its rarity. That of a secret
        // card is listed.
        let listed = (number == "188").then(|| "Ultra Rare".into());
        assert_eq!(read.get("rarity"), listed.as_ref());
    }

    // One foil, whether TCGdex adds a reverse foil to it or filled its version in.
    let mut both = card("187", "A card", json!(187));
    both["variants"]["reverse"] = true.into();
    both["variants_detailed"] = json!([{ "type": "normal" }, { "type": "reverse" }]);
    assert_eq!(read_in("SV8a", "ja", &both), FOIL);
    let corrected = variants::corrected(
        &both,
        Place {
            language: "ja",
            ..of("SV8a")
        },
    );
    assert_eq!(
        corrected.unwrap()["variants_detailed"],
        json!([{ "type": "holo" }])
    );
    both["localId"] = "1".into();
    assert_eq!(
        read_in("SV8a", "ja", &both),
        ["Standard Set*", "Reverse Foil"]
    );
    let mut filled = card("95", "A card", json!(102));
    filled["variants_detailed"][0]["variantId"] = "generated".into();
    assert_eq!(read_in("SV8", "ja", &filled), FOIL);
    filled.as_object_mut().unwrap().remove("variants_detailed");
    assert_eq!(read_in("SV8", "ja", &filled), FOIL);

    // A foil, or a card with prices, is what those say.
    let mut priced = card("188", "A card", json!(187));
    priced["pricing"] = sold(7, &["normal"]);
    assert_eq!(
        read_in("SV8a", "ja", &priced),
        ["Standard Set* tcgplayer product:7"]
    );
    let mut foil = card("188", "A card", json!(187));
    foil["variants"] = json!({ "normal": true, "holo": true });
    foil["variants_detailed"] = Value::Null;
    assert_eq!(
        read_in("SV8a", "zh-tw", &foil),
        ["Standard Set*", "Standard Set Foil"]
    );
}

#[test]
fn what_tcgdex_has_wrong_of_one_english_card_is_put_right() {
    let card = |number: &str, name: &str, rarity: &str| {
        json!({
            "localId": number, "name": name, "rarity": rarity,
            "variants": { "normal": true, "reverse": true },
            "variants_detailed": [{ "type": "normal" }, { "type": "reverse" }],
        })
    };
    for (set, number, name, rarity) in [
        ("sm2", "124", "Told", "Uncommon"),
        ("sm2", "130", "Told", "Uncommon"),
        ("sm3", "116", "Told", "Uncommon"),
        ("xy10", "111a", "Told", "Ultra Rare"),
        ("dp1", "120", "Empoleon LV.X", "Rare"),
        ("dp1", "121", "Infernape LV.X", "Rare"),
        ("dp1", "122", "Torterra LV.X", "Rare"),
        // Another card of one of these sets, and the same number of another.
        ("dp1", "123", "Told", "Rare"),
        ("sm3", "124", "Told", "Rare"),
    ] {
        let sent = card(number, "Told", "Rare");
        let right = card(number, name, rarity);
        for language in ["en", "EN"] {
            let place = Place {
                language,
                ..of(set)
            };
            assert_eq!(variants::corrected(&sent, place), Some(right.clone()));
            // What is right already stays.
            assert_eq!(variants::corrected(&right, place), Some(right.clone()));
        }
        // Another language has a name and a rarity of its own.
        for language in ["fr", "de", "ja"] {
            let place = Place {
                language,
                ..of(set)
            };
            assert_eq!(variants::corrected(&sent, place), Some(sent.clone()));
        }
    }
}

#[test]
fn a_corrected_name_is_recorded_and_what_tcgdex_sent_is_kept() {
    let set = json!({ "id": "dp1", "name": "Diamond", "cards": [] }).to_string();
    let set = Set::read(&set).unwrap();
    let card = json!({
        "id": "dp1-120", "localId": "120", "name": "Empoleon", "rarity": "Rare",
        "variants": { "holo": true },
    });
    for (language, name) in [("en", "Empoleon LV.X"), ("fr", "Empoleon")] {
        let plan = Plan {
            language: language.into(),
            ..plan()
        };
        let payloads = plan.payloads(&profile(), &set, "https://api.tcgdex.net/1", &card);
        let [told] = payloads.unwrap().try_into().unwrap();
        assert_eq!(told["catalogHashMaterial"]["normalized"]["name"], name);
        assert!(
            told.to_string()
                .contains(&format!(r#""printedProductName":"{name}""#))
        );
        assert_eq!(told["sourcePayload"]["name"], "Empoleon");
    }
}

#[test]
fn what_is_no_version_on_the_list_of_versions_names_none() {
    let odd =
        json!([42, { "type": "holo", "pricing": 1 }, true, "ab", "", ["a", 1], { "type": 5 }]);
    let sent = json!({
        "id": "SM12a-11", "localId": "11", "name": "Odd", "rarity": "None",
        "variants": { "holo": true }, "variants_detailed": odd,
    });
    let read = |id: &str, language: &str, sent: &Value| {
        let set = json!({ "id": id, "name": "Set", "cards": [] }).to_string();
        let plan = Plan {
            language: language.into(),
            ..plan()
        };
        let set = Set::read(&set).unwrap();
        plan.payloads(&profile(), &set, "https://api.tcgdex.net/1", sent)
    };
    let [told] = read("sv1", "en", &sent).unwrap().try_into().unwrap();
    assert_eq!(told["variant"]["sourceKey"], "holo");
    assert_eq!(told["card"]["variants_detailed"], odd);
    let kept = json!([{}, { "type": "holo" }, {}, { "0": "a", "1": "b" }, {}, { "0": "a", "1": 1 }, { "type": 5 }]);
    assert_eq!(told["sourcePayload"]["variants_detailed"], kept);
    // This card's finish is corrected on all of them.
    let [told] = read("SM12a", "ja", &sent).unwrap().try_into().unwrap();
    let holo = json!({ "type": "holo" });
    let all = json!([
        holo, { "type": "holo", "pricing": 1 }, holo, { "0": "a", "1": "b", "type": "holo" },
        holo, { "0": "a", "1": 1, "type": "holo" }, holo,
    ]);
    assert_eq!(told["card"]["variants_detailed"], all);
    assert_eq!(told["sourcePayload"]["variants_detailed"], kept);

    let with = |member: &str, value: Value| {
        let mut sent = sent.clone();
        sent[member] = value;
        sent
    };
    for none in [json!(false), json!(0), json!("")] {
        let [told] = read("sv1", "en", &with("image", none))
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(told["imageBaseUrl"], Value::Null);
    }
    for unread in [
        with("image", json!(5)),
        with("variants_detailed", json!([null])),
        // Its characters would come apart.
        with("variants_detailed", json!(["\u{1f0cf}"])),
    ] {
        assert_eq!(read("sv1", "en", &unread), None);
    }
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
fn a_card_that_tcgdex_has_no_picture_of_has_that_of_pokemon_tcg_data() {
    let pictured = |image: Value| {
        let about = json!({ "id": "ecard2", "name": "Aquapolis", "cards": [] }).to_string();
        let card = json!({
            "id": "ecard2-H01", "localId": "H01", "name": "Ampharos", "image": image,
            "variants": { "normal": true, "reverse": true },
        });
        let set = Set::read(&about).unwrap();
        let payloads = plan().payloads(&profile(), &set, "https://api.tcgdex.net/1", &card);
        let [first, second] = payloads.unwrap().try_into().unwrap();
        assert!(first["imageDisclaimer"].is_null());
        let said = second["imageDisclaimer"].as_str().unwrap();
        let of = said.split_once(" provides one image for this").unwrap().0;
        let [base, urls] = ["imageBaseUrl", "sourceImageUrls"].map(|of| first[of].clone());
        (base, urls, of.to_owned())
    };
    // The address is that of the file itself.
    let there = json!("https://images.pokemontcg.io/ecard2/H1_hires.png");
    let told = (there.clone(), json!([there]), "Pokemon TCG Data".into());
    assert_eq!(pictured(Value::Null), told);
    let named = "https://assets.tcgdex.net/en/ecard/ecard2/H01";
    let urls = json!([format!("{named}/high.webp")]);
    assert_eq!(
        pictured(named.into()),
        (named.into(), urls, "TCGDex".into())
    );
}

#[test]
fn a_print_has_its_own_picture_where_there_is_one() {
    let about = json!({ "id": "sv08.5", "name": "Prismatic Evolutions", "cards": [] }).to_string();
    let image = "https://assets.tcgdex.net/en/sv/sv08.5/001";
    let card = json!({
        "id": "sv08.5-001", "localId": "001", "name": "Exeggcute", "image": image,
        "variants": { "normal": true, "reverse": true },
    });
    let set = Set::read(&about).unwrap();
    let payloads = plan().payloads(&profile(), &set, "https://api.tcgdex.net/1", &card);
    let [ordinary, reverse] = payloads.unwrap().try_into().unwrap();
    let own = pictures::of_print("sv8pt5-1rh");
    for (payload, base, url) in [
        (ordinary, image, format!("{image}/high.webp")),
        (reverse, own.as_str(), own.clone()),
    ] {
        assert_eq!(payload["imageBaseUrl"], base);
        assert_eq!(payload["sourceImageUrls"], json!([url]));
        assert!(payload["imageDisclaimer"].is_null());
    }

    // Nobody has a picture of this one, and the one most like it says so.
    let about = json!({ "id": "base1", "name": "Base Set", "cards": [] }).to_string();
    let card = json!({
        "id": "base1-8", "localId": "8", "name": "Machamp", "variants": { "holo": true },
    });
    let set = Set::read(&about).unwrap();
    let payloads = plan().payloads(&profile(), &set, "https://api.tcgdex.net/1", &card);
    let machamp = payloads.unwrap().remove(0);
    assert_eq!(machamp["imageBaseUrl"], pictures::of_print("base1-8u"));
    let said = machamp["imageDisclaimer"].as_str().unwrap();
    assert!(
        said.starts_with("There is no image of this print."),
        "{said}"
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
