use super::*;
use crate::usage::tests::{after, checked, refused};
use catalog_control_plane_readiness::scrydex_usage_cache::CreditState;

const CARDS: &str = "tcgplayer:mtg:single-card:source-observation-import";
pub const POKEMON: &str = "tcgdex:pokemon:single-card:source-observation-import";

pub fn version(unit: &str, version: &str) -> Version {
    Version {
        provider: unit.split(':').next().unwrap().to_owned(),
        version: version.to_owned(),
        unit: unit.to_owned(),
        name: Some("Its name".into()),
        connector: Some("json-api".into()),
        imports: true,
        in_force: true,
    }
}

pub fn all(
    versions: &[Version],
    usage: &Usage,
    settings: &[(&str, &str)],
) -> Result<Value, Failed> {
    let setting = |name: &str| {
        let found = settings.iter().find(|(known, _)| *known == name);
        found.map(|(_, value)| (*value).to_owned())
    };
    let controls = Controls::read(setting).unwrap();
    let times = ("2027-01-01T00:00:00.000Z", "2027-01-05T10:00:00.000Z");
    told(versions, &controls, usage, times)
}

fn units<'a>(told: &'a Value, provider: &str) -> Vec<&'a Value> {
    let units = told["units"].as_array().unwrap().iter();
    units.filter(|one| one["providerKey"] == provider).collect()
}

#[test]
fn the_units_of_two_providers_are_the_stored_versions() {
    let usage = after(vec![checked(CreditState::Available)], None);
    let stored = [
        version(POKEMON, "9"),
        version(CARDS, "3"),
        version(CARDS, "2"),
        version("tcgplayer:mtg:accessory", "1"),
    ];
    let told = all(&stored, &usage, &[]).unwrap();
    let providers = told["units"].as_array().unwrap().iter();
    let mut providers: Vec<_> = providers
        .map(|one| one["providerKey"].as_str().unwrap())
        .collect();
    providers.dedup();
    assert_eq!(
        providers,
        [
            "reference-cards",
            "tcgdex",
            "tcgplayer",
            "mtgjson",
            "lorcanajson",
            "lorcast",
            "scryfall",
            "ygoprodeck",
            "ygojson",
            "scrydex"
        ]
    );
    let tcgdex = units(&told, TCGDEX);
    assert_eq!(tcgdex[0]["profileVersion"], "9");
    let says = "TCGdex JSON transport is configured for json-api.";
    assert_eq!(tcgdex[0]["diagnostics"][0]["message"], says);
    let tcgplayer = units(&told, TCGPLAYER);
    let versions: Vec<_> = tcgplayer.iter().map(|one| &one["profileVersion"]).collect();
    assert_eq!(versions, ["3", "2", "1"]);
    assert_eq!(tcgplayer[0]["displayName"], "Its name");
    assert_eq!(tcgplayer[0]["observationFacts"], 1);
    assert_eq!(tcgplayer[0]["transportReadiness"], "blocked");
    // Nobody wrote a fixture for it.
    assert_eq!(tcgplayer[2]["observationFacts"], 0);
    assert_eq!(
        tcgplayer[2]["ingestionPurpose"],
        "source-observation-import"
    );
    assert_eq!(told["providerUsage"][0]["remainingCredits"], 900);
    assert!(!told.to_string().contains(".0,"));
    assert_eq!(told["generatedAt"], "2027-01-05T10:00:00.000Z");
    assert_eq!(
        told["rolloutControls"]["generatedAt"],
        "2027-01-01T00:00:00.000Z"
    );
}

#[test]
fn tcgdex_needs_one_version_in_force_that_imports() {
    let usage = after(vec![checked(CreditState::Available)], None);
    let not_importing = Version {
        imports: false,
        ..version(POKEMON, "1")
    };
    let draft = Version {
        in_force: false,
        ..version(POKEMON, "2")
    };
    assert!(all(&[draft], &usage, &[]).is_err());
    assert!(all(&[not_importing], &usage, &[]).is_err());
    let two = [version(POKEMON, "2"), version(POKEMON, "1")];
    assert!(all(&two, &usage, &[]).is_err());
}

#[test]
fn a_unit_of_scrydex_stands_as_its_account_does() {
    let stored = [version(POKEMON, "9")];
    let known = |usage: &Usage| {
        let told = all(&stored, usage, &[]).unwrap();
        let units = units(&told, SCRYDEX);
        assert_eq!(units.len(), 5);
        let first = units[0];
        let member = |name: &str| first[name].as_str().unwrap_or("none").to_owned();
        [
            member("credentialReadiness"),
            member("credentialReadinessState"),
            member("transportReadiness"),
        ]
    };
    let usage = after(vec![checked(CreditState::Available)], None);
    assert_eq!(known(&usage), ["ready", "configured", "ready"]);
    let usage = after(vec![refused("credential-invalid")], None);
    assert_eq!(known(&usage), ["blocked", "invalid", "blocked"]);
    let usage = after(vec![refused("adapter-authentication-failed")], None);
    assert_eq!(known(&usage), ["blocked", "unknown", "blocked"]);
    let usage = after(vec![refused("provider-rate-limited")], None);
    assert_eq!(known(&usage), ["ready", "configured", "ready"]);
    let usage = Usage::without_a_key();
    assert_eq!(known(&usage), ["blocked", "missing", "blocked"]);
    let told = all(&stored, &usage, &[]).unwrap().to_string();
    assert!(!told.contains(CONFIGURED) && told.contains(r#""code":"credential-missing""#));
}

#[test]
fn what_the_settings_stop_is_told_of_the_unit() {
    let usage = after(vec![checked(CreditState::Available)], None);
    let stored = [version(POKEMON, "9")];
    let stops = [("CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS", "scryfall")];
    let told = all(&stored, &usage, &stops).unwrap();
    let stopped = units(&told, "scryfall")[0];
    assert_eq!(stopped["transportReadiness"], "blocked");
    let last = stopped["diagnostics"].as_array().unwrap().last().unwrap();
    assert_eq!(last["code"], "catalog-integration-rollout-control-denied");
    assert_eq!(units(&told, "lorcast")[0]["transportReadiness"], "ready");
}
