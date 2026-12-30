use serde_json::{Value, json};

use crate::import::{Asked, Planned, plan as import};
use crate::mapping::Mapping;
use crate::profile::Profile;
use crate::{Unplanned, game, plan};

mod text;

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
fn a_provider_that_has_to_be_asked_is_named() {
    let unit = "scrydex:pokemon:single-card:source-observation-import";
    let profiles = [profile(unit, &["expansion"])];
    let planned = plan(&scope("set"), &[mapping(unit)], &profiles);
    assert_eq!(planned, Err(Unplanned::Asks(unit.to_owned())));
    // One without coordinates is blocked before anybody is asked.
    assert!(plan(&scope("set"), &[], &profiles).is_ok());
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
}
