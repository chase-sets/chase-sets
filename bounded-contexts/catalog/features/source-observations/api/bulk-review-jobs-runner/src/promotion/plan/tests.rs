use super::*;
use crate::promotion::item::tests::entries;

fn snapshot() -> Value {
    json!({
        "identityFingerprint": "f",
        "syncRunIds": ["r"],
        "identity": { "scopeRecordId": "Scope", "languageCode": "en", "collectorNumber": " 7 " },
        "membership": [{ "observationId": "o1", "providerKey": "scrydex" }],
        "matches": { "catalogItemId": null, "productIds": ["p"] },
        "conflicts": [],
        "warnings": [],
        "proposedCatalogItemFacts": { "name": " Card ", "rarity": "Rare", "setName": "Base" },
        "fieldProvenance": [{ "fieldPath": "catalogItem.rarity", "value": "Rare" }],
        "proposedExternalCatalogItemReferences": [
            { "providerKey": "scrydex", "externalKey": "c-1", "evidence": 1 },
        ],
        "proposedExternalProductReferences": [{
            "providerKey": "tcgplayer", "externalKey": "9", "reviewEvidence": null,
            "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }],
        }],
    })
}

fn catalog() -> Value {
    json!({
        "blueprintId": "bpr", "blueprintKey": "pokemon-card-single", "categoryId": "ctg",
        "fields": [
            {
                "fieldPath": "catalogItem.name", "fieldId": "name",
                "valueKind": "localized-text", "factKey": "name", "required": true,
            },
            {
                "fieldPath": "catalogItem.rarity", "fieldId": "rarity",
                "valueKind": "raw", "factKey": "rarity",
            },
            {
                "fieldPath": "catalogItem.inkColor", "fieldId": "ink",
                "valueKind": "raw", "factKey": "inkColor",
            },
            {
                "fieldPath": "catalogItem.expansionName", "fieldId": "set",
                "valueKind": "reference-record", "referenceRecordId": "rec", "required": true,
            },
        ],
    })
}

struct Case {
    snapshot: Value,
    catalog: Value,
    choices: Vec<Value>,
    assets: Option<Value>,
}

impl Case {
    fn new() -> Self {
        Self {
            snapshot: snapshot(),
            catalog: catalog(),
            choices: Vec::new(),
            assets: None,
        }
    }

    fn draft(&self, mode: Mode) -> Result<Draft, Refusal> {
        let wanted = Wanted {
            candidate: "cand",
            snapshot: &self.snapshot,
            item: "cat_1",
            mode,
            catalog: &self.catalog,
            assets: self.assets.as_ref(),
            choices: &self.choices,
        };
        wanted.draft()
    }
}

fn kinds(commands: &[Value]) -> Vec<&str> {
    commands.iter().filter_map(|of| text(of, "type")).collect()
}

fn identity(status: &'static str, missing: &[&str], template: Option<&str>) -> Identity {
    Identity {
        language: "en".into(),
        title: "Card".into(),
        subtitle: None,
        template: template.map(|key| (key.into(), "blueprint".into(), Some("bpr".into()))),
        hash: "hash".into(),
        status,
        missing: missing.iter().map(|token| (*token).to_owned()).collect(),
    }
}

fn made() -> Item {
    let commands = Case::new().draft(Mode::Create).unwrap().commands;
    let written = Item::default().decide_all(&commands).unwrap();
    Item::read(&entries(written)).unwrap()
}

#[test]
fn a_new_item_is_made_from_all_the_candidate_says() {
    let mut case = Case::new();
    case.assets = Some(json!({
        "productAssetSets": [{ "a": 1 }], "imageUrls": ["u"], "diagnosticCode": "none",
    }));
    let draft = case.draft(Mode::Create).unwrap();
    let expected = [
        "CreateCatalogItem",
        "AssignBlueprintToCatalogItem",
        "SetCatalogItemFieldValue",
        "SetCatalogItemFieldValue",
        "SetCatalogItemFieldValue",
        "AssignCatalogItemToCategory",
        "SetCatalogItemImageUrls",
        "SetCatalogItemProductAssetSets",
        "LinkExternalCatalogItemReference",
        "LinkExternalProductReference",
    ];
    assert_eq!(kinds(&draft.commands), expected);
    let create = json!({
        "type": "CreateCatalogItem", "itemId": "cat_1", "languageCode": "en",
        "title": localized("Card"), "subtitle": localized("Base #7"), "description": localized(""),
    });
    assert_eq!(js::stringify(&draft.commands[0]), js::stringify(&create));
    // The name's field keeps the blanks its title loses.
    assert_eq!(draft.commands[2]["value"], localized(" Card "));
    assert_eq!(draft.commands[4]["value"], json!({ "referenceId": "rec" }));
    let assets = json!({ "imageUrls": ["u"], "productAssetSets": [{ "a": 1 }] });
    assert_eq!(
        js::stringify(&draft.change["assetPlan"]),
        js::stringify(&assets)
    );

    let named = draft.named(&Item::default()).unwrap();
    assert_eq!(
        (named.title.as_str(), named.subtitle.as_deref()),
        ("Card", Some("Base #7"))
    );
    assert_eq!(named.fields.len(), 3);
    assert_eq!(named.categories, ["ctg"]);

    let resolved = identity("resolved", &[], Some("t"));
    let planned = draft.clone().planned(&Item::default(), &resolved).unwrap();
    assert_eq!(
        kinds(&planned.commands)[expected.len()..],
        ["SetCatalogItemImageFallback"]
    );
    let mut other = resolved;
    other.hash = "other".into();
    let other = draft.planned(&Item::default(), &other).unwrap();
    assert_ne!(planned.fingerprint, other.fingerprint);
}

#[test]
fn an_item_that_is_there_is_told_again_or_only_joined() {
    let case = Case::new();
    let item = made();
    let refresh = case.draft(Mode::Refresh).unwrap();
    let kinds_of = kinds(&refresh.commands);
    assert_eq!(kinds_of[0], "ReviseCatalogItemMetadata");
    assert!(!kinds_of.contains(&"AssignCatalogItemToCategory"));
    let named = refresh.named(&item).unwrap();
    assert_eq!(named.fields.len(), 3);
    assert_eq!(named.blueprint, Blueprint::Id("bpr".into()));
    let bare = json!({
        "type": "ReviseCatalogItemMetadata", "languageCode": "en", "title": localized("Bare"),
        "subtitle": null,
    });
    let bare = super::named(Mode::Refresh, "cat", &[bare], &item).unwrap();
    assert_eq!((bare.title.as_str(), bare.subtitle), ("Bare", None));

    let link = case.draft(Mode::Link).unwrap();
    let expected = [
        "LinkExternalCatalogItemReference",
        "LinkExternalProductReference",
    ];
    assert_eq!(kinds(&link.commands), expected);
    let resolved = identity("resolved", &[], Some("t"));
    let planned = link.planned(&item, &resolved).unwrap();
    assert_eq!(kinds(&planned.commands), expected);
    let told = refresh.named(&Item::default()).unwrap_err().code;
    let code = "promotion-plan-blocked:missing-catalog-item-target";
    assert_eq!(told.as_deref(), Some(code));
}

#[test]
fn an_item_keeps_the_card_back_it_has() {
    let mut item = made();
    let back = card_back("pokemon-card-single", "en").unwrap();
    let resolved = identity("resolved", &[], Some("t"));
    let ends = |item: &Item| {
        let draft = Case::new().draft(Mode::Refresh).unwrap();
        let planned = draft.planned(item, &resolved).unwrap();
        planned.commands.last().cloned().unwrap()
    };
    assert_eq!(ends(&item), back);
    item.told["imageFallback"] = back["imageFallback"].clone();
    assert_ne!(ends(&item), back);
}

#[test]
fn each_reason_against_a_plan_is_told_after_the_first() {
    let mut case = Case::new();
    case.snapshot["conflicts"] = json!([
        { "code": "a", "severity": "blocking", "message": "One.", "fieldPath": "catalogItem.rarity" },
        { "code": "b", "severity": "warning", "message": "Two." },
    ]);
    case.snapshot["proposedExternalProductReferences"] = json!([
        { "providerKey": "Scrydex", "externalKey": "C-1", "selectedOptions": [] },
    ]);
    let told = case.draft(Mode::Create).unwrap_err();
    let code = "promotion-plan-blocked:candidate-has-blocking-conflicts";
    assert_eq!(told.code.as_deref(), Some(code));
    let words = "One. External reference 'Scrydex:C-1' cannot be both an External Catalog Item Reference and an External Product Reference. External Product Reference 'Scrydex:C-1' requires selected Options so it resolves a Product.";
    assert_eq!(told.words, format!("{code}: {words}"));

    // The first of them answered, the others are left.
    case.choices = vec![json!({
        "conflictCode": "a", "fieldPath": "catalogItem.rarity", "chosenValue": null,
    })];
    let told = case.draft(Mode::Create).unwrap_err().code;
    let code = "promotion-plan-blocked:conflicting-external-reference-level";
    assert_eq!(told.as_deref(), Some(code));
    case.snapshot["proposedExternalProductReferences"] = json!([]);
    // A choice of nothing clears the field.
    let draft = case.draft(Mode::Create).unwrap();
    let rarity = draft.commands.iter().find(|of| of["fieldId"] == "rarity");
    assert_eq!(rarity.unwrap()["value"], Value::Null);
}

#[test]
fn a_record_that_was_chosen_as_it_is_stays() {
    let mut case = Case::new();
    let path = "catalogItem.expansionName";
    case.snapshot["conflicts"] = json!([{
        "code": "set", "severity": "blocking", "fieldPath": path, "message": "Which?",
        "existingValue": ["old"], "proposedValue": "new",
    }]);
    case.choices = vec![json!({ "conflictCode": "set", "fieldPath": path, "chosenValue": "old" })];
    let sets = |draft: Draft| draft.commands.iter().any(|of| of["fieldId"] == "set");
    assert!(!sets(case.draft(Mode::Refresh).unwrap()));
    // A new Item has no record to keep, so the choice settles nothing.
    assert!(case.draft(Mode::Create).is_err());
    case.choices[0]["chosenValue"] = "new".into();
    assert!(sets(case.draft(Mode::Refresh).unwrap()));
}

#[test]
fn an_item_whose_name_lacks_something_is_not_planned() {
    let told = |identity: Identity| {
        let draft = Case::new().draft(Mode::Create).unwrap();
        draft.planned(&Item::default(), &identity).unwrap_err()
    };
    let code = "promotion-plan-blocked:display-identity-unresolvable";
    for (identity, reason, words) in [
        (
            identity("degraded", &["rarity"], Some("t")),
            "unresolved-title-tokens",
            "Matched template has unresolved title tokens.",
        ),
        (
            identity("degraded", &["template"], None),
            "no-targeted-template",
            "No display template targets this item.",
        ),
        (
            identity("degraded", &["set"], None),
            "missing-required-fields",
            "Targeted template is missing required fields.",
        ),
    ] {
        let told = told(identity);
        assert_eq!(told.words, format!("{code}: {words}"));
        assert_eq!(told.identity.unwrap()["templateReason"], reason);
    }
}

#[test]
fn a_card_back_is_of_its_game() {
    let of = |blueprint, language| {
        let back = card_back(blueprint, language)?["imageFallback"].take();
        Some(format!(
            "{} {} {}",
            text(&back, "url")?,
            text(&back, "alt")?,
            text(&back, "usage")?
        ))
    };
    let japanese =
        "/fake-cdn/assets/pokemon-card-back.png Pokemon TCG Japanese card back permanent";
    assert_eq!(of("pokemon-card-single", "ja").as_deref(), Some(japanese));
    let sealed = "/fake-cdn/assets/magic-card-back.svg Magic: The Gathering card back loading-only";
    assert_eq!(of("magic-sealed-product", "ja").as_deref(), Some(sealed));
    assert_eq!(of("figure", "en"), None);
}
