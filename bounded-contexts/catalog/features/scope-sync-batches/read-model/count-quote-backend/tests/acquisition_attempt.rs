use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

const ID: &str = "00000000-0000-4000-8000-000000000001";
const OWNER: &str = "2347f24f100c6059dd5266e7dbb8f6b3f57230a7db77c54583b2a20ed7a96a87";
const OBSERVED: i64 = 1_709_164_500_123; // 2024-02-28T23:55:00.123Z

fn target() -> Value {
    let fingerprint = ScrydexCountRequest::page_one(ScrydexCountKind::OnePieceCards, "set-one")
        .unwrap()
        .fingerprint()
        .unwrap();
    json!({
        "scopeRecordId": "scope-one", "source": null, "blocked": false,
        "query": {
            "providerKey": "scrydex", "environment": "synthetic", "accountRevision": "one",
            "profileKey": "synthetic", "profileVersion": "1", "unitKey": "cards",
            "kind": "cards", "languageCode": "en", "parentValue": "set-one",
            "productDomain": "one-piece", "requestFingerprint": fingerprint
        }
    })
}

fn source(target: &Value) -> Value {
    json!({
        "query": target["query"], "validationKind": "complete-cache", "sourceId": "cache",
        "totalCount": 2, "pageSize": 1, "observedAt": "2024-02-28T23:55:00.123Z",
        "expiresAt": "2024-02-29T00:10:00.123Z"
    })
}

struct Ports {
    trace: Vec<&'static str>,
    debit: CountDebitClaim,
    reuse: Result<CountSelectionResolution, &'static str>,
    response: Option<Result<CountPageResponse, CountAttemptFailure>>,
    now: i64,
    result: Option<Value>,
    acknowledge: bool,
    with_period: bool,
    whole: bool,
    lifecycle: Option<Lifecycle>,
}

struct Lifecycle {
    stored: Option<Box<RawValue>>,
    initial: Option<Result<CountSelectionResolution, &'static str>>,
    changed_usage: bool,
    approval: Result<(), &'static str>,
    period_refusal: bool,
    end_ack: bool,
    end: Option<CountAttemptState>,
}

fn decision() -> Box<RawValue> {
    to_raw_value(&json!({"admitted":true,"plannedCredits":2})).unwrap()
}

impl CountQuoteContext for Ports {
    type LedgerError = &'static str;

    async fn read_count_authority(&mut self) -> Result<ObservedCountAuthority, Self::LedgerError> {
        self.trace.push("authority");
        let changed = self.lifecycle.as_ref().unwrap().changed_usage;
        Ok(ObservedCountAuthority {
            fingerprint: if changed {
                "new-usage"
            } else {
                "current-usage"
            }
            .into(),
            allowed: true,
            headroom: Some(2),
        })
    }

    fn count_acquisition_enabled(&self) -> bool {
        true
    }
}

impl CountAcquisitionPorts for Ports {
    async fn load_owned_quote(
        &mut self,
        quote_id: &str,
        owner_fingerprint: &str,
    ) -> Result<Option<Box<RawValue>>, Self::LedgerError> {
        assert_eq!((quote_id, owner_fingerprint), (ID, OWNER));
        self.trace.push("load");
        Ok(self.lifecycle.as_mut().unwrap().stored.take())
    }

    async fn admit_ordinary_period(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        period: &Self::Period,
    ) -> Result<Box<RawValue>, Self::LedgerError> {
        assert_eq!(
            (quote.quote_id, quote.owner_fingerprint(), *period),
            (ID, OWNER, "period")
        );
        self.trace.push("admit-period");
        if self.lifecycle.as_ref().unwrap().period_refusal {
            Err("period cap")
        } else {
            Ok(decision())
        }
    }

    async fn reserve_whole_quote(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        authority: &ObservedCountAuthority,
        period: Option<&Self::Period>,
    ) -> Result<CountWholeReservation, Self::LedgerError> {
        assert_eq!((quote.quote_id, quote.owner_fingerprint()), (ID, OWNER));
        assert_eq!(period.copied(), self.with_period.then_some("period"));
        self.trace.push("reserve");
        if self.lifecycle.as_ref().unwrap().period_refusal {
            return Err("period cap");
        }
        if authority.fingerprint != "current-usage" {
            return Err("locked usage refusal");
        }
        Ok(CountWholeReservation {
            execution_id: "execution".into(),
            period_decision: period.map(|_| decision()),
        })
    }

    async fn approve_count_quote(
        &mut self,
        quote: &CountOwnedQuote<'_>,
    ) -> Result<(), Self::LedgerError> {
        self.trace.push("approve");
        assert_eq!((quote.quote_id, quote.owner_fingerprint()), (ID, OWNER));
        let stored: Value = serde_json::from_str(quote.quote.get()).unwrap();
        assert_eq!(stored["fingerprint"], quote.request_fingerprint);
        self.lifecycle.as_ref().unwrap().approval
    }

    async fn end_count_allocation(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        execution_id: &str,
        state: CountAttemptState,
    ) -> bool {
        self.trace.push("end");
        assert_eq!(
            (quote.quote_id, quote.owner_fingerprint(), execution_id),
            (ID, OWNER, "execution")
        );
        let fixture = self.lifecycle.as_mut().unwrap();
        assert!(fixture.end.replace(state).is_none());
        fixture.end_ack
    }
}

fn lifecycle(
    ports: &mut Ports,
    stored: &[Value],
    current: &[Value],
    configure: impl FnOnce(&mut Lifecycle),
) -> Result<CountAcquiredQuote, CountAcquireError<&'static str, &'static str>> {
    let mut quote = json!({
        "quoteId": ID, "membershipFingerprint":"membership", "selection":{"synthetic":true},
        "authority":{"fingerprint":"current-usage","allowed":true,"headroom":2},
        "targets":stored,"plannedCredits":2,"cap":2,"state":"quoted",
        "expiresAt":"2024-02-29T00:10:00.123Z"
    });
    let fingerprint = count_fingerprint(&to_raw_value(&quote).unwrap()).unwrap();
    quote["fingerprint"] = json!(fingerprint);
    let mut fixture = Lifecycle {
        stored: Some(to_raw_value(&json!({"owner":OWNER,"quote":quote})).unwrap()),
        initial: Some(Ok(CountSelectionResolution {
            membership_fingerprint: "membership".into(),
            targets: current
                .iter()
                .map(|item| to_raw_value(item).unwrap())
                .collect(),
        })),
        changed_usage: false,
        approval: Ok(()),
        period_refusal: false,
        end_ack: true,
        end: None,
    };
    configure(&mut fixture);
    ports.lifecycle = Some(fixture);
    let owner = QuoteOwner::from_admitted_context("tnt_test", "acc_test", "usr_test");
    let request = CountAcquisitionRequest {
        owner: &owner,
        quote_id: ID,
        request_fingerprint: &fingerprint,
        mode: if ports.whole {
            CountAcquisitionMode::WholeQuote
        } else {
            CountAcquisitionMode::Ordinary
        },
        period: ports.with_period.then_some(&"period"),
    };
    match pin!(acquire_count_quote(request, ports)).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("synchronous fixture waited"),
    }
}

#[test]
fn acquisition_gates_before_approval_and_reports_locked_period_refusal_first() {
    let target = [target()];
    for (whole, period_refusal, expected) in [
        (false, false, CountAcquireError::Refused(QuoteRefused)),
        (false, true, CountAcquireError::Ledger("period cap")),
        (
            true,
            false,
            CountAcquireError::Ledger("locked usage refusal"),
        ),
        (true, true, CountAcquireError::Ledger("period cap")),
    ] {
        let mut ports = Ports {
            whole,
            with_period: true,
            ..Ports::default()
        };
        let result = lifecycle(&mut ports, &target, &target, |fixture| {
            fixture.changed_usage = true;
            fixture.period_refusal = period_refusal;
        })
        .unwrap_err();
        assert_eq!(result, expected);
        let gate = if whole { "reserve" } else { "admit-period" };
        assert_eq!(ports.trace, ["load", "resolve", "authority", gate]);
    }
    let mut ports = Ports::default();
    let err = lifecycle(&mut ports, &target, &target, |fixture| {
        fixture.stored = None
    })
    .unwrap_err();
    assert_eq!(err, CountAcquireError::Refused(QuoteRefused));
    assert_eq!(ports.trace, ["load"]);
}

#[test]
fn acquisition_returns_ordered_partial_sources_and_closes_with_the_actual_state() {
    let first = target();
    let mut second = first.clone();
    second["scopeRecordId"] = json!("scope-two");
    second["query"]["languageCode"] = json!("fr");
    let mut cached = first.clone();
    cached["scopeRecordId"] = json!("untouched-cache");
    cached["source"] = source(&cached);
    let targets = [cached, first, second];
    for acknowledge in [true, false] {
        let mut ports = Ports {
            whole: true,
            with_period: true,
            acknowledge,
            ..Ports::default()
        };
        let result = lifecycle(&mut ports, &targets, &targets, |f| f.end_ack = false).unwrap();
        assert_eq!(result.allocation_end_acknowledged, Some(false));
        let response: Value = serde_json::from_str(result.response.get()).unwrap();
        assert_eq!(
            response["state"],
            if acknowledge { "failed" } else { "uncertain" }
        );
        assert_eq!(
            response["periodDecision"],
            json!({"admitted":true,"plannedCredits":2})
        );
        assert_eq!(response["targets"][0], targets[0]);
        assert_eq!(response["targets"][1]["source"]["sourceId"], "owned-debit");
        assert_eq!(response["targets"][2], targets[2]);
        let mut expected = vec![
            "load",
            "resolve",
            "authority",
            "reserve",
            "approve",
            "claim",
            "send",
            "result",
        ];
        if acknowledge {
            expected.push("claim");
        }
        expected.push("end");
        assert_eq!(ports.trace, expected);
        assert_eq!(
            ports.lifecycle.as_ref().unwrap().end,
            Some(if acknowledge {
                CountAttemptState::Failed
            } else {
                CountAttemptState::Uncertain
            })
        );
    }
}

#[test]
fn whole_allocation_ends_on_approval_or_reuse_error_and_never_masks_it() {
    let target = [target()];
    for approval_fails in [true, false] {
        let mut ports = Ports {
            whole: true,
            debit: CountDebitClaim::ReuseOnly,
            ..Ports::default()
        };
        let error = lifecycle(&mut ports, &target, &target, |f| {
            f.end_ack = false;
            if approval_fails {
                f.approval = Err("approval refused");
            }
        })
        .unwrap_err();
        let mut expected = vec!["load", "resolve", "authority", "reserve", "approve"];
        if !approval_fails {
            expected.extend(["claim", "resolve"]);
        }
        expected.push("end");
        assert_eq!(ports.trace, expected);
        assert_eq!(
            ports.lifecycle.as_ref().unwrap().end,
            Some(if approval_fails {
                CountAttemptState::Failed
            } else {
                CountAttemptState::Complete
            })
        );
        assert_eq!(
            error,
            if approval_fails {
                CountAcquireError::Ledger("approval refused")
            } else {
                CountAcquireError::Resolve("resolver closed")
            }
        );
    }
}

#[test]
fn ordinary_success_uses_per_claim_period_without_reservation_or_close() {
    let targets = [target()];
    let mut ports = Ports {
        with_period: true,
        ..Ports::default()
    };
    let result = lifecycle(&mut ports, &targets, &targets, |_| {}).unwrap();
    assert_eq!(result.allocation_end_acknowledged, None);
    let response: Value = serde_json::from_str(result.response.get()).unwrap();
    assert_eq!(response["state"], "complete");
    assert_eq!(response["targets"][0]["source"]["sourceId"], "owned-debit");
    assert_eq!(
        response["periodDecision"],
        json!({"admitted":true,"plannedCredits":2})
    );
    assert_eq!(
        ports.trace,
        [
            "load",
            "resolve",
            "authority",
            "admit-period",
            "approve",
            "claim",
            "send",
            "result"
        ]
    );
}

impl Default for Ports {
    fn default() -> Self {
        Self {
            trace: Vec::new(),
            debit: CountDebitClaim::Committed {
                debit_id: "owned-debit".into(),
            },
            reuse: Err("resolver closed"),
            response: Some(Ok(CountPageResponse {
                body: to_raw_value(
                    &json!({"total_count":2,"page_size":1,"page":1,"count":1,"data":[{}]}),
                )
                .unwrap(),
                observed_unix_ms: OBSERVED,
            })),
            now: OBSERVED,
            result: None,
            acknowledge: true,
            with_period: false,
            whole: false,
            lifecycle: None,
        }
    }
}

fn binding_is_exact(binding: &CountDebitBinding<'_>) {
    assert_eq!(binding.quote_id, ID);
    assert_eq!(binding.owner_fingerprint, OWNER);
    assert_eq!(binding.expected_authority_fingerprint, "current-usage");
    assert!(matches!(binding.scope_record_id, "scope-one" | "scope-two"));
    assert_eq!(binding.query_key, count_fingerprint(binding.query).unwrap());
}

impl CountAttemptPorts for Ports {
    type Period = &'static str;

    async fn claim_debit(
        &mut self,
        binding: &CountDebitBinding<'_>,
        mode: CountDebitMode<'_, Self::Period>,
    ) -> CountDebitClaim {
        binding_is_exact(binding);
        self.trace.push("claim");
        match mode {
            CountDebitMode::Ordinary { period } => {
                assert!(!self.whole);
                assert_eq!(period.copied(), self.with_period.then_some("period"));
            }
            CountDebitMode::WholeQuote { execution_id } => {
                assert!(self.whole);
                assert_eq!(execution_id, "execution");
            }
        }
        std::mem::replace(&mut self.debit, CountDebitClaim::Refused)
    }

    async fn send_once(
        &mut self,
        binding: &CountDebitBinding<'_>,
        debit_id: &str,
        request: &ScrydexCountRequest,
    ) -> Result<CountPageResponse, CountAttemptFailure> {
        assert_eq!(self.trace.last(), Some(&"claim"));
        self.trace.push("send");
        binding_is_exact(binding);
        assert_eq!(binding.scope_record_id, "scope-one");
        assert_eq!(debit_id, "owned-debit");
        assert_eq!(request.path(), "cards");
        assert!(request.query().contains(&("q", "printings:set-one".into())));
        self.response.take().expect("only one attempt")
    }

    async fn record_result(
        &mut self,
        binding: &CountDebitBinding<'_>,
        debit_id: &str,
        result: &RawValue,
    ) -> bool {
        assert!(self.result.is_none());
        binding_is_exact(binding);
        assert_eq!(debit_id, "owned-debit");
        self.trace.push("result");
        self.result = Some(serde_json::from_str(result.get()).unwrap());
        self.acknowledge
    }
}

impl CountSelectionReads for Ports {
    type ResolveError = &'static str;

    async fn resolve_count_selection(
        &mut self,
        selection: &RawValue,
    ) -> Result<CountSelectionResolution, Self::ResolveError> {
        self.trace.push("resolve");
        assert_eq!(selection.get(), r#"{"synthetic":true}"#);
        if let Some(initial) = self
            .lifecycle
            .as_mut()
            .and_then(|fixture| fixture.initial.take())
        {
            return initial;
        }
        std::mem::replace(&mut self.reuse, Err("twice"))
    }

    fn now_unix_ms(&self) -> i64 {
        self.now
    }
}

fn run(
    ports: &mut Ports,
    quoted: &Value,
    current: &Value,
    configure: impl FnOnce(&mut CountTargetAttempt<'_, &'static str>),
) -> Result<CountTargetOutcome, &'static str> {
    let mut quote = json!({
        "quoteId": ID, "membershipFingerprint": "membership", "selection": {"synthetic":true},
        "authority": { "fingerprint": "current-usage", "allowed": true, "headroom": 1 },
        "targets": [quoted], "plannedCredits": 1, "cap": 1, "state": "approved",
        "expiresAt": "2024-02-29T00:10:00.123Z"
    });
    let seal = count_fingerprint(&to_raw_value(&quote).unwrap()).unwrap();
    quote["fingerprint"] = json!(seal);
    let stored = to_raw_value(&json!({"owner":OWNER,"quote":quote})).unwrap();
    let current = to_raw_value(current).unwrap();
    let owner = QuoteOwner::from_admitted_context("tnt_test", "acc_test", "usr_test");
    let mut input = CountTargetAttempt {
        stored_payload: &stored,
        owner: &owner,
        quote_id: ID,
        request_fingerprint: &seal,
        authority_fingerprint: "current-usage",
        current_target: &current,
        mode: if ports.whole {
            CountDebitMode::WholeQuote {
                execution_id: "execution",
            }
        } else {
            CountDebitMode::Ordinary {
                period: ports.with_period.then_some(&"period"),
            }
        },
    };
    configure(&mut input);
    match pin!(execute_count_target(input, ports)).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synchronous fixture waited"),
    }
}

fn state(
    outcome: CountTargetOutcome,
    expected: CountAttemptState,
    acknowledged: bool,
) -> Option<Value> {
    let CountTargetOutcome::Finished {
        state,
        observed,
        result_acknowledged,
    } = outcome
    else {
        panic!("expected an attempted result")
    };
    assert_eq!(state, expected);
    assert_eq!(result_acknowledged, acknowledged);
    observed.map(|value| serde_json::from_str(value.get()).unwrap())
}

#[test]
fn refused_or_mismatched_claim_does_not_send_or_write_a_result() {
    let target = target();
    let mut foreign = target.clone();
    foreign["scopeRecordId"] = json!("different");
    for (current, seal) in [(&foreign, false), (&target, true)] {
        let mut ports = Ports::default();
        assert!(matches!(
            run(&mut ports, &target, current, |i| {
                if seal {
                    i.request_fingerprint = "wrong";
                }
            })
            .unwrap(),
            CountTargetOutcome::DebitRefused
        ));
        assert!(ports.trace.is_empty());
    }
    for debit in [
        CountDebitClaim::Refused,
        CountDebitClaim::Committed {
            debit_id: String::new(),
        },
    ] {
        let mut ports = Ports {
            debit,
            ..Ports::default()
        };
        assert!(matches!(
            run(&mut ports, &target, &target, |_| {}).unwrap(),
            CountTargetOutcome::DebitRefused
        ));
        assert_eq!(ports.trace, ["claim"]);
    }
}

#[test]
fn reuse_only_requires_same_membership_scope_and_query_and_does_not_charge() {
    let target = target();
    let mut cached = target.clone();
    cached["source"] = source(&target);
    let mut ports = Ports::default();
    assert!(matches!(
        run(&mut ports, &target, &cached, |_| {}).unwrap(),
        CountTargetOutcome::Reused(_)
    ));
    assert!(ports.trace.is_empty());

    for mutation in ["none", "membership", "scope", "query", "first-miss"] {
        let mut current = cached.clone();
        if mutation == "scope" {
            current["scopeRecordId"] = json!("different");
        }
        if mutation == "query" {
            current["query"]["languageCode"] = json!("fr");
        }
        let mut targets = vec![to_raw_value(&current).unwrap()];
        if mutation == "first-miss" {
            targets.insert(0, to_raw_value(&target).unwrap());
        }
        let mut ports = Ports {
            debit: CountDebitClaim::ReuseOnly,
            reuse: Ok(CountSelectionResolution {
                membership_fingerprint: if mutation == "membership" {
                    "changed"
                } else {
                    "membership"
                }
                .into(),
                targets,
            }),
            ..Ports::default()
        };
        match run(&mut ports, &target, &target, |_| {}).unwrap() {
            CountTargetOutcome::Reused(value) => {
                assert_eq!(mutation, "none");
                assert_eq!(
                    serde_json::from_str::<Value>(value.get()).unwrap(),
                    cached["source"]
                );
            }
            CountTargetOutcome::DebitRefused => assert_ne!(mutation, "none"),
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert_eq!(ports.trace, ["claim", "resolve"]);
    }
    let mut ports = Ports {
        debit: CountDebitClaim::ReuseOnly,
        ..Ports::default()
    };
    assert_eq!(
        run(&mut ports, &target, &target, |_| {}).unwrap_err(),
        "resolver closed"
    );
    assert_eq!(ports.trace, ["claim", "resolve"]);
}

#[test]
fn acknowledged_debit_binds_exact_wire_and_result_even_if_result_ack_is_lost() {
    let target = target();
    for acknowledge in [true, false] {
        let mut ports = Ports {
            acknowledge,
            with_period: acknowledge,
            whole: !acknowledge,
            ..Ports::default()
        };
        let outcome = run(&mut ports, &target, &target, |_| {}).unwrap();
        let expected = if acknowledge {
            CountAttemptState::Complete
        } else {
            CountAttemptState::Uncertain
        };
        let evidence = state(outcome, expected, acknowledge).unwrap();
        assert_eq!(
            evidence,
            json!({
                "query": target["query"], "validationKind": "page-1-count", "sourceId": "owned-debit",
                "totalCount": 2, "pageSize": 1, "returnedPage": 1, "returnedItemCount": 1,
                "observedAt": "2024-02-28T23:55:00.123Z", "expiresAt": "2024-02-29T00:10:00.123Z"
            })
        );
        assert_eq!(
            ports.result,
            Some(json!({"outcome":"complete","evidence":evidence}))
        );
        assert_eq!(ports.trace, ["claim", "send", "result"]);
    }
}

#[test]
fn local_wire_refusal_and_invalid_page_are_definitive_but_transport_loss_is_uncertain() {
    for reason in ["seal", "malformed", "refusal", "transport"] {
        let mut target = target();
        let mut ports = Ports::default();
        match reason {
            "seal" => target["query"]["requestFingerprint"] = json!("a".repeat(64)),
            "malformed" => {
                ports.response.as_mut().unwrap().as_mut().unwrap().body =
                    to_raw_value(&json!({})).unwrap()
            }
            "refusal" => ports.response = Some(Err(CountAttemptFailure::Definitive)),
            _ => ports.response = Some(Err(CountAttemptFailure::Uncertain)),
        };
        let (expected, wire) = if reason == "transport" {
            (CountAttemptState::Uncertain, "uncertain")
        } else {
            (CountAttemptState::Failed, "failed")
        };
        assert_eq!(
            state(
                run(&mut ports, &target, &target, |_| {}).unwrap(),
                expected,
                true
            ),
            None
        );
        assert_eq!(ports.result, Some(json!({"outcome":wire,"evidence":null})));
        assert_eq!(
            ports.trace,
            if reason == "seal" {
                vec!["claim", "result"]
            } else {
                vec!["claim", "send", "result"]
            }
        );
    }
}

#[test]
fn observation_is_fenced_to_the_inclusive_fifteen_minute_window() {
    let target = target();
    for (now, expected) in [
        (OBSERVED - 1, CountAttemptState::Failed),
        (OBSERVED, CountAttemptState::Complete),
        (OBSERVED + 900_000, CountAttemptState::Complete),
        (OBSERVED + 900_001, CountAttemptState::Failed),
    ] {
        let mut ports = Ports {
            now,
            ..Ports::default()
        };
        assert_eq!(
            state(
                run(&mut ports, &target, &target, |_| {}).unwrap(),
                expected,
                true
            )
            .is_some(),
            expected == CountAttemptState::Complete,
        );
        assert_eq!(ports.trace, ["claim", "send", "result"]);
    }
}
