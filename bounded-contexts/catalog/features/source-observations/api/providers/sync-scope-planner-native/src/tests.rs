use serde_json::{Value, json};

use crate::import::{Asked, Planned, plan as import};
use crate::mapping::{Coordinates, Listed, Mapping};
use crate::profile::Profile;
use crate::scrydex::{Count, Counts, Kind, counts};
use crate::{game, plan as planned_with, plan_for_page};

mod text;

fn plan(scope: &Value, of: &[Mapping], by: &[Profile]) -> Result<Value, &'static str> {
    planned_with(scope, of, by, &Counts::new())
}

const TCGDEX: &str = "tcgdex:pokemon:single-card:source-observation-import";

fn profile(unit: &str, scopes: &[&str]) -> Profile {
    let provider = unit.split(':').next();
    Profile {
        unit: unit.to_owned(),
        record: json!({
            "providerKey": provider, "profileKey": "cards", "profileVersion": "v1",
            "active": true, "lifecycle": "active",
            "profile": {
                "status": "active", "displayName": "Cards", "supportedScopes": scopes,
                "capabilities": ["source-observation-import", "catalog-item-promotion"],
            },
        }),
    }
}

fn scope(kind: &str) -> Value {
    json!({
        "scopeVersion": "catalog-sync-scope-v2", "productDomain": "pokemon",
        "reference": { "kind": kind, "scopeRecordId": "scope_one" },
    })
}

fn mapping(unit: &str) -> Mapping {
    Mapping {
        scope_record_id: "scope_one".into(),
        provider_key: unit.split(':').next().unwrap().into(),
        unit_key: unit.into(),
        set_id: Some("base1".into()),
        mapping_id: "mapping".into(),
        mapping_version: "now".into(),
        ..Mapping::default()
    }
}

#[test]
fn a_mapped_set_is_ready_and_an_unmapped_one_is_blocked() {
    let profiles = [profile(TCGDEX, &["expansion"])];
    let ready = plan(&scope("set"), &[mapping(TCGDEX)], &profiles).unwrap();
    assert_eq!(ready["status"], "ready");
    assert_eq!(ready["units"][0]["childExecutionScope"]["setId"], "base1");
    // TCGdex does not say how many requests a set takes.
    assert_eq!(ready["estimate"]["estimateState"], "estimate-unavailable");
    let blocked = plan(&scope("set"), &[], &profiles).unwrap();
    assert_eq!(blocked["startAllowed"], false);
    assert_eq!(
        blocked["blockers"][0]["code"],
        "provider-scope-mapping-missing"
    );
}

#[test]
fn a_paid_import_says_how_many_requests_a_counted_set_takes() {
    let unit = "scrydex:one-piece:single-card:source-observation-import";
    let mut own = profile(unit, &["expansion"]);
    let listed = json!(["source-observation-import", "provider-option-query"]);
    own.record["profile"]["capabilities"] = listed;
    own.record["profile"]["optionQueries"] = json!([{ "queryKind": "cards" }]);
    let mut scope = scope("set");
    scope["productDomain"] = json!("one-piece");
    let (mappings, profiles) = ([mapping(unit)], [own]);
    let blind = plan(&scope, &mappings, &profiles).unwrap();
    // It still starts, and says that its number is not known.
    assert_eq!(blind["startAllowed"], true);
    let estimate = &blind["units"][0]["estimate"];
    assert_eq!(estimate["estimateState"], "estimate-unavailable");
    assert_eq!(estimate["usageCheckState"], "unknown");
    let wanted = Count {
        unit: unit.into(),
        profile_key: "cards".into(),
        profile_version: "v1".into(),
        kind: Kind::OnePieceCards,
        language: "en".into(),
        set: "base1".into(),
    };
    assert_eq!(counts(&blind, &profiles), [wanted]);

    for (total, requests) in [(0, 1), (250, 1), (251, 2)] {
        let count = json!({ "totalCount": total, "pageSize": 250 });
        let counts = Counts::from([(unit.to_owned(), count)]);
        let counted = planned_with(&scope, &mappings, &profiles, &counts).unwrap();
        assert_eq!(counted["estimate"]["totalEstimatedRequestCount"], requests);
        let paid = &counted["estimate"]["creditConsumingProviders"][0];
        assert_eq!(paid["unitKeys"], json!([unit]));
    }
    // Two versions that could have counted it leave none that did.
    let twice = [profiles[0].clone(), profiles[0].clone()];
    assert_eq!(counts(&blind, &twice), []);
}

#[test]
fn a_mapping_of_another_language_gives_no_coordinates() {
    let mut mapping = mapping(TCGDEX);
    mapping.language_code = Some("ja".into());
    let mut scope = scope("set");
    scope["languageCode"] = json!("en");
    let planned = plan(&scope, &[mapping], &[profile(TCGDEX, &["expansion"])]).unwrap();
    assert_eq!(planned["status"], "blocked");
}

const CARDS: &str = "tcgplayer:one-piece:single-card:source-observation-import";
const CHOSEN: &str = "scrydex:one-piece:sealed-product:source-observation-import";

/// The units of a plan for a set of which one unit was chosen, with what the scope needs them for.
fn beside_the_chosen(is_page: bool, language: &str, excluded: &[&str], own: Mapping) -> Value {
    let mut scope = scope("expansion");
    scope["productDomain"] = json!("one-piece");
    scope["languageCode"] = json!(language);
    scope["providerParticipation"] =
        json!({ "selectedUnitKeys": [CHOSEN], "excludedUnitKeys": excluded });
    let others = "scrydex:one-piece:single-card:source-observation-import";
    let profiles = [CHOSEN, others, CARDS].map(|unit| profile(unit, &["expansion"]));
    let mappings = [mapping(CHOSEN), mapping(others), own];
    let plan = if is_page { plan_for_page } else { planned_with };
    let plan = plan(&scope, &mappings, &profiles, &Counts::new()).unwrap();
    let units = plan["units"].as_array().unwrap().iter();
    units
        .map(|unit| json!([unit["unitKey"], unit["requirement"]]))
        .collect()
}

/// As the mapping of a set the marketplace lists is read.
fn listed() -> Mapping {
    Mapping {
        set_id: None,
        set_name: Some("Romance Dawn".into()),
        language_code: Some("en".into()),
        sealed_coordinates: Some(Coordinates {
            product_line_id: 68,
            set_name_id: 3188,
            search_name: "Romance Dawn".into(),
        }),
        ..mapping(CARDS)
    }
}

#[test]
fn a_set_s_own_page_has_the_unit_for_its_cards_beside_the_chosen_one() {
    assert_eq!(
        beside_the_chosen(true, "en", &[], listed()),
        json!([[CHOSEN, "required"], [CARDS, "optional"]])
    );
    let alone = json!([[CHOSEN, "required"]]);
    let without_a_set = Mapping {
        sealed_coordinates: None,
        ..listed()
    };
    for (why, units) in [
        ("no page", beside_the_chosen(false, "en", &[], listed())),
        (
            "excluded",
            beside_the_chosen(true, "en", &[CARDS], listed()),
        ),
        ("no set", beside_the_chosen(true, "en", &[], without_a_set)),
        ("language", beside_the_chosen(true, "ja", &[], listed())),
    ] {
        assert_eq!(units, alone, "{why}");
    }
}

#[test]
fn a_set_asks_for_products_only_where_the_mapping_is_of_its_language() {
    let sealed = "tcgplayer:pokemon:sealed-product:source-observation-import";
    let profiles = [TCGDEX, sealed].map(|unit| profile(unit, &["expansion"]));
    let of = |language: &str, chosen: &[&str]| {
        let own = Mapping {
            language_code: Some(language.into()),
            ..mapping(TCGDEX)
        };
        let coordinates = Coordinates {
            product_line_id: 3,
            set_name_id: 604,
            search_name: "Base Set".into(),
        };
        let mapped = Mapping {
            sealed_coordinates: Some(coordinates),
            ..Mapping {
                unit_key: sealed.into(),
                provider_key: "tcgplayer".into(),
                ..listed()
            }
        };
        let mut scope = scope("set");
        scope["languageCode"] = json!(language);
        if !chosen.is_empty() {
            scope["providerParticipation"] = json!({ "selectedUnitKeys": chosen });
        }
        let plan = plan(&scope, &[own, mapped], &profiles).unwrap();
        let units = plan["units"].as_array().unwrap().iter();
        let units: Vec<_> = units.map(|unit| unit["unitKey"].clone()).collect();
        (json!(units), plan["startAllowed"] == true)
    };
    assert_eq!(of("en", &[]), (json!([TCGDEX, sealed]), true));
    assert_eq!(of("ja", &[]), (json!([TCGDEX]), true));
    // Who names the unit is told why it cannot be asked.
    assert_eq!(of("ja", &[sealed]), (json!([sealed]), false));
}

#[test]
fn units_of_two_forms_start_together_where_the_scope_names_none() {
    let others = "scrydex:one-piece:single-card:source-observation-import";
    let chosen = [CHOSEN, others];
    let profiles = [CHOSEN, others, CARDS].map(|unit| profile(unit, &["expansion"]));
    let mappings = [mapping(CHOSEN), mapping(others), listed()];
    let of = |form: Option<&str>| {
        let mut scope = scope("set");
        scope["productDomain"] = json!("one-piece");
        scope["languageCode"] = json!("en");
        scope["productForm"] = json!(form);
        scope["providerParticipation"] = json!({ "selectedUnitKeys": chosen });
        let plan = plan_for_page(&scope, &mappings, &profiles, &Counts::new()).unwrap();
        let units = plan["units"].as_array().unwrap();
        let eligible = units
            .iter()
            .filter(|unit| unit["eligibility"] == "eligible");
        (units.len(), eligible.count(), plan["startAllowed"] == true)
    };
    assert_eq!(of(None), (3, 3, true));
    assert_eq!(of(Some("sealed-product")), (2, 1, false));
}

#[test]
fn a_mapping_without_a_product_line_is_of_the_game_of_its_unit() {
    let sets = [Listed {
        unit: CARDS.into(),
        clean: "Romance Dawn".into(),
        label: "OP01: Romance Dawn".into(),
        line: Some("68".into()),
        id: Some("3188".into()),
    }];
    let of = |line: Option<&str>| Mapping {
        product_line_id: line.map(str::to_owned),
        ..listed()
    };
    for line in [None, Some(""), Some("68")] {
        assert!(of(line).names_a_set_of(68), "{line:?}");
        let found = of(line).found(68, &sets).unwrap();
        assert_eq!((found.product_line_id, found.set_name_id), (68, 3188));
    }
    assert!(!of(Some("3")).names_a_set_of(68));
}

#[test]
fn a_set_name_is_no_code() {
    let asked = |provider: &str, unit: &str, set: &str| {
        let asked = Asked {
            set_id: None,
            set_name: Some(set),
        };
        matches!(import(provider, unit, asked), Planned::Import(_))
    };
    let lorcast = |set: &str| asked("lorcast", "lorcast:lorcana:set:reference-data", set);
    for code in ["7", "123", "D23", "abc", "P1"] {
        assert!(lorcast(code), "{code}");
    }
    for name in ["1234", "abcd", "D2345", "1D", "The First Chapter", "D 1"] {
        assert!(!lorcast(name), "{name}");
    }
    let ygojson = |set: &str| asked("ygojson", "ygojson:yugioh:set:reference-data", set);
    assert!(ygojson("0a1B2c3d-0000-4000-8000-00000000000f"));
    assert!(!ygojson("0a1B2c3d-0000-4000-8000-00000000000g"));
    assert!(!ygojson("0a1b2c3d000040008000-00000000000f"));
}

#[test]
fn a_unit_key_names_its_game_and_what_it_asks() {
    let (sets, sealed) = (
        "tcgplayer:mtg:single-card:source-observation-import",
        "tcgplayer:mtg:sealed-product:source-observation-import",
    );
    assert!(game::is_of_domain(sets, " Magic "));
    assert!(!game::is_of_domain("x:chess:set", "chess"));
    assert_eq!(game::set_names_line(sets), Some(1));
    assert_eq!(game::sealed_line(sealed), Some(1));
    assert_eq!(game::cards_line(sets), None);
    let cards = "tcgplayer:pokemon:single-card:source-observation-import";
    assert_eq!(game::cards_line(cards), Some(3));
}
