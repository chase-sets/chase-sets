use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::{
    CountAccountSlot, CurrentCountError, CurrentCountReads, LatestDebit, LatestObservation,
    OptionCacheQuery, OptionCacheRow, RetainedDebitQuery, read_current_count,
};
use serde_json::{Value, json, value::to_raw_value};

const AT: i64 = 1_797_360_000_000; // 2026-12-15T18:40:00Z
const FRESH: &str = "2026-12-15T18:35:00.000Z";
const NEWER: &str = "2026-12-15T18:36:00.000Z";
const EXPIRES: &str = "2026-12-15T18:45:00.000Z";
const SLOT: &str = "9fd28355e07e136fee997307b06d4780cc30acdf1281ad937609930c7cc76d50";
const QUERY_KEY: &str = "28582b3afb14e69f58a496a5d840d0331409296bb76a16c50aa76c9080482f39";
const CACHE_KEY: &str = "sha256:d9532a02c14469a1c429be1555b7ef16407e0131c4c71879fa59732e9a42bd23";

fn query() -> Value {
    json!({
        "providerKey": "scrydex", "environment": "unit", "accountRevision": "runtime",
        "profileKey": "test-profile", "profileVersion": "v1", "unitKey": "test-unit",
        "kind": "cards", "languageCode": "en", "parentValue": "test-set", "productDomain": "lorcana",
        "requestFingerprint": "7d02d00c".repeat(8),
    })
}

fn debit(query: &Value, at: &str) -> Value {
    json!({
        "query": query, "observedAt": at, "expiresAt": EXPIRES,
        "validationKind": "page-1-count", "sourceId": "debit-a",
        "totalCount": 2, "pageSize": 1, "returnedPage": 1, "returnedItemCount": 1,
    })
}

fn cache() -> OptionCacheRow {
    OptionCacheRow {
        cache_key: CACHE_KEY.into(),
        provider_key: "scrydex".into(),
        profile_key: "test-profile".into(),
        profile_version: "v1".into(),
        ingestion_unit_key: "test-unit".into(),
        query_kind: "cards".into(),
        language_code: "en".into(),
        parent_value: "test-set".into(),
        items: json!([{
            "providerKey": "scrydex", "queryKind": "cards", "value": "a", "label": "a",
            "description": null, "parentValue": null, "imageUrl": null, "metadata": {},
        }]),
        item_count: 1,
        total_count: Some(1),
        page_size: Some(250),
        fetched_at: FRESH.into(),
        expires_at: EXPIRES.into(),
        stale_until: EXPIRES.into(),
    }
}

#[derive(Default)]
struct Reads {
    cache: Option<OptionCacheRow>,
    evidence: Option<Value>,
    cache_key: Option<String>,
    debit_bindings: Option<[String; 2]>,
    debit_error: bool,
}

impl CurrentCountReads for Reads {
    type Error = &'static str;

    async fn retained_option_cache(
        &mut self,
        query: OptionCacheQuery,
    ) -> Result<Option<OptionCacheRow>, Self::Error> {
        self.cache_key = Some(query.binding().into());
        Ok(self.cache.take())
    }

    async fn retained_latest_debit(
        &mut self,
        query: RetainedDebitQuery<'_>,
    ) -> Result<LatestObservation, Self::Error> {
        self.debit_bindings = Some(query.bindings().map(str::to_owned));
        if self.debit_error {
            return Err("session closed");
        }
        Ok(LatestObservation {
            read_at_ms: AT,
            debit: Some(LatestDebit {
                event_id: "debit-a".into(),
                result: self.evidence.take().map(|value| {
                    to_raw_value(&json!({"outcome": "complete", "evidence": value})).unwrap()
                }),
            }),
        })
    }
}

fn run(reads: &mut Reads, query: &Value) -> Result<Option<Value>, CurrentCountError<&'static str>> {
    let slot = CountAccountSlot::from_configuration("unit", "runtime");
    match pin!(read_current_count(reads, &slot, query, || AT))
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synchronous test adapter waited"),
    }
}

#[test]
fn uses_the_incumbent_keys_and_cache_wins_only_on_a_tie_or_when_newer() {
    for (at, expected) in [(FRESH, "complete-cache"), (NEWER, "page-1-count")] {
        let query = query();
        let evidence = debit(&query, at);
        let mut reads = Reads {
            cache: Some(cache()),
            evidence: Some(evidence.clone()),
            ..Default::default()
        };
        let actual = run(&mut reads, &query).unwrap().unwrap();
        assert_eq!(actual["validationKind"], expected);
        assert_eq!(reads.cache_key.as_deref(), Some(CACHE_KEY));
        assert_eq!(reads.debit_bindings.unwrap(), [SLOT, QUERY_KEY]);
        if expected == "complete-cache" {
            assert_eq!(
                actual,
                json!({
                    "query": query, "validationKind": expected, "sourceId": CACHE_KEY,
                    "observedAt": FRESH, "expiresAt": EXPIRES, "totalCount": 1, "pageSize": 250,
                })
            );
        } else {
            assert_eq!(actual, evidence);
        }
    }
}

#[test]
fn non_lorcana_cache_omits_the_fingerprint_but_the_debit_binding_keeps_it() {
    let mut query = query();
    query["requestFingerprint"] = json!("a".repeat(64));
    let mut reads = Reads {
        cache: Some(cache()),
        ..Default::default()
    };
    let evidence = run(&mut reads, &query).unwrap().unwrap();
    assert_eq!(evidence["sourceId"], CACHE_KEY);
    assert_eq!(reads.cache_key.as_deref(), Some(CACHE_KEY));
    assert_ne!(reads.debit_bindings.unwrap()[1], QUERY_KEY);
}

#[test]
fn the_lorcana_predicate_fingerprint_is_required_before_any_cache_lookup() {
    let mut query = query();
    query["unitKey"] = json!("scrydex:lorcana:single-card:source-observation-import");
    query["parentValue"] = json!("Chapter \"One\"");
    let mut reads = Reads::default();
    assert_eq!(run(&mut reads, &query), Ok(None));
    assert_eq!(reads.cache_key, None);
    assert!(reads.debit_bindings.take().is_some());

    query["requestFingerprint"] =
        json!("1e72241a213de43735ed3bda9fd4cf22d856ca00ad4cb783bb37d657b0a59803");
    assert_eq!(run(&mut reads, &query), Ok(None));
    assert_eq!(
        reads.cache_key.as_deref(),
        Some("sha256:2dd1132647ff62d67925d23dac01fa9cc65836154d7e4f3d858a5f08d3993848")
    );
}

#[test]
fn invalid_cache_and_unrelated_or_missing_latest_debit_are_not_count_evidence() {
    let query = query();
    let mut partial = cache();
    partial.total_count = Some(2);
    let mut foreign = cache();
    foreign.profile_key = "another-profile".into();
    let mut malformed = cache();
    malformed.items[0]["metadata"] = Value::Null;
    let mut stale = cache();
    stale.expires_at = "2026-12-15T18:39:59.999Z".into();
    for cache in [partial, foreign, malformed, stale] {
        let mut bad_debit = debit(&query, NEWER);
        bad_debit["sourceId"] = json!("other-debit");
        let mut reads = Reads {
            cache: Some(cache),
            evidence: Some(bad_debit),
            ..Default::default()
        };
        assert_eq!(run(&mut reads, &query), Ok(None));
    }
    let mut reads = Reads::default();
    assert_eq!(run(&mut reads, &query), Ok(None));
    assert!(reads.debit_bindings.is_some());
}

#[test]
fn malformed_queries_do_not_read_and_transaction_errors_do_not_use_cache_fallback() {
    let query = query();
    let mut invalid = query.clone();
    invalid["requestFingerprint"] = json!("too-short");
    let mut reads = Reads {
        cache: Some(cache()),
        debit_error: true,
        ..Default::default()
    };
    assert_eq!(
        run(&mut reads, &invalid),
        Err(CurrentCountError::InvalidQuery)
    );
    assert_eq!(reads.cache_key, None);
    assert_eq!(reads.debit_bindings, None);
    assert_eq!(
        run(&mut reads, &query),
        Err(CurrentCountError::Storage("session closed"))
    );
}
