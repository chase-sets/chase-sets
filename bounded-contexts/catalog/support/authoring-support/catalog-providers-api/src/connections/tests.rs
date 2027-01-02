use super::*;
use crate::{
    tells_connections,
    units::tests::{POKEMON, all, version},
    usage::{
        Usage,
        tests::{after, checked, refused},
    },
};
use catalog_control_plane_readiness::scrydex_usage_cache::CreditState;

fn rows(usage: &Usage) -> Vec<Value> {
    connected(all(&[version(POKEMON, "9")], usage, &[]).unwrap()).unwrap()
}

/// What is told of the key for Scrydex, and how it stands.
fn scrydex(usage: &Usage) -> [String; 2] {
    let rows = rows(usage);
    let row = rows.iter().find(|row| row["id"] == "scrydex").unwrap();
    ["credentialReadiness", "health"].map(|name| row[name].as_str().unwrap().to_owned())
}

#[test]
fn a_row_says_of_each_provider_how_it_stands() {
    let rows = rows(&after(vec![checked(CreditState::Available)], None));
    let ids: Vec<_> = rows.iter().map(|row| row["id"].as_str().unwrap()).collect();
    assert!(ids.is_sorted() && ids.contains(&"tcgdex"), "{ids:?}");
    let told = rows.iter().find(|row| row["id"] == "scrydex").unwrap();
    assert_eq!(
        told.to_string(),
        concat!(
            r#"{"id":"scrydex","provider":"scrydex","capability":"catalog-integration","owner":"catalog","#,
            r#""accountId":null,"credentialReadiness":"configured","health":"ready","#,
            r#""observedAt":"2027-01-05T10:00:00.000Z","#,
            r#""freshness":{"freshWithinSeconds":15,"staleAfterSeconds":60,"unavailableAfterSeconds":300},"#,
            r#""destination":{"routeId":"provider-detail","href":"/catalog/providers/scrydex"}}"#,
        )
    );
}

#[test]
fn a_key_that_the_last_check_refused_or_that_is_not_there_is_not_configured() {
    let once_well = || checked(CreditState::Available);
    for (code, says) in [
        ("credential-invalid", "invalid"),
        ("adapter-authentication-failed", "unknown"),
    ] {
        for checks in [vec![refused(code)], vec![once_well(), refused(code)]] {
            assert_eq!(scrydex(&after(checks, None)), [says, "blocked"], "{code}");
        }
    }
    assert_eq!(scrydex(&Usage::without_a_key()), ["missing", "blocked"]);
    // These say nothing of the key.
    for (code, health) in [
        ("provider-rate-limited", "degraded"),
        ("scrydex-credit-exhausted", "blocked"),
    ] {
        let usage = after(vec![refused(code)], None);
        assert_eq!(scrydex(&usage), ["configured", health], "{code}");
    }
}

/// As in the TypeScript: a check that failed for another reason says nothing of the key, and the one before it is
/// forgotten.
#[test]
fn only_the_last_check_says_how_the_key_is() {
    for (code, health) in [
        ("provider-degraded", "degraded"),
        ("provider-rate-limited", "degraded"),
        ("scrydex-credit-exhausted", "blocked"),
    ] {
        let usage = after(vec![refused("credential-invalid"), refused(code)], None);
        assert_eq!(scrydex(&usage), ["configured", health], "{code}");
    }
}

#[test]
fn a_host_tells_of_the_providers_with_a_key_or_where_there_is_none() {
    const STAGING: (&str, &str) = ("DEPLOYMENT_ENVIRONMENT", "staging");
    const KEY: [(&str, &str); 2] = [("SCRYDEX_API_KEY", "a"), ("SCRYDEX_TEAM_ID", "b")];
    const MISSING: (&str, &str) = ("NATIVE_SCRYDEX_CREDENTIALS", "missing");
    const PRESENT: (&str, &str) = ("NATIVE_SCRYDEX_CREDENTIALS", "present");
    let tells = |parts: &[&[(&str, &str)]]| {
        tells_connections(|name| {
            let mut all = parts.iter().flat_map(|part| part.iter());
            let found = all.find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        })
    };
    for settings in [
        &[&KEY[..], &[STAGING]][..],
        &[&KEY, &[STAGING, PRESENT]],
        &[&KEY, &[("DEPLOYMENT_ENVIRONMENT", "production")]],
        &[&[MISSING]],
        // Nobody is asked, so no check has to be kept.
        &[&[MISSING, ("DEPLOYMENT_ENVIRONMENT", "production")]],
        // One without the other is no key to ask with.
        &[&[MISSING, KEY[0]]],
        &[&[MISSING, KEY[0], (KEY[1].0, " ")]],
    ] {
        assert!(tells(settings), "{settings:?}");
    }
    for settings in [
        &[&[][..]][..],
        &[&[STAGING]],
        // There is a key, and this host cannot say whether it is good.
        &[&[STAGING, PRESENT]],
        &[&[STAGING, KEY[0]]],
        // A check is kept in neither.
        &[&KEY],
        &[&KEY, &[("DEPLOYMENT_ENVIRONMENT", "preview")]],
        &[&KEY, &[STAGING, MISSING]],
        &[&[("NATIVE_SCRYDEX_CREDENTIALS", "none")]],
        &[&[MISSING, ("CATALOG_INTEGRATION_WORKER_MODE", "sometimes")]],
    ] {
        assert!(!tells(settings), "{settings:?}");
    }
}
