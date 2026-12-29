use super::*;
use crate::json::ordered;

fn is(value: Value) -> Value {
    json!({ "selector": { "kind": "constant", "value": value }, "redaction": "none" })
}

fn at(path: &str, is_required: bool) -> Value {
    let nulls = if is_required { "diagnostic" } else { "omit" };
    let selector =
        json!({ "kind": "path", "path": path, "required": is_required, "nullPolicy": nulls });
    json!({ "selector": selector, "redaction": "none" })
}

fn contract(kind: &str, fields: Value, material: Value) -> Contract {
    let contract = json!({
        "providerKey": "made", "profileKey": "cards", "profileVersion": "1", "displayName": "Made",
        "sourceObservation": {
            "observationId": at("id", true), "externalKey": at("key", true), "sourceUrl": is("https://made.test/1".into()),
            "sourceUpdatedAt": at("when", false), "sourcePayload": at(".", true),
        },
        "normalizedObservation": {
            "outputKind": kind, "languageCode": at("lang", true), "fields": fields, "hashMaterial": material,
        },
        "externalReferences": [], "duplicatePrevention": {},
    });
    Contract::read(&contract).unwrap()
}

fn sent() -> Value {
    json!({ "id": "o1", "key": " Card:1 ", "when": " 2006-10-06 ", "lang": "EN-us" })
}

#[test]
fn a_record_is_told_with_its_natural_keys() {
    let fields = json!({
        "setCode": is(" TSP ".into()), "cardNumber": is(" 007 ".into()),
        "mergeIdentity": is(json!({ "languageCode": "JA", "collectorNumber": "000", "list": [{ "setCode": "A" }] })),
        "externalCatalogItemReferences": is(json!([{ "externalKey": " K ", "providerKey": " TCG ", "x": 1 }])),
    });
    let material = is(json!({ "languageCode": "EN-us", "cardNumber": "0a1", "note": " as is " }));
    let made = contract("provider-product", fields, json!([material])).observation(&sent());
    let hashed = |text: &str| {
        Sha256::digest(text)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    assert_eq!(
        made.unwrap(),
        Observation {
            id: "o1".into(),
            external: "Card:1".into(),
            url: "https://made.test/1".into(),
            language: "en-US".into(),
            hash: hashed(r#"{"languageCode":"en-US","cardNumber":"0a1","note":" as is "}"#),
            updated_at: Some("2006-10-06".into()),
            normalized: json!({
                "kind": "provider-product", "languageCode": "en-US", "setCode": "tsp", "cardNumber": "7",
                "mergeIdentity": { "languageCode": "ja", "collectorNumber": "0", "list": [{ "setCode": "a" }] },
                "externalCatalogItemReferences": [{ "externalKey": "K", "providerKey": "tcg", "x": 1 }],
            }),
            payload: sent(),
        }
    );
    let several = contract(
        "provider-product",
        json!({}),
        json!([at("id", true), at("gone", false), is(1.into())]),
    );
    assert_eq!(
        several.observation(&sent()).unwrap().hash,
        hashed(r#"["o1",1]"#)
    );
}

#[test]
fn a_record_that_lacks_something_is_refused_with_all_of_it() {
    let of = |kind, fields, sent: Value| {
        contract(kind, fields, json!([]))
            .observation(&sent)
            .unwrap_err()
    };
    let told = |at: &str| {
        format!("Catalog provider 'made' source observation normalization failed at {at}")
    };
    let blank = "Provider mapping value must resolve to a non-empty string.";
    let sent_blank = json!({ "id": " ", "key": 5, "lang": "en", "when": {} });
    let when = "Provider mapping value must resolve to a string or null.";
    let places = "sourceObservation.observationId, sourceObservation.sourceUpdatedAt";
    assert_eq!(
        of("provider-product", json!({}), sent_blank),
        told(&format!("{places}: {blank} {when}"))
    );

    let fields = json!({ "name": is("A".into()), "setCode": is(" ".into()), "tcg": is("pokemon".into()), "imageUrls": is("a".into()), "cardNumber": is("1".into()) });
    let lacks = |member: &str, what: &str| {
        format!("Normalized observation field '{member}' must resolve to {what}.")
    };
    let words = [
        lacks("setCode", "a non-empty string"),
        lacks("setName", "a non-empty string"),
        lacks("tcg", "'magic'"),
        lacks("imageUrls", "an array"),
    ];
    let places = ["setCode", "setName", "tcg", "imageUrls"]
        .map(|member| format!("normalizedObservation.fields.{member}"));
    let refused = of("magic-card-print", fields, sent());
    assert_eq!(
        refused,
        told(&format!("{}: {}", places.join(", "), words.join(" ")))
    );

    let mut japanese = sent();
    japanese["lang"] = "jp".into();
    let words =
        r#"normalizedObservation.languageCode: Use the BCP 47 language code "ja" for Japanese."#;
    assert_eq!(of("provider-product", json!({}), japanese), told(words));
    let fields = json!({ "externalProductReferences": is(json!([{ "providerKey": "a" }])) });
    let words = "normalizedObservation.fields.externalProductReferences.0.externalKey: External reference externalKey must be a string.";
    assert_eq!(of("provider-product", fields, sent()), told(words));

    // Of what is hashed only the words are told.
    let material = json!([is(json!({ "languageCode": "x" }))]);
    let refused = contract("provider-product", json!({}), material).observation(&sent());
    assert_eq!(
        refused,
        Err("Locale codes must be valid BCP 47 language tags.".into())
    );

    // What is kept secret is told only by its place.
    let mut secret = at("gone", true);
    secret["redaction"] = "secret".into();
    let fields = json!({ "price": secret, "externalProductReferences": is(1.into()) });
    let words = "normalizedObservation.fields.price.selector.path, normalizedObservation.fields.externalProductReferences: External references must be an array.";
    assert_eq!(of("provider-product", fields, sent()), told(words));
}

#[test]
fn a_basic_land_has_the_rarity_of_its_publisher() {
    let of = |rarity: Value, set: &str, card: Value| {
        let fields = json!({
            "name": is("Forest".into()), "cardNumber": is("1".into()), "setCode": is(set.into()), "setName": is("A".into()),
            "rarity": is(rarity), "tcg": is("magic".into()), "imageUrls": is(json!([])),
        });
        let mut sent = sent();
        sent.as_object_mut()
            .unwrap()
            .extend(card.as_object().unwrap().clone());
        contract("magic-card-print", fields, json!([is(1.into())])).observation(&sent)
    };
    let line = |line: &str| json!({ "card": { "type_line": line } });
    let common = of("common".into(), "tsp", line("Land")).unwrap();
    for (set, card, is_land) in [
        ("tsp", line(" Basic Land \u{2014} forest "), true),
        ("khm", line("Basic Snow Land \u{2014} Island"), true),
        ("csp", line("Basic Snow Land \u{2014} Island"), false),
        ("ice", line("Basic Land \u{2014} Island"), true),
        ("tsp", line("Basic Land \u{2014} Wastes"), false),
        (
            "tsp",
            json!({ "card": { "type_line": null, "type": "Basic Land \u{2014} Plains" } }),
            true,
        ),
        (
            "tsp",
            json!({ "type_line": "Basic Land \u{2014} Swamp" }),
            true,
        ),
    ] {
        let made = of(" Common ".into(), set, card).unwrap();
        let rarity = if is_land { "land" } else { " Common " };
        assert_eq!(made.normalized["rarity"], rarity);
        assert_eq!(made.hash != common.hash, is_land);
    }
    let land = line("Basic Land \u{2014} Forest");
    assert_eq!(
        of("rare".into(), "tsp", land.clone()).unwrap().normalized["rarity"],
        "rare"
    );
    let refused = of(true.into(), "tsp", land).unwrap_err();
    assert!(refused.ends_with("Normalized observation field 'rarity' must resolve to a string."));
}

#[test]
fn a_day_that_does_not_exist_is_left_out() {
    let of = |when: Value| {
        let mut sent = sent();
        sent["when"] = when;
        let made = contract("provider-product", json!({}), json!([])).observation(&sent);
        made.unwrap().updated_at
    };
    for day in ["2006-10-06", "2006/10/06", "2006-10-06T10:00:00Z"] {
        assert_eq!(of(format!(" {day} ").into()).as_deref(), Some(day));
    }
    for wrong in [
        json!("2006-02-30"),
        json!("2006"),
        json!("soon"),
        json!(2006),
        json!(" "),
    ] {
        assert_eq!(of(wrong), None);
    }
    // It is told where the record is refused for something else.
    let mut wrong = sent();
    (wrong["id"], wrong["when"]) = (" ".into(), "2006-02-30".into());
    let told = contract("provider-product", json!({}), json!([])).observation(&wrong);
    assert_eq!(
        told.unwrap_err(),
        "Catalog provider 'made' source observation normalization failed at sourceObservation.observationId, sourceObservation.sourceUpdatedAt: Provider mapping value must resolve to a non-empty string. Provider mapping value must resolve to a date that exists or null."
    );
}

#[test]
fn a_name_that_was_set_aside_makes_a_card_another() {
    let of = |card: Value| {
        let mut sent = sent();
        sent["card"] = card;
        let made = contract("provider-product", json!({}), json!([is(1.into())]));
        made.observation(&sent).unwrap().hash
    };
    let plain = of(json!({}));
    for card in [json!(null), json!([]), json!({ UNREADABLE: null })] {
        assert_eq!(of(card), plain);
    }
    assert_eq!(
        of(json!({ UNREADABLE: "|A" })),
        hash(&json!([1, { "unreadableName": "|A" }]))
    );
}

#[test]
fn a_contract_is_known_by_what_it_maps() {
    let of = json!({
        "providerKey": "made", "profileKey": "cards", "profileVersion": "1", "displayName": "Made",
        "sourceObservation": { "observationId": is(1.into()), "externalKey": is(1.into()), "sourceUrl": is(1.into()), "sourceUpdatedAt": is(1.into()), "sourcePayload": is(1.into()) },
        "normalizedObservation": { "outputKind": "provider-product", "languageCode": is("en".into()), "fields": {}, "hashMaterial": [] },
        "externalReferences": [], "duplicatePrevention": {},
    });
    let seal = |of: &Value| Contract::read(&ordered(of.clone())).unwrap().fingerprint;
    let mut other = of.clone();
    other["displayName"] = "Other".into();
    assert_eq!(seal(&of), seal(&other));
    other["duplicatePrevention"] = json!({ "a": 1 });
    assert_ne!(seal(&of), seal(&other));
    other["sourceObservation"] = Value::Null;
    assert!(Contract::read(&other).is_none());
}
