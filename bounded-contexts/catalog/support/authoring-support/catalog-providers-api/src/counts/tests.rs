use super::{selected::wanted, *};
use chase_sets_api_mounts::{Body, Commits, Hosted, Limits, Params, sites::TRUSTS_PROXY};
use chase_sets_catalog_sync_scope_planner::{profile::Profile, scrydex::Kind};
use chase_sets_event_store::{self as store, Pool};
use http::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Map;
use std::{collections::HashMap, sync::Arc, time::Duration};

const CARDS: &str = "scrydex:one-piece:single-card:source-observation-import";

fn sites(trusts_proxy: &str) -> Sites {
    let limits = store::Limits {
        connections: 1,
        idle: Duration::ZERO,
        wait: Duration::from_millis(50),
        idle_transaction: None,
    };
    let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
    let settings = HashMap::from([(TRUSTS_PROXY.name, trusts_proxy.to_owned())]);
    let limits = Arc::new(Limits::new(pool));
    Sites::of(&Hosted::new(HashMap::new(), settings, limits))
}

fn call(headers: &[(&'static str, &'static str)]) -> Call {
    let headers = headers.iter().map(|(name, value)| {
        let name = HeaderName::from_static(name);
        (name, HeaderValue::from_static(value))
    });
    Call {
        caller: None,
        params: Params::default(),
        query: Query::parse(None),
        headers: HeaderMap::from_iter(headers),
        body: Body::empty(),
        trace: None,
        commits: Commits::default(),
    }
}

fn acting(role: &str) -> Acting {
    Acting {
        membership_id: "mbr_1".into(),
        role_key: role.into(),
        session_id: None,
        withheld: Vec::new(),
        grant_id: None,
        signed_in_at: None,
        scopes: None,
    }
}

#[tokio::test]
async fn counts_are_asked_for_by_an_administrator_on_the_own_site() {
    let admitted = |method: &Method, role: Option<&str>, headers: &[_], proxy: &str| {
        let acting = role.map(acting);
        is_admitted(method, &call(headers), acting.as_ref(), sites(proxy))
    };
    let admin = Some(PLATFORM_ADMIN);
    let host = ("host", "admin.test");
    let own = ("origin", "http://admin.test");
    assert!(admitted(&Method::POST, admin, &[host, own], ""));
    assert!(!admitted(&Method::POST, admin, &[host], ""));
    for origin in ["https://admin.test", "http://other.test", "null"] {
        assert!(!admitted(
            &Method::POST,
            admin,
            &[host, ("origin", origin)],
            ""
        ));
    }
    for (site, is_let_in) in [("cross-site", false), ("same-site", true)] {
        let headers = [host, own, ("sec-fetch-site", site)];
        assert_eq!(admitted(&Method::POST, admin, &headers, ""), is_let_in);
    }
    for role in [None, Some("owner")] {
        assert!(!admitted(&Method::POST, role, &[host, own], ""));
        assert!(!admitted(&Method::GET, role, &[host, own], ""));
    }
    // What only reads is told wherever it is asked from.
    assert!(admitted(&Method::GET, admin, &[host], ""));

    let forwarded = [
        ("host", "api.test"),
        ("x-forwarded-host", "admin.test"),
        own,
    ];
    assert!(admitted(&Method::POST, admin, &forwarded, "true"));
    assert!(!admitted(&Method::POST, admin, &forwarded, ""));
}

fn told<T>(stop: Result<T, Stop>) -> (StatusCode, Value) {
    match stop {
        Err(Stop::Told(answer)) => (answer.status, answer.body),
        Err(Stop::Failed(failed)) => panic!("{failed:?}"),
        Ok(_) => panic!("nothing was refused"),
    }
}

#[test]
fn a_quote_is_asked_for_with_a_selection_and_a_whole_cap() {
    for (sent, cap) in [
        (json!({ "selection": 1 }), None),
        (json!({ "selection": 1, "cap": 0 }), Some(0.0)),
        (json!({ "selection": 1, "cap": 12.0 }), Some(12.0)),
        (json!({ "cap": 10_000, "selection": 1 }), Some(10_000.0)),
    ] {
        let Ok(read) = asked(&sent) else {
            panic!("{sent} is refused");
        };
        assert_eq!(read, (&json!(1), cap), "{sent}");
    }
    for sent in [
        json!(null),
        json!([]),
        json!("selection"),
        json!({ "selection": 1, "more": 1 }),
        json!({ "selection": 1, "cap": null }),
        json!({ "selection": 1, "cap": "5" }),
        json!({ "selection": 1, "cap": 1.5 }),
        json!({ "selection": 1, "cap": -1 }),
        json!({ "selection": 1, "cap": 10_001 }),
    ] {
        let (status, body) = told(asked(&sent));
        assert_eq!(status, StatusCode::BAD_REQUEST, "{sent}");
        assert_eq!(body["error"]["code"], "invalid-count-request", "{sent}");
    }
}

#[test]
fn a_selection_is_kept_as_it_was_sent() {
    let ids = json!({ "mode": "ids", "scopeRecordIds": [" csr_2 ", "csr_1", "csr_2"], "more": 1 });
    let kept = json!({ "mode": "ids", "scopeRecordIds": ["csr_2", "csr_1", "csr_2"] });
    assert_eq!(said(&ids), kept);
    let matching = json!({
        "mode": "matching-scope",
        "query": { "productDomain": " One-Piece ", "scopeKind": "", "more": 1 },
    });
    let kept = json!({
        "mode": "matching-scope",
        "query": { "productDomain": "One-Piece", "scopeKind": null, "languageCode": null },
    });
    assert_eq!(said(&matching).to_string(), kept.to_string());
}

fn members(value: Value) -> Map<String, Value> {
    let Value::Object(members) = value else {
        panic!("{value} has no members");
    };
    members
}

fn with(mut row: Map<String, Value>, changes: &[(&str, &str)]) -> Map<String, Value> {
    for (name, value) in changes {
        row.insert((*name).to_owned(), json!(value));
    }
    row
}

fn record() -> Map<String, Value> {
    members(json!({
        "scope_record_id": "csr_1", "product_domain": "one-piece", "scope_kind": "set",
    }))
}

fn mapping() -> Map<String, Value> {
    members(json!({
        "scope_record_id": "csr_1", "provider_key": "scrydex", "unit_key": CARDS,
        "disposition": "mapped", "set_id": " OP01 ", "set_name": "Romance Dawn",
    }))
}

fn profile(unit: &str, list: &str) -> Profile {
    Profile {
        unit: unit.to_owned(),
        record: json!({
            "providerKey": "scrydex", "profileKey": "scrydex-cards", "profileVersion": "v1",
            "active": true, "lifecycle": "active",
            "profile": {
                "status": "active",
                "capabilities": ["provider-option-query"],
                "supportedScopes": ["set-name"],
                "optionQueries": [{ "queryKind": list }],
            },
        }),
    }
}

#[test]
fn a_set_is_counted_by_the_one_profile_that_lists_it() {
    let own = [profile(CARDS, "cards")];
    let counted = |record: &_, mapping: &_, profiles: &[Profile]| {
        let Ok(count) = wanted(record, mapping, profiles) else {
            panic!("it is refused");
        };
        count
    };
    let count = counted(&record(), &mapping(), &own).unwrap();
    assert_eq!((count.unit.as_str(), count.set.as_str()), (CARDS, "OP01"));
    assert_eq!(count.profile_key, "scrydex-cards");
    assert_eq!(count.profile_version, "v1");
    assert!(count.kind == Kind::OnePieceCards);

    let sealed = "scrydex:one-piece:sealed-product:source-observation-import";
    let mapped = with(mapping(), &[("unit_key", sealed), ("set_id", " ")]);
    let count = counted(&record(), &mapped, &[profile(sealed, "sealed-products")]).unwrap();
    assert!(count.kind == Kind::OnePieceSealed);
    assert_eq!(count.set, "Romance Dawn");

    for changes in [
        [("provider_key", "tcgdex")],
        [("disposition", "no-equivalent")],
        [("unit_key", "scrydex:one-piece:set:reference-data")],
    ] {
        let none = counted(&record(), &with(mapping(), &changes), &own);
        assert!(none.is_none(), "{changes:?}");
    }
}

#[test]
fn a_set_that_cannot_be_counted_says_why() {
    let own = || vec![profile(CARDS, "cards")];
    let mut stopped = own();
    stopped[0].record["active"] = json!(false);
    let twice = [own(), own()].concat();
    let lorcana = "scrydex:lorcana:sealed-product:source-observation-import";
    for (reason, record_changes, mapping_changes, profiles) in [
        (
            "unsupported-product-domain",
            vec![("product_domain", "pokemon")],
            vec![],
            own(),
        ),
        (
            "unsupported-product-form",
            vec![("product_domain", "lorcana")],
            vec![("unit_key", lorcana)],
            own(),
        ),
        (
            "unexpected-unit-key",
            vec![("product_domain", "lorcana")],
            vec![],
            own(),
        ),
        (
            "active-option-query-profile-missing",
            vec![],
            vec![],
            stopped,
        ),
        (
            "active-option-query-profile-ambiguous",
            vec![],
            vec![],
            twice,
        ),
        (
            "profile-option-query-missing",
            vec![],
            vec![],
            vec![profile(CARDS, "sealed-products")],
        ),
        (
            "provider-set-id-missing",
            vec![],
            vec![("set_id", ""), ("set_name", "a \"b\"")],
            own(),
        ),
        (
            "provider-set-id-missing",
            vec![],
            vec![("set_id", "..")],
            own(),
        ),
        (
            "unsupported-scope-kind",
            vec![("scope_kind", "series")],
            vec![],
            own(),
        ),
    ] {
        let record = with(record(), &record_changes);
        let mapping = with(mapping(), &mapping_changes);
        let (status, body) = told(wanted(&record, &mapping, &profiles));
        assert_eq!(status, StatusCode::CONFLICT, "{reason}");
        assert_eq!(body["error"]["reason"], reason);
    }
}
