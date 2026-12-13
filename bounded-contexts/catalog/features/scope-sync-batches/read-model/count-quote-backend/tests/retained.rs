use catalog_scope_sync_count_quote::{
    CountAcquisitionAuthority, CountAcquisitionMode, CountAcquisitionNext,
    CountAcquisitionPreflight, OrdinaryPeriodContinuation, QuoteOwner, QuoteRefused,
    ResolvedCountAcquisition, count_fingerprint, preflight_count_acquisition, verify_owned_quote,
};
use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};

mod projection;

const ID: &str = "00000000-0000-4000-8000-000000000001";
const OWNER: &str = "2347f24f100c6059dd5266e7dbb8f6b3f57230a7db77c54583b2a20ed7a96a87";
const INCUMBENT_SEAL: &str = "98b50c51621f84b4634f456c79cc624caf95b0fb3ec9a6d18abcde75f0033d42";

fn owner() -> QuoteOwner {
    QuoteOwner::from_admitted_context("tnt_test", "acc_test", "usr_test")
}

fn quote() -> Value {
    json!({
        "quoteId": ID,
        "membershipFingerprint": "synthetic-membership",
        "selection": { "search": "synthetic" },
        "authority": {"fingerprint": "synthetic-authority", "allowed": true, "headroom": null},
        "targets": [],
        "plannedCredits": 0,
        "cap": 1,
        "expiresAt": "2024-02-29T12:34:56.1234+23:59",
        "state": "quoted"
    })
}

fn query() -> Value {
    json!({
        "environment": "staging",
        "accountRevision": "synthetic",
        "providerKey": "scrydex",
        "productDomain": "one-piece",
        "profileKey": "synthetic",
        "profileVersion": "1",
        "unitKey": "synthetic-cards",
        "kind": "cards",
        "languageCode": "en",
        "parentValue": "synthetic-expansion",
        "requestFingerprint": "a".repeat(64)
    })
}

fn signed(mut quote: Value) -> Value {
    let encoded = quote.to_string();
    let fingerprint = count_fingerprint(from_str(&encoded).unwrap()).unwrap();
    quote["fingerprint"] = json!(fingerprint);
    quote
}

fn check(payload: Value, id: &str, owner: &QuoteOwner) -> Result<Value, QuoteRefused> {
    let json = payload.to_string();
    let raw: &RawValue = from_str(&json).unwrap();
    verify_owned_quote(Some(raw), id, owner).map(|quote| from_str(quote.get()).unwrap())
}

const AT_EXPIRY: i64 = 1_767_225_600_123;

fn preflight_quote() -> Value {
    let mut quote = quote();
    let first = query();
    let mut second = query();
    second["parentValue"] = json!("another-expansion");
    quote["targets"] = json!([
        { "scopeRecordId": "one", "query": first, "blocked": false, "source": {
            "query": first, "validationKind": "complete-cache", "sourceId": "retained-one",
            "totalCount": 7, "pageSize": 10, "observedAt": "2025-01-01T00:00:00Z",
            "expiresAt": "2025-01-01T00:15:00Z"
        }},
        { "scopeRecordId": "two", "query": second, "blocked": false, "source": null }
    ]);
    quote["plannedCredits"] = json!(1);
    quote["expiresAt"] = json!("2026-01-01T01:00:00.1239+01:00");
    quote
}

fn acquisition(
    stored_quote: Value,
    resolved: &Value,
    configure: impl FnOnce(&mut CountAcquisitionPreflight<'_>),
) -> Result<CountAcquisitionNext, QuoteRefused> {
    let stored = signed(stored_quote);
    let payload = to_raw_value(&json!({"owner": OWNER, "quote": stored})).unwrap();
    let raw = resolved
        .as_array()
        .unwrap()
        .iter()
        .map(|v| to_raw_value(v).unwrap())
        .collect::<Vec<_>>();
    let targets = raw.iter().map(Box::as_ref).collect::<Vec<_>>();
    let owner = owner();
    let mut input = CountAcquisitionPreflight {
        stored_payload: Some(&payload),
        owner: &owner,
        quote_id: ID,
        request_fingerprint: stored["fingerprint"].as_str().unwrap(),
        enabled: true,
        now_unix_ms: AT_EXPIRY,
        resolved: ResolvedCountAcquisition {
            membership_fingerprint: "synthetic-membership",
            targets: &targets,
        },
        authority: CountAcquisitionAuthority {
            allowed: true,
            fingerprint: "synthetic-authority",
        },
        mode: CountAcquisitionMode::Ordinary,
        has_period_gate: false,
    };
    configure(&mut input);
    preflight_count_acquisition(input)
}

#[test]
fn acquisition_revalidates_owner_request_expiry_membership_order_and_retained_source() {
    let quote = preflight_quote();
    let targets = &quote["targets"];
    let ordinary = CountAcquisitionNext::ApproveOrdinary;
    assert_eq!(acquisition(quote.clone(), targets, |_| {}), Ok(ordinary));
    assert_eq!(
        acquisition(quote.clone(), targets, |i| i.stored_payload = None),
        Err(QuoteRefused)
    );
    assert_eq!(
        acquisition(quote.clone(), targets, |i| i.quote_id = "wrong"),
        Err(QuoteRefused)
    );
    assert_eq!(
        acquisition(quote.clone(), targets, |i| i.request_fingerprint = "wrong"),
        Err(QuoteRefused)
    );
    assert_eq!(
        acquisition(quote.clone(), targets, |i| i.now_unix_ms += 1),
        Err(QuoteRefused)
    );
    assert_eq!(
        acquisition(quote.clone(), targets, |i| i.enabled = false),
        Err(QuoteRefused)
    );
    assert_eq!(
        acquisition(quote.clone(), targets, |i| i
            .resolved
            .membership_fingerprint =
            "changed"),
        Err(QuoteRefused)
    );
    assert_eq!(
        acquisition(quote.clone(), &json!([targets[0]]), |_| {}),
        Err(QuoteRefused)
    );
    assert_eq!(
        acquisition(quote.clone(), &json!([targets[1], targets[0]]), |_| {}),
        Err(QuoteRefused)
    );
    for replacement in [Value::Null, json!("other-source")] {
        let mut changed = targets.clone();
        if replacement.is_null() {
            changed[0]["source"] = replacement;
        } else {
            changed[0]["source"]["sourceId"] = replacement;
        }
        assert_eq!(
            acquisition(quote.clone(), &changed, |_| {}),
            Err(QuoteRefused)
        );
    }
    let mut changed = targets.clone();
    changed[0]["source"]["totalCount"] = json!(7.0);
    assert_eq!(acquisition(quote.clone(), &changed, |_| {}), Ok(ordinary));
    // A target may gain a retained source since quote creation.
    changed[1]["source"] = targets[0]["source"].clone();
    let second_query = changed[1]["query"].clone();
    changed[1]["source"]["query"] = second_query;
    assert_eq!(acquisition(quote.clone(), &changed, |_| {}), Ok(ordinary));
    changed[1]["query"]["requestFingerprint"] = json!("b".repeat(64));
    assert_eq!(acquisition(quote, &changed, |_| {}), Err(QuoteRefused));
}

#[test]
fn acquisition_preserves_the_upfront_and_locked_period_decision_order() {
    use CountAcquisitionNext::*;
    use OrdinaryPeriodContinuation::*;

    for quoted_allowed in [false, true] {
        for current_allowed in [false, true] {
            for same_fingerprint in [false, true] {
                let mut quote = preflight_quote();
                quote["authority"]["allowed"] = json!(quoted_allowed);
                // A null quoted headroom does not itself refuse this step.
                let targets = &quote["targets"];
                let usage_matches = quoted_allowed && current_allowed && same_fingerprint;
                for mode in [
                    CountAcquisitionMode::Ordinary,
                    CountAcquisitionMode::WholeQuote,
                ] {
                    for with_period in [false, true] {
                        let expected = match (mode, with_period, usage_matches) {
                            (CountAcquisitionMode::Ordinary, true, current) => {
                                Ok(CheckOrdinaryPeriod {
                                    then: if current { Approve } else { RefuseChangedUsage },
                                })
                            }
                            (CountAcquisitionMode::WholeQuote, true, _) => {
                                Ok(ReserveWholeQuote { with_period })
                            }
                            (CountAcquisitionMode::Ordinary, false, true) => Ok(ApproveOrdinary),
                            (CountAcquisitionMode::WholeQuote, false, true) => {
                                Ok(ReserveWholeQuote { with_period })
                            }
                            (_, false, false) => Err(QuoteRefused),
                        };
                        let actual = acquisition(quote.clone(), targets, |i| {
                            i.mode = mode;
                            i.has_period_gate = with_period;
                            i.authority.allowed = current_allowed;
                            if !same_fingerprint {
                                i.authority.fingerprint = "changed";
                            }
                        });
                        assert_eq!(actual, expected);
                    }
                }
            }
        }
    }
}

#[test]
fn whole_quote_refusals_precede_even_the_gated_ledger_step() {
    let quote = preflight_quote();
    for (credits, cap, blocked) in [(0, 1, false), (1, 0, false), (1, 1, true)] {
        let mut stored = quote.clone();
        let mut targets = quote["targets"].clone();
        stored["plannedCredits"] = json!(credits);
        stored["cap"] = json!(cap);
        targets[1]["blocked"] = json!(blocked);
        assert_eq!(
            acquisition(stored.clone(), &targets, |i| {
                i.mode = CountAcquisitionMode::WholeQuote;
                i.has_period_gate = true;
            }),
            Err(QuoteRefused)
        );
        assert_eq!(
            acquisition(stored, &targets, |_| {}),
            Ok(CountAcquisitionNext::ApproveOrdinary)
        );
    }
}

#[test]
fn accepts_a_quote_sealed_by_the_incumbent_even_after_expiration() {
    let mut stored = quote();
    stored["fingerprint"] = json!(INCUMBENT_SEAL);
    let actual = check(json!({"owner": OWNER, "quote": stored}), ID, &owner()).unwrap();
    assert_eq!(actual, stored);
}

#[test]
fn treats_absence_foreign_identity_wrong_id_and_tampering_as_the_same_refusal() {
    let payload = json!({"owner": OWNER, "quote": signed(quote())});
    assert!(matches!(
        verify_owned_quote(None, ID, &owner()),
        Err(QuoteRefused)
    ));
    for other in [
        QuoteOwner::from_admitted_context("tnt_other", "acc_test", "usr_test"),
        QuoteOwner::from_admitted_context("tnt_test", "acc_other", "usr_test"),
        QuoteOwner::from_admitted_context("tnt_test", "acc_test", "usr_other"),
    ] {
        assert_eq!(check(payload.clone(), ID, &other), Err(QuoteRefused));
    }
    assert_eq!(
        check(
            payload.clone(),
            "00000000-0000-4000-8000-000000000002",
            &owner()
        ),
        Err(QuoteRefused)
    );
    let mut changed = payload;
    changed["quote"]["cap"] = json!(2);
    assert_eq!(check(changed, ID, &owner()), Err(QuoteRefused));
    assert_eq!(
        check(
            json!({"owner": OWNER, "quote": signed(quote()), "extra": true}),
            ID,
            &owner()
        ),
        Err(QuoteRefused)
    );
}

#[test]
fn validates_schema_even_if_corrupt_data_has_been_resealed() {
    let mut missing_selection = quote();
    missing_selection
        .as_object_mut()
        .unwrap()
        .remove("selection");
    let mut unrecognized = quote();
    unrecognized["extra"] = json!(true);
    let mut missing_headroom = quote();
    missing_headroom["authority"]
        .as_object_mut()
        .unwrap()
        .remove("headroom");
    let corrupt = [
        missing_selection,
        unrecognized,
        missing_headroom,
        json_with("quoteId", json!("00000000-0000-9000-8000-000000000001")),
        json_with("plannedCredits", json!(1.5)),
        json_with("cap", json!(10_001)),
        json_with("expiresAt", json!("2023-02-29T12:34:56.1234+23:59")),
        json_with("expiresAt", json!("2024-02-29T12:34:56+24:00")),
        json_with("expiresAt", json!("2024-02-29T12:34Z")),
        json_with("state", json!("pending")),
        json_with(
            "targets",
            json!([{"scopeRecordId": "record", "query": query(), "blocked": false}]),
        ),
    ];
    for value in corrupt {
        // Request the stored ID itself so UUID validation is not masked by ID equality.
        let id = value["quoteId"].as_str().unwrap().to_owned();
        assert_eq!(
            check(
                json!({"owner": OWNER, "quote": signed(value)}),
                &id,
                &owner()
            ),
            Err(QuoteRefused)
        );
    }
}

#[test]
fn validates_the_existing_snapshot_source_without_adding_acquisition_requirements() {
    let mut stored = json_with(
        "targets",
        json!([{
            "scopeRecordId": "record", "query": query(), "blocked": true,
            "source": {
                "query": query(), "validationKind": "complete-cache", "sourceId": "cache", "totalCount": 0,
                "pageSize": 10, "observedAt": "2024-02-29T12:00:00Z", "expiresAt": "2024-02-29T13:00:00Z"
            },
        }]),
    );
    assert!(
        check(
            json!({"owner": OWNER, "quote": signed(stored.clone())}),
            ID,
            &owner()
        )
        .is_ok()
    );
    stored["targets"][0]["source"]["returnedPage"] = json!(null);
    assert_eq!(
        check(
            json!({"owner": OWNER, "quote": signed(stored)}),
            ID,
            &owner()
        ),
        Err(QuoteRefused)
    );
}

fn json_with(key: &str, value: Value) -> Value {
    let mut stored = quote();
    stored[key] = value;
    stored
}
