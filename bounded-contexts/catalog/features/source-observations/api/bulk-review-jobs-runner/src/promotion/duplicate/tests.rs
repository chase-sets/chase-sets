use super::*;
use crate::promotion::{
    author::tests::revision,
    tests::{World, done},
};

const FIELDS: &str = "deterministic-one-piece-catalog-item-field-match";

fn profile(rules: Value) -> Value {
    json!({ "providerKey": "scrydex", "duplicatePreventionMapping": { "rules": rules } })
}

fn verdict(world: &mut World, rules: Value, facts: Value) -> Verdict {
    let profile = profile(rules);
    let fields = json!({ "set": "f_set", "cardNumber": "f_number", "cardName": "f_name" });
    let revision = revision(facts);
    let card = Card::new(&profile, &fields, &revision, &HashSet::new(), None).unwrap();
    done(card.resolve(world)).unwrap()
}

fn rule(kind: &str) -> Value {
    json!({ "ruleKey": kind, "matchKind": kind })
}

#[test]
fn the_first_rule_that_finds_an_item_decides() {
    let rules = json!([
        rule("exact-external-catalog-item-reference"),
        rule("exact-external-product-reference"),
        rule("source-observation-link"),
    ]);
    let facts = json!({
        "languageCode": "EN",
        "externalCatalogItemReferences": [
            { "providerKey": " P ", "externalKey": "A" }, { "providerKey": "p", "externalKey": "a " },
        ],
    });
    let mut world = World::default();
    assert_eq!(
        verdict(&mut world, rules.clone(), facts.clone()),
        Verdict::None
    );
    assert_eq!(world.asked, ["Item p a", "link scrydex en:card-1"]);
    world.linked = Some("cat_1".into());
    let one = Verdict::Matched("cat_1".into());
    assert_eq!(verdict(&mut world, rules.clone(), facts.clone()), one);
    world.held = vec!["cat_2".into(), "cat_3".into(), "cat_2".into()];
    let two = |words: &str| {
        let items = ["cat_2", "cat_3"].map(str::to_owned);
        Verdict::Stopped(items.to_vec(), words.into())
    };
    let words =
        "Multiple Catalog Items match this Source Observation's external catalog item references.";
    assert_eq!(
        verdict(&mut world, rules.clone(), facts.clone()),
        two(words)
    );
    let mut profile = profile(rules);
    profile["duplicatePreventionMapping"]["ambiguousCandidatePolicy"] = "review-only".into();
    let (fields, revision) = (json!({}), revision(facts));
    let card = Card::new(&profile, &fields, &revision, &HashSet::new(), None).unwrap();
    let words = "Duplicate-prevention rule 'exact-external-catalog-item-reference' needs review before promotion: candidate Catalog Items cat_2, cat_3.";
    assert_eq!(done(card.resolve(&mut world)).unwrap(), two(words));
}

#[test]
fn an_id_two_cards_have_is_not_looked_for() {
    let profile = profile(json!([rule("exact-external-catalog-item-reference")]));
    let revision = revision(json!({
        "languageCode": "en",
        "externalCatalogItemReferences": [{ "providerKey": "P", "externalKey": "A" }],
    }));
    let shared = HashSet::from([r#"["item","p","a"]"#.to_owned()]);
    let fields = json!({});
    let card = Card::new(&profile, &fields, &revision, &shared, None).unwrap();
    let mut world = World::default();
    assert_eq!(done(card.resolve(&mut world)).unwrap(), Verdict::None);
    assert!(world.asked.is_empty());
}

fn fielded() -> Value {
    json!({
        "matchKind": FIELDS, "normalizedKind": "one-piece-card-print",
        "referenceRecord": { "typeKey": "set", "keyPath": "setName", "targetFieldKey": "set" },
        "fieldMatches": [
            { "fieldKey": "cardNumber", "valuePath": "cardNumber" },
            { "fieldKey": "cardName", "valuePath": "name", "valueTransform": "localized-text" },
        ],
        "printIdentity": { "referenceKeyPrefix": "Card-", "artVariantFieldKey": "art" },
    })
}

fn print() -> Value {
    json!({
        "kind": "one-piece-card-print", "languageCode": "en", "name": "N", "cardNumber": " 007 ",
        "setName": "Romance Dawn!",
    })
}

fn known() -> World {
    World {
        rows: vec![crate::promotion::tests::Row {
            id: "rec",
            of: "set",
            key: "romance-dawn",
            attributes: json!({}),
            is_open: false,
        }],
        fielded: vec!["cat_1".into()],
        ..World::default()
    }
}

#[test]
fn a_card_is_known_by_its_fields_and_its_set() {
    let mut world = known();
    world.prints = vec![Print {
        item: "cat_1".into(),
        ..Print::default()
    }];
    let one = Verdict::Matched("cat_1".into());
    assert_eq!(verdict(&mut world, json!([fielded()]), print()), one);
    let asked = concat!(
        r#"en [{"fieldId":"f_number","value":"7"},"#,
        r#"{"fieldId":"f_name","value":{"defaultLocale":"en","values":{"en":"N"}}},"#,
        r#"{"fieldId":"f_set","value":{"referenceId":"rec"}}]"#
    );
    assert_eq!(world.asked, [asked, "scrydex card- en:card- art"]);
    // A field that is not there would leave a wider search.
    let mut nameless = print();
    nameless["name"] = Value::Null;
    assert_eq!(
        verdict(&mut world, json!([fielded()]), nameless),
        Verdict::None
    );
    let mut other = print();
    other["setName"] = "Unknown".into();
    assert_eq!(
        verdict(&mut world, json!([fielded()]), other),
        Verdict::None
    );
}

#[test]
fn an_unlimited_print_is_also_looked_for_by_its_former_name() {
    let rule = json!({
        "matchKind": "deterministic-pokemon-card-field-match", "normalizedKind": "pokemon-card",
        "referenceRecord": { "typeKey": "set", "keyPath": "setName", "targetFieldKey": "set" },
        "fieldMatches": [
            { "fieldKey": "cardNumber", "valuePath": "cardNumber" },
            { "fieldKey": "cardName", "valuePath": "cardVariantLabel" },
        ],
    });
    let asked = |label: &str| {
        let mut world = known();
        let mut facts = print();
        facts["kind"] = "pokemon-card".into();
        facts["cardVariantLabel"] = label.into();
        let one = Verdict::Matched("cat_1".into());
        assert_eq!(verdict(&mut world, json!([rule]), facts), one);
        world.asked
    };
    let names = |label: &str| {
        let asked = asked(label);
        let named = |name: &&str| {
            let value = format!(r#"{{"fieldId":"f_name","value":"{name}"}}"#);
            asked.iter().any(|asked| asked.contains(&value))
        };
        let known = [
            "Unlimited",
            "Unlimited Foil",
            "Standard Set",
            "Standard Set Foil",
        ];
        (asked.len(), known.into_iter().filter(named).collect())
    };
    let none: Vec<&str> = Vec::new();
    assert_eq!(names("Unlimited"), (2, vec!["Unlimited", "Standard Set"]));
    assert_eq!(
        names("Unlimited Foil"),
        (2, vec!["Unlimited Foil", "Standard Set Foil"])
    );
    assert_eq!(names("Standard Set"), (1, vec!["Standard Set"]));
    assert_eq!(names("1st Edition"), (1, none));
}

#[test]
fn another_printing_of_a_card_is_another_item() {
    let mut world = known();
    let mut foil = print();
    foil["cardVariantKey"] = "1".into();
    let mut told = |items: &[&str], art: Value, facts: &Value| {
        world.prints = vec![Print {
            item: "cat_1".into(),
            items: items.iter().map(|key| (*key).to_owned()).collect(),
            art,
            ..Print::default()
        }];
        verdict(&mut world, json!([fielded()]), facts.clone())
    };
    let plain = print();
    let one = Verdict::Matched("cat_1".into());
    let stopped = |why: &str| {
        let words = format!("Review before promoting scrydex card-1: Catalog Item cat_1 {why}.");
        Verdict::Stopped(vec!["cat_1".into()], words)
    };
    let unlinked = "holds no scrydex print reference, so the printed fields cannot show it is card-1; link its scrydex card reference to reuse it";
    assert_eq!(told(&["card-1"], json!("alt"), &plain), one);
    assert_eq!(told(&["card-1:foil"], Value::Null, &plain), Verdict::None);
    assert_eq!(
        told(&["card-12"], Value::Null, &plain),
        stopped("holds scrydex print card-12, not card-1")
    );
    assert_eq!(
        told(&["card-1", "card-1:foil"], Value::Null, &plain),
        stopped("holds scrydex print card-1:foil, not card-1")
    );
    // An Item that says nothing of its printing can only be the plain one.
    assert_eq!(told(&[], Value::Null, &plain), one);
    assert_eq!(
        told(&[], json!("alt"), &plain),
        stopped(&format!("records art \"alt\" but {unlinked}"))
    );
    assert_eq!(
        told(&[], Value::Null, &foil),
        stopped(&format!("does not say which printing it is and {unlinked}"))
    );
}

#[test]
fn an_item_another_rule_finds_has_to_be_the_same_printing() {
    let mut world = World {
        linked: Some("cat_1".into()),
        prints: vec![Print {
            item: "cat_1".into(),
            links: vec!["en:card-1:foil".into()],
            ..Print::default()
        }],
        ..World::default()
    };
    let rules = json!([rule("source-observation-link"), fielded()]);
    let words = "Review before promoting scrydex card-1: Catalog Item cat_1 holds scrydex print en:card-1:foil, not card-1.";
    let stopped = Verdict::Stopped(vec!["cat_1".into()], words.into());
    assert_eq!(verdict(&mut world, rules.clone(), print()), stopped);
    world.prints[0].links = vec!["en:card-1".into()];
    assert_eq!(
        verdict(&mut world, rules, print()),
        Verdict::Matched("cat_1".into())
    );
}

#[test]
fn what_somebody_should_look_at_ends_the_search_and_stops_nothing() {
    let sealed = json!({
        "matchKind": "sealed-product-match", "normalizedKind": "pokemon-sealed-product",
        "productFormPath": "sealedProductForm", "sealedValues": ["box"], "fieldMatches": [],
    });
    let mut world = World {
        linked: Some("cat_1".into()),
        ..World::default()
    };
    let rules = json!([sealed, rule("source-observation-link")]);
    let mut product = json!({
        "kind": "pokemon-sealed-product", "languageCode": "en", "sealedProductForm": "box",
    });
    assert_eq!(
        verdict(&mut world, rules.clone(), product.clone()),
        Verdict::None
    );
    product["sealedProductForm"] = "tin".into();
    assert_eq!(
        verdict(&mut world, rules, product),
        Verdict::Matched("cat_1".into())
    );

    let mut barcode = rule("barcode-gtin-match");
    barcode["barcodePaths"] = json!(["barcode"]);
    let mut bridge = rule("bridge-provider-reference");
    bridge["bridgeReferenceProviderKeys"] = json!(["p"]);
    let rules = json!([barcode, bridge, rule("source-observation-link")]);
    let of = |facts: Value| verdict(&mut world.clone(), rules.clone(), facts);
    assert_eq!(
        of(json!({ "languageCode": "en", "barcode": 12 })),
        Verdict::None
    );
    let bridged = json!({
        "languageCode": "en",
        "externalCatalogItemReferences": [{ "providerKey": "P", "externalKey": "a" }],
    });
    assert_eq!(of(bridged), Verdict::None);
    assert_eq!(
        of(json!({ "languageCode": "en" })),
        Verdict::Matched("cat_1".into())
    );
}

#[test]
fn a_draft_that_was_only_begun_is_found_by_its_tags() {
    let partial = json!({
        "matchKind": "partial-draft-pokemon-card-field-match", "normalizedKind": "pokemon-card",
        "requiredTags": [
            { "kind": "profile-provider-key" },
            { "kind": "static", "value": "" },
            { "kind": "template", "template": "no:{n}", "values": { "n": "cardNumber" } },
        ],
        "fieldMatches": [{ "fieldKey": "cardNumber", "valuePath": "cardNumber" }],
    });
    let mut world = World {
        drafted: Some("cat_1".into()),
        ..World::default()
    };
    let card = json!({ "kind": "pokemon-card", "languageCode": "en", "cardNumber": "000" });
    assert_eq!(
        verdict(&mut world, json!([partial]), card),
        Verdict::Matched("cat_1".into())
    );
    let asked = r#"en ["scrydex","no:0"] [{"fieldId":"f_number","value":"0"}]"#;
    assert_eq!(world.asked, [asked]);
}
