use std::{
    cell::RefCell,
    collections::VecDeque,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

const QUOTE: &str = "00000000-0000-4000-8000-000000000001";
const DEBIT: &str = "00000000-0000-4000-8000-000000000002";
const EXECUTION: &str = "00000000-0000-4000-8000-000000000003";
const EVENT: &str = "00000000-0000-4000-8000-000000000004";
const OWNER: &str = "2347f24f100c6059dd5266e7dbb8f6b3f57230a7db77c54583b2a20ed7a96a87";
const AT: &str = "2024-02-28T23:55:00.123Z";
const AT_MS: i64 = 1_709_164_500_123;
const EXPIRES: &str = "2024-02-29T00:10:00.123Z";
const PERIOD_START: &str = "2024-02-01T00:00:00.000009Z";
const PERIOD_END: &str = "2024-03-01T00:00:00Z";
const RUN: &str = "bound-period";
const CAPTURE: &str = "00000000-0000-4000-8000-000000000005";
const REFUSAL: CountLedgerWriteError<&str> =
    CountLedgerWriteError::Operation(CountLedgerOperationError::Refused);

fn run<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synchronous fixture waited"),
    }
}

fn owner() -> QuoteOwner {
    QuoteOwner::from_admitted_context("tnt_test", "acc_test", "usr_test")
}

fn slot() -> CountAccountSlot {
    CountAccountSlot::from_configuration("staging", "fixture")
}

fn query() -> Value {
    json!({
        "providerKey":"scrydex","environment":"staging","accountRevision":"fixture",
        "profileKey":"fixture","profileVersion":"1","unitKey":"cards","kind":"cards",
        "languageCode":"en","parentValue":"OP01","productDomain":"one-piece",
        "requestFingerprint":"a".repeat(64)
    })
}

fn stored() -> Box<RawValue> {
    let mut quote = json!({
        "quoteId":QUOTE,"membershipFingerprint":"member","targets":[],
        "authority":{"allowed":true,"headroom":1,"fingerprint":"usage"},
        "selection":{},"plannedCredits":0,"cap":0,"expiresAt":EXPIRES,"state":"quoted"
    });
    let checksum = count_fingerprint(&to_raw_value(&quote).unwrap()).unwrap();
    quote["fingerprint"] = json!(checksum);
    to_raw_value(&json!({"owner":OWNER,"quote":quote})).unwrap()
}

#[derive(Default)]
struct Trace {
    calls: Vec<&'static str>,
    row: Option<[Option<String>; 10]>,
    debit_key: Option<[String; 4]>,
    authority: Option<[String; 4]>,
}

struct Tx<'a> {
    slot: &'a CountAccountSlot,
    trace: &'a RefCell<Trace>,
    payload: Option<Box<RawValue>>,
    allocation: Vec<CountLedgerAllocationRow>,
    current_time: i64,
    already_approved: bool,
    has_debit: bool,
    dberror: Option<&'static str>,
    admission: Option<Admission>,
}

impl<'a> Tx<'a> {
    fn new(slot: &'a CountAccountSlot, trace: &'a RefCell<Trace>) -> Self {
        Self {
            slot,
            trace,
            payload: Some(stored()),
            allocation: Vec::new(),
            current_time: AT_MS,
            already_approved: false,
            has_debit: true,
            dberror: None,
            admission: None,
        }
    }
    fn call(&self, name: &'static str) {
        self.trace.borrow_mut().calls.push(name);
    }
}

impl CountLedgerTransaction<&'static str> for Tx<'_> {
    async fn lock_headroom(&mut self, statement: CountLedgerLock) -> Result<(), &'static str> {
        self.call("lock");
        assert_eq!(
            statement.binding(),
            format!("catalog-count:{}", self.slot.binding())
        );
        Ok(())
    }
    async fn append_count_event(
        &mut self,
        event: CountLedgerAppend<'_>,
    ) -> Result<(), &'static str> {
        self.call("insert");
        let row = event.bindings().map(|part| part.map(str::to_owned));
        assert!(self.trace.borrow_mut().row.replace(row).is_none());
        if self.dberror == Some("insert") {
            Err("insert")
        } else {
            Ok(())
        }
    }
    fn now_unix_ms(&self) -> i64 {
        self.current_time
    }
    fn new_event_stamp(&mut self) -> Result<CountLedgerEventStamp, &'static str> {
        self.call("stamp");
        Ok(CountLedgerEventStamp {
            event_id: EVENT.into(),
            now_unix_ms: AT_MS,
        })
    }
    async fn commit(self) -> Result<(), &'static str> {
        self.call("commit");
        if self.dberror == Some("commit") {
            Err("commit")
        } else {
            Ok(())
        }
    }
    async fn rollback(self) -> Result<(), &'static str> {
        self.call("rollback");
        if self.dberror == Some("rollback") {
            Err("rollback")
        } else {
            Ok(())
        }
    }
}

impl CountLedgerWriteTransaction<&'static str> for Tx<'_> {
    async fn read_quote_payload(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> Result<Option<Box<RawValue>>, &'static str> {
        self.call("load");
        assert_eq!(key.bindings(), [self.slot.binding(), QUOTE]);
        Ok(self.payload.take())
    }
    async fn has_approval(&mut self, key: CountLedgerQuoteKey<'_>) -> Result<bool, &'static str> {
        self.call("approval");
        assert_eq!(key.bindings(), [self.slot.binding(), QUOTE]);
        Ok(self.already_approved)
    }
    async fn has_result_debit(
        &mut self,
        key: CountResultDebitKey<'_>,
    ) -> Result<bool, &'static str> {
        self.call("debit");
        self.trace.borrow_mut().debit_key = Some(key.bindings().map(str::to_owned));
        Ok(self.has_debit)
    }
    async fn read_allocations(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> Result<Vec<CountLedgerAllocationRow>, &'static str> {
        self.call("allocation");
        assert_eq!(
            key.allocation_bindings(),
            (self.slot.binding(), Some(QUOTE), None)
        );
        Ok(std::mem::take(&mut self.allocation))
    }
}

fn assert_row(
    trace: &RefCell<Trace>,
    slot: &CountAccountSlot,
    kind: &str,
    key: Option<&str>,
    debit_id: Option<&str>,
) -> Value {
    let borrowed = trace.borrow();
    let row = borrowed
        .row
        .as_ref()
        .unwrap()
        .each_ref()
        .map(|part| part.as_deref());
    assert_eq!(
        &row[..8],
        &[
            Some(EVENT),
            Some(slot.binding()),
            Some(kind),
            Some(QUOTE),
            key,
            debit_id,
            None,
            None
        ]
    );
    assert_eq!(row[9], Some(AT));
    serde_json::from_str(row[8].unwrap()).unwrap()
}

struct Issuer<'a>(Option<Tx<'a>>);

impl CountSelectionReads for Issuer<'_> {
    type ResolveError = ();
    async fn resolve_count_selection(
        &mut self,
        _: &RawValue,
    ) -> Result<CountSelectionResolution, Self::ResolveError> {
        Ok(CountSelectionResolution {
            membership_fingerprint: "member".into(),
            targets: vec![],
        })
    }
    fn now_unix_ms(&self) -> i64 {
        AT_MS
    }
}

impl CountQuoteContext for Issuer<'_> {
    type LedgerError = CountLedgerWriteError<&'static str>;
    async fn read_count_authority(&mut self) -> Result<ObservedCountAuthority, Self::LedgerError> {
        Ok(ObservedCountAuthority {
            fingerprint: "usage".into(),
            allowed: true,
            headroom: Some(1),
        })
    }
    fn count_acquisition_enabled(&self) -> bool {
        true
    }
}

impl CountQuoteIssuingPorts for Issuer<'_> {
    fn new_count_quote_id(&mut self) -> Result<String, Self::LedgerError> {
        Ok(QUOTE.into())
    }
    async fn append_quoted(&mut self, quote: NewCountQuote<'_>) -> Result<(), Self::LedgerError> {
        let tx = self.0.take().expect("one quote write");
        let slot = tx.slot;
        write_count_quote(tx, slot, quote).await
    }
}

#[test]
fn issuance_hands_the_exact_owned_row_to_its_single_transaction_and_waits_for_commit() {
    let slot = slot();
    let owner = owner();
    let selection = to_raw_value(&json!({})).unwrap();
    for error in [None, Some("insert"), Some("commit")] {
        let trace = RefCell::default();
        let observed = run(issue_count_quote(
            CountQuoteRequest {
                owner: &owner,
                selection: &selection,
                cap: None,
            },
            &mut Issuer(Some(Tx {
                dberror: error,
                ..Tx::new(&slot, &trace)
            })),
        ));
        let expected: Value = serde_json::from_str(stored().get()).unwrap();
        assert_eq!(assert_row(&trace, &slot, "quoted", None, None), expected);
        assert_eq!(
            trace.borrow().calls,
            [
                "stamp",
                "insert",
                if error == Some("insert") {
                    "rollback"
                } else {
                    "commit"
                }
            ]
        );
        match error {
            None => assert_eq!(
                serde_json::from_str::<Value>(observed.unwrap().get()).unwrap(),
                expected["quote"]
            ),
            Some("insert") => assert!(matches!(
                observed,
                Err(CountAcquireError::Ledger(CountLedgerWriteError::Operation(
                    CountLedgerOperationError::Storage("insert")
                )))
            )),
            _ => assert!(matches!(
                observed,
                Err(CountAcquireError::Ledger(CountLedgerWriteError::Commit(
                    "commit"
                )))
            )),
        }
    }
}

#[test]
fn approval_locks_before_owned_reload_and_only_appends_for_the_live_sealed_quote() {
    let slot = slot();
    let owned = owner();
    let foreign = QuoteOwner::from_admitted_context("other", "acc_test", "usr_test");
    let stored = stored();
    let quote = verify_owned_quote(Some(&stored), QUOTE, &owned).unwrap();
    let value: Value = serde_json::from_str(quote.get()).unwrap();
    let fingerprint = value["fingerprint"].as_str().unwrap();
    for case in ["first", "again", "expired", "foreign", "wrong-seal"] {
        let trace = RefCell::default();
        let command = CountOwnedQuote {
            quote,
            quote_id: QUOTE,
            owner: if case == "foreign" { &foreign } else { &owned },
            request_fingerprint: if case == "wrong-seal" {
                "wrong"
            } else {
                fingerprint
            },
        };
        let tx = Tx {
            current_time: AT_MS + 900_000 + i64::from(case == "expired"),
            already_approved: case == "again",
            ..Tx::new(&slot, &trace)
        };
        let result = run(write_count_approval(tx, &slot, &command));
        if case == "first" {
            assert_eq!(result, Ok(()));
            assert_eq!(
                assert_row(&trace, &slot, "approved", None, None),
                json!({"fingerprint":fingerprint,"owner":OWNER})
            );
            assert_eq!(
                trace.borrow().calls,
                ["lock", "load", "approval", "stamp", "insert", "commit"]
            );
        } else if case == "again" {
            assert_eq!(result, Ok(()));
            assert_eq!(trace.borrow().calls, ["lock", "load", "approval", "commit"]);
        } else {
            assert_eq!(result, Err(REFUSAL));
            assert_eq!(trace.borrow().calls, ["lock", "load", "rollback"]);
        }
    }
}

#[test]
fn result_requires_the_actual_account_quote_query_and_debit_and_live_evidence() {
    let slot = slot();
    let query = to_raw_value(&query()).unwrap();
    let key = count_fingerprint(&query).unwrap();
    let payload = stored();
    let owner = owner();
    let quote = verify_owned_quote(Some(&payload), QUOTE, &owner).unwrap();
    let binding = CountDebitBinding {
        quote,
        quote_id: QUOTE,
        owner_fingerprint: OWNER,
        expected_authority_fingerprint: "usage",
        scope_record_id: "scope",
        query: &query,
        query_key: &key,
    };
    let expected = json!({"outcome":"complete","evidence":{
        "query":query,"validationKind":"page-1-count","sourceId":DEBIT,
        "totalCount":1,"pageSize":1,"returnedItemCount":1,"returnedPage":1,
        "observedAt":AT,"expiresAt":EXPIRES
    }});
    for case in [
        "valid",
        "uncertain",
        "foreign-debit",
        "foreign-evidence",
        "stale",
        "duplicate",
    ] {
        let trace = RefCell::default();
        let mut result = expected.clone();
        if case == "foreign-evidence" {
            result["evidence"]["sourceId"] = json!(EXECUTION);
        }
        if case == "uncertain" {
            result = json!({"outcome":"uncertain","evidence":null});
        }
        let tx = Tx {
            current_time: AT_MS + 900_000 + i64::from(case == "stale"),
            has_debit: case != "foreign-debit",
            dberror: (case == "duplicate").then_some("insert"),
            ..Tx::new(&slot, &trace)
        };
        let status = run(write_count_result(
            tx,
            &slot,
            &binding,
            DEBIT,
            &to_raw_value(&result).unwrap(),
        ));
        let trace_expected = match case {
            "valid" | "uncertain" => {
                assert_eq!(status, Ok(()));
                assert_eq!(
                    assert_row(&trace, &slot, "result", Some(&key), Some(DEBIT)),
                    result
                );
                vec!["debit", "stamp", "insert", "commit"]
            }
            "duplicate" => {
                assert_eq!(
                    status,
                    Err(CountLedgerWriteError::Operation(
                        CountLedgerOperationError::Storage("insert")
                    ))
                );
                vec!["debit", "stamp", "insert", "rollback"]
            }
            "foreign-debit" => {
                assert_eq!(status, Err(REFUSAL));
                vec!["debit", "rollback"]
            }
            _ => {
                assert_eq!(status, Err(REFUSAL));
                vec!["rollback"]
            }
        };
        let trace = trace.borrow();
        if trace_expected.contains(&"debit") {
            assert_eq!(
                trace
                    .debit_key
                    .as_ref()
                    .unwrap()
                    .each_ref()
                    .map(String::as_str),
                [DEBIT, slot.binding(), QUOTE, &key]
            );
        }
        assert_eq!(trace.calls, trace_expected);
    }
}

fn allocation(ended: bool) -> CountLedgerAllocationRow {
    CountLedgerAllocationRow {
        execution_id: EXECUTION.into(),
        allocation: AllocationRow {
            quote_id: Some(QUOTE.into()), converted: 1, recorded_at: AT.into(),
            ended_at: ended.then(|| AT.into()),
            payload: to_raw_value(&json!({
                "schemaVersion":"catalog-count-quote-allocation/v1","admission":"whole-quote","plannedCredits":2,
                "quoteFingerprint":"a".repeat(64),"authorityFingerprint":"usage","expiresAt":EXPIRES
            })).unwrap(),
        },
    }
}

#[test]
fn close_is_owner_and_execution_fenced_even_if_expired_and_never_duplicates_the_end() {
    let slot = slot();
    let owner = owner();
    for case in [
        "once",
        "ended",
        "different-execution",
        "ambiguous",
        "corrupt",
    ] {
        let trace = RefCell::default();
        let mut allocation = vec![allocation(case == "ended")];
        if case == "ambiguous" {
            allocation.push(self::allocation(false));
        }
        if case == "corrupt" {
            allocation[0].allocation.payload = to_raw_value(&json!({})).unwrap();
        }
        let requested = if case == "different-execution" {
            EVENT
        } else {
            EXECUTION
        };
        let tx = Tx {
            current_time: AT_MS + 900_001,
            allocation,
            ..Tx::new(&slot, &trace)
        };
        let result = run(write_count_allocation_end(
            tx,
            &slot,
            QUOTE,
            &owner,
            requested,
            CountAttemptState::Uncertain,
        ));
        if case == "once" {
            assert_eq!(result, Ok(()));
            assert_eq!(
                assert_row(&trace, &slot, "allocation-ended", None, None),
                json!({
                    "schemaVersion":"catalog-count-quote-allocation-end/v1","executionId":EXECUTION,"state":"uncertain"
                })
            );
            assert_eq!(
                trace.borrow().calls,
                ["lock", "load", "allocation", "stamp", "insert", "commit"]
            );
        } else if case == "ended" {
            assert_eq!(result, Ok(()));
            assert_eq!(
                trace.borrow().calls,
                ["lock", "load", "allocation", "commit"]
            );
        } else {
            assert_eq!(result, Err(REFUSAL));
            assert_eq!(
                trace.borrow().calls,
                ["lock", "load", "allocation", "rollback"]
            );
        }
    }
}

struct Admission {
    /// The stored summary's payload text and folded position.
    usage_summary: Option<(&'static str, &'static str)>,
    /// Retained usage rows at positions 1.., with their recording times.
    usage_history: Vec<(Box<RawValue>, &'static str)>,
    period_run: &'static str,
    recent: Vec<AllocationRow>,
    latest: VecDeque<Option<CountClaimLatestDebit>>,
    spend: CountClaimSpend,
    executions: u64,
    previous: u64,
    sealed_approval: bool,
    period_credits: u64,
    uncertain: u64,
}

impl Default for Admission {
    fn default() -> Self {
        Self {
            usage_summary: Some((EMPTY_AUTHORITY, "0")),
            usage_history: vec![(usage(2), AT)],
            period_run: RUN,
            recent: vec![],
            latest: Default::default(),
            spend: CountClaimSpend {
                aggregate: 0,
                per_scope: 0,
                per_kind: 0,
            },
            executions: 0,
            previous: 0,
            sealed_approval: true,
            period_credits: 0,
            uncertain: 0,
        }
    }
}

fn usage(remaining: u32) -> Box<RawValue> {
    to_raw_value(&json!({
        "remainingCredits": remaining, "totalCredits": 10, "observedAt": AT, "attemptState": "checked",
        "billingPeriod": {"startsAt":PERIOD_START,"endsAt":PERIOD_END,"overageCreditsConsumed":0}
    })).unwrap()
}

const EMPTY_AUTHORITY: &str = r#"{"period":null,"resetsAt":null,"allowance":null,"remaining":null,"consumed":null,"overage":0,"checkedAt":null,"failedAt":null}"#;

/// The authority folded from one usage(remaining) row.
fn authority(remaining: u32) -> Value {
    json!({
        "period":{"startsAt":PERIOD_START,"endsAt":PERIOD_END},"resetsAt":PERIOD_END,
        "allowance":10,"remaining":remaining,"consumed":10 - remaining,"overage":0,
        "checkedAt":AT,"failedAt":null
    })
}

/// The open view's fingerprint over that authority's aggregate.
fn usage_key(remaining: u32) -> String {
    count_fingerprint(
        &to_raw_value(&json!({
            "period":{"startsAt":PERIOD_START,"endsAt":PERIOD_END},
            "allowance":10,"remaining":remaining,"consumed":10 - remaining,"overage":0,"open":true
        }))
        .unwrap(),
    )
    .unwrap()
}

fn reserve() -> Box<RawValue> {
    to_raw_value(&json!({
        "runId":RUN,"startsAt":PERIOD_START,"endsAt":PERIOD_END,"observedAt":AT,"credits":0,
    }))
    .unwrap()
}

fn gate(reserve: &RawValue) -> CountPeriodGate<'_> {
    CountPeriodGate {
        run_id: RUN,
        reserve,
    }
}

fn count_observation(period: &RawValue) -> ScrydexCountUsageObservation<'_> {
    ScrydexCountUsageObservation {
        total_credits: Some(10),
        remaining_credits: Some(2),
        observed_at: Some(AT),
        billing_period: Some(period),
        attempt: CountUsageObservationAttempt::Checked,
        used_credits: None,
        attempted_at: None,
    }
}

#[test]
fn usage_writer_appends_every_read_then_folds_the_summary_under_lock() {
    let slot = slot();
    let period = to_raw_value(&json!({
        "startsAt": PERIOD_START, "endsAt": PERIOD_END, "overageCreditsConsumed": 0
    }))
    .unwrap();
    const SENT: &str = "2024-02-28T23:54:59.000Z";
    let checked = |sent: &str| {
        let mut row: Value = serde_json::from_str(usage(2).get()).unwrap();
        row["usedCredits"] = Value::Null;
        row["attemptedAt"] = json!(sent);
        row
    };
    for case in [
        "first",
        "repeat",
        "changed",
        "invalid",
        "attempted",
        "unreadable-summary",
        "unreadable-history",
        "insert",
        "write",
        "commit",
    ] {
        let trace = RefCell::default();
        let mut observation = count_observation(&period);
        match case {
            "changed" => observation.remaining_credits = Some(1),
            "invalid" => observation.observed_at = Some("not-a-timestamp"),
            "attempted" => observation.attempted_at = Some(SENT),
            _ => {}
        }
        let folded = authority(2).to_string().leak();
        let (usage_summary, usage_history) = match case {
            "repeat" => (Some((&*folded, "1")), vec![(usage(2), AT)]),
            "unreadable-summary" => (Some(("{}", "1")), vec![(usage(2), AT)]),
            "unreadable-history" => (None, vec![(usage(2), "not-a-timestamp")]),
            _ => (None, vec![]),
        };
        let tx = Tx {
            admission: Some(Admission {
                usage_summary,
                usage_history,
                ..Admission::default()
            }),
            dberror: matches!(case, "insert" | "write" | "commit").then_some(case),
            ..Tx::new(&slot, &trace)
        };
        let result = run(retain_count_capture_usage_observation(
            tx,
            &slot,
            &observation,
        ));
        let trace = trace.borrow();
        let written = [
            "lock",
            "stamp",
            "insert",
            "usage",
            "usage-history",
            "usage-write",
        ];
        match case {
            "insert" => {
                assert_eq!(
                    result,
                    Err(CountLedgerWriteError::Operation(
                        CountLedgerOperationError::Storage("insert")
                    ))
                );
                assert_eq!(trace.calls, ["lock", "stamp", "insert", "rollback"]);
            }
            "write" => {
                assert_eq!(
                    result,
                    Err(CountLedgerWriteError::Operation(
                        CountLedgerOperationError::Storage("write")
                    ))
                );
                assert_eq!(trace.calls, [&written[..], &["rollback"]].concat());
            }
            "unreadable-history" => {
                assert_eq!(result, Err(REFUSAL));
                assert_eq!(trace.calls, [&written[..5], &["rollback"]].concat());
                assert!(trace.authority.is_none());
            }
            "commit" => {
                assert_eq!(result, Err(CountLedgerWriteError::Commit("commit")));
                assert_eq!(trace.calls, [&written[..], &["commit"]].concat());
            }
            _ => {
                assert_eq!(result, Ok(()), "{case}");
                assert_eq!(trace.calls, [&written[..], &["commit"]].concat(), "{case}");
            }
        }
        // Every read is retained, a repeat included, with its attempt time.
        let row = trace.row.as_ref().unwrap();
        assert_eq!(row[1].as_deref(), Some(slot.binding()));
        assert_eq!(row[2].as_deref(), Some("usage"));
        assert!(row[3..8].iter().all(Option::is_none));
        assert_eq!(row[9].as_deref(), Some(AT));
        let expected = match case {
            "invalid" => json!({
                "remainingCredits":null,"totalCredits":null,"attemptState":"unavailable",
                "observedAt":null,"attemptedAt":AT
            }),
            "changed" => {
                let mut row = checked(AT);
                row["remainingCredits"] = json!(1);
                row
            }
            "attempted" => checked(SENT),
            _ => checked(AT),
        };
        assert_eq!(
            serde_json::from_str::<Value>(row[8].as_deref().unwrap()).unwrap(),
            expected,
            "{case}"
        );
        if matches!(case, "insert" | "unreadable-history") {
            continue;
        }
        let [account, payload, through, updated] = trace.authority.as_ref().unwrap();
        assert_eq!(account, slot.binding());
        assert_eq!(updated, AT);
        let (summary, position) = match case {
            "changed" => (authority(1), "1"),
            "invalid" => {
                let mut empty: Value = serde_json::from_str(EMPTY_AUTHORITY).unwrap();
                empty["failedAt"] = json!(AT);
                (empty, "1")
            }
            // The stored summary is caught up; an unreadable one is refolded from 0.
            "repeat" | "unreadable-summary" => (authority(2), "2"),
            _ => (authority(2), "1"),
        };
        assert_eq!(
            serde_json::from_str::<Value>(payload).unwrap(),
            summary,
            "{case}"
        );
        assert_eq!(through, position, "{case}");
    }
}

#[test]
fn bootstrap_period_requires_the_producer_match_and_excludes_only_the_owned_capture_run() {
    let slot = slot();
    let exact = to_raw_value(&json!({
        "startsAt": PERIOD_START, "endsAt": PERIOD_END, "overageCreditsConsumed": 0
    }))
    .unwrap();
    let other = to_raw_value(&json!({
        "startsAt": PERIOD_START, "endsAt": "2024-03-02T00:00:00Z", "overageCreditsConsumed": 0
    }))
    .unwrap();
    for case in [
        "match",
        "one-too-many",
        "wrong-period",
        "wrong-balance",
        "wrong-time",
        "outage",
        "commit",
    ] {
        let trace = RefCell::default();
        let mut observation = count_observation(if case == "wrong-period" {
            &other
        } else {
            &exact
        });
        if case == "outage" {
            observation.attempt = CountUsageObservationAttempt::Unavailable;
        } else if case == "wrong-balance" {
            observation.remaining_credits = Some(3);
        } else if case == "wrong-time" {
            observation.observed_at = Some("2024-02-28T23:55:00.124Z");
        }
        let tx = Tx {
            admission: Some(Admission {
                period_run: CAPTURE,
                period_credits: 49_981,
                uncertain: 1,
                ..Admission::default()
            }),
            dberror: (case == "commit").then_some("commit"),
            ..Tx::new(&slot, &trace)
        };
        let result = run(check_count_capture_bootstrap_period(
            tx,
            &slot,
            CountCaptureBootstrapPeriod {
                capture_run_id: CAPTURE,
                gate: gate(&reserve()),
                observation: &observation,
                preflight_sent: case == "one-too-many",
            },
        ));
        let trace = trace.borrow();
        assert_eq!(
            trace.calls,
            [
                "lock",
                "usage",
                "usage-history",
                "totals",
                "recent",
                "period-credits",
                "commit"
            ]
        );
        assert!(trace.row.is_none());
        if case == "commit" {
            assert_eq!(result, Err(CountLedgerWriteError::Commit("commit")));
        } else {
            let decision = result.unwrap();
            assert_eq!(decision.admitted, case == "match", "{case}");
            let row = serde_json::to_value(decision).unwrap();
            assert_eq!(row["runId"], RUN, "{case}");
            assert_eq!(
                row["plannedCredits"],
                if case == "one-too-many" { 11 } else { 10 },
                "{case}"
            );
            if matches!(case, "match" | "one-too-many") {
                assert_eq!(row["unreflectedCredits"], 49_982, "{case}");
            } else {
                for redacted in [
                    "observedAt",
                    "period",
                    "consumedCredits",
                    "unreflectedCredits",
                ] {
                    assert!(row[redacted].is_null(), "{case} retained {redacted}");
                }
            }
        }
    }
}

const PERIOD_READS: [&str; 5] = [
    "usage",
    "usage-history",
    "totals",
    "recent",
    "period-credits",
];

impl UsageAuthorityReads<&'static str> for Tx<'_> {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, &'static str> {
        self.call("usage");
        assert_eq!(query.bindings(), [self.slot.binding()]);
        let admission = self.admission.as_ref().unwrap();
        Ok(admission
            .usage_summary
            .map(|(payload, through)| UsageAuthorityRow {
                payload: RawValue::from_string(payload.to_owned()).unwrap(),
                folded_through: through.to_owned(),
            }))
    }
    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, &'static str> {
        self.call("usage-history");
        let [slot, through] = query.bindings();
        assert_eq!(slot, self.slot.binding());
        let through: usize = through.parse().unwrap();
        let admission = self.admission.as_ref().unwrap();
        let mut rows: Vec<(Box<RawValue>, String)> = admission
            .usage_history
            .iter()
            .map(|(payload, at)| (payload.clone(), (*at).to_owned()))
            .collect();
        // The row this transaction appended is the newest history position.
        if let Some(row) = &self.trace.borrow().row {
            rows.push((
                RawValue::from_string(row[8].clone().unwrap()).unwrap(),
                row[9].clone().unwrap(),
            ));
        }
        Ok(rows
            .into_iter()
            .enumerate()
            .skip(through)
            .map(|(index, (payload, recorded_at))| UsageHistoryRow {
                history_position: (index + 1).to_string(),
                payload,
                recorded_at,
            })
            .collect())
    }
}

impl UsageLedgerTransaction<&'static str> for Tx<'_> {
    async fn write_usage_authority(
        &mut self,
        write: UsageAuthorityWrite<'_>,
    ) -> Result<(), &'static str> {
        self.call("usage-write");
        let row = write.bindings().map(str::to_owned);
        assert!(self.trace.borrow_mut().authority.replace(row).is_none());
        if self.dberror == Some("write") {
            Err("write")
        } else {
            Ok(())
        }
    }
}

impl CountLedgerAdmissionTransaction<&'static str> for Tx<'_> {
    async fn count_executions(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> Result<u64, &'static str> {
        self.call("history");
        assert_eq!(key.bindings(), [self.slot.binding(), QUOTE]);
        Ok(self.admission.as_ref().unwrap().executions)
    }
    async fn count_ordinary_debits(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> Result<u64, &'static str> {
        self.call("previous-debits");
        assert_eq!(key.bindings(), [self.slot.binding(), QUOTE]);
        Ok(self.admission.as_ref().unwrap().previous)
    }
    async fn has_sealed_approval(
        &mut self,
        key: CountSealedApproval<'_>,
    ) -> Result<bool, &'static str> {
        self.call("sealed-approval");
        let [slot, quote, seal] = key.bindings();
        assert_eq!((slot, quote), (self.slot.binding(), QUOTE));
        assert_eq!(seal.len(), 64);
        Ok(self.admission.as_ref().unwrap().sealed_approval)
    }
    async fn read_claim_spend(
        &mut self,
        key: CountClaimSpendKey<'_>,
    ) -> Result<Option<CountClaimSpend>, &'static str> {
        self.call("spent");
        assert_eq!(
            key.bindings(),
            [self.slot.binding(), QUOTE, "scope", "cards"]
        );
        let spend = &self.admission.as_ref().unwrap().spend;
        Ok(Some(CountClaimSpend {
            aggregate: spend.aggregate,
            per_scope: spend.per_scope,
            per_kind: spend.per_kind,
        }))
    }
    async fn read_claim_latest(
        &mut self,
        key: CountClaimLatestKey<'_>,
    ) -> Result<Option<CountClaimLatestDebit>, &'static str> {
        self.call("latest");
        assert_eq!(
            key.bindings(),
            [
                self.slot.binding(),
                &count_fingerprint(&to_raw_value(&query()).unwrap()).unwrap()
            ]
        );
        Ok(self
            .admission
            .as_mut()
            .unwrap()
            .latest
            .pop_front()
            .flatten())
    }
    async fn read_usage_totals(
        &mut self,
        key: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, &'static str> {
        self.call("totals");
        assert_eq!(
            key.bindings(),
            (self.slot.binding(), Some(AT_MS - 1_800_000))
        );
        Ok(Some(UsageTotals {
            debits: 0,
            reserved: 0,
        }))
    }
    async fn read_recent_allocations(
        &mut self,
        key: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, &'static str> {
        self.call("recent");
        assert_eq!(
            key.bindings(),
            (
                self.slot.binding(),
                None,
                Some(self.current_time - 1_800_000)
            )
        );
        Ok(self
            .admission
            .as_ref()
            .unwrap()
            .recent
            .iter()
            .map(|row| AllocationRow {
                quote_id: row.quote_id.clone(),
                payload: row.payload.clone(),
                converted: row.converted,
                recorded_at: row.recorded_at.clone(),
                ended_at: row.ended_at.clone(),
            })
            .collect())
    }
    async fn read_period_credits(
        &mut self,
        key: CountPeriodCreditsKey<'_>,
    ) -> Result<Option<CountPeriodCredits>, &'static str> {
        self.call("period-credits");
        let admission = self.admission.as_ref().unwrap();
        assert_eq!(
            key.bindings(),
            (
                admission.period_run,
                Some(AT_MS - 1_800_000),
                self.slot.binding(),
                Some(PERIOD_START)
            )
        );
        Ok(Some(CountPeriodCredits {
            credits: admission.period_credits,
            uncertain: admission.uncertain,
        }))
    }
}

fn approved_fixture(remaining: u32) -> (Box<RawValue>, String) {
    let mut quote = json!({
        "quoteId":QUOTE,"membershipFingerprint":"member","targets":[
            {"scopeRecordId":"scope","query":query(),"blocked":false,"source":null}
        ],
        "authority":{"allowed":true,"headroom":remaining,"fingerprint":usage_key(remaining)},
        "selection":{},"plannedCredits":2,"cap":2,"expiresAt":EXPIRES,"state":"quoted"
    });
    let checksum = count_fingerprint(&to_raw_value(&quote).unwrap()).unwrap();
    quote["fingerprint"] = json!(checksum);
    (
        to_raw_value(&json!({"owner":OWNER,"quote":quote})).unwrap(),
        checksum,
    )
}

#[test]
fn capture_and_uncertain_credit_query_matches_the_existing_ledger() {
    let incumbent = include_str!("../../count-store.ts");
    let (prefix, suffix) = incumbent.split_once("AS uncertain").unwrap();
    let (_, query_start) = prefix.rsplit_once('`').unwrap();
    let (query_end, _) = suffix.split_once('`').unwrap();
    assert_eq!(
        format!("{query_start}AS uncertain{query_end}")
            .split_whitespace()
            .collect::<Vec<_>>(),
        COUNT_LEDGER_PERIOD_CREDITS_SQL
            .split_whitespace()
            .collect::<Vec<_>>(),
    );
}

#[test]
fn full_reservation_gates_under_lock_before_usage_refusal_but_after_history_and_closes_on_error() {
    let slot = slot();
    let owner = owner();
    let (stored, seal) = approved_fixture(2);
    let quote = CountOwnedQuote {
        quote: verify_owned_quote(Some(&stored), QUOTE, &owner).unwrap(),
        quote_id: QUOTE,
        owner: &owner,
        request_fingerprint: &seal,
    };
    for case in [
        "full",
        "charged",
        "replayed",
        "usage-changed",
        "period-refuses",
        "commit-error",
    ] {
        let trace = RefCell::default();
        let mut admission = Admission {
            executions: u64::from(case == "replayed"),
            period_credits: if case == "period-refuses" { 49_991 } else { 0 },
            ..Admission::default()
        };
        if case == "charged" {
            admission.recent.push(allocation(false).allocation);
        }
        let tx = Tx {
            payload: Some(stored.clone()),
            admission: Some(admission),
            dberror: (case == "commit-error").then_some("commit"),
            ..Tx::new(&slot, &trace)
        };
        let expected = ObservedCountAuthority {
            allowed: true,
            headroom: Some(2),
            fingerprint: if case == "usage-changed" {
                usage_key(3)
            } else {
                usage_key(2)
            },
        };
        let result = run(write_count_reservation(
            tx,
            &slot,
            &quote,
            &expected,
            Some(&gate(&reserve())),
        ));
        let mut calls = vec![
            "lock",
            "load",
            "history",
            "usage",
            "usage-history",
            "totals",
            "recent",
        ];
        if case != "replayed" {
            calls.extend(PERIOD_READS);
        }
        if matches!(case, "full" | "commit-error") {
            assert_eq!(
                assert_row(&trace, &slot, "allocated", None, None),
                json!({
                    "schemaVersion":"catalog-count-quote-allocation/v1","admission":"whole-quote",
                    "plannedCredits":2,"quoteFingerprint":seal,"authorityFingerprint":usage_key(2),"expiresAt":EXPIRES
                })
            );
            calls.extend(["stamp", "insert", "commit"]);
            if case == "full" {
                let result = result.unwrap();
                assert_eq!(result.execution_id, EVENT);
                let decision: Value =
                    serde_json::from_str(result.period_decision.unwrap().get()).unwrap();
                assert_eq!(decision["plannedCredits"], 2);
                assert_eq!(decision["unreflectedCredits"], 0);
            } else {
                assert!(matches!(
                    result,
                    Err(CountLedgerWriteError::Commit("commit"))
                ));
            }
        } else {
            calls.push("rollback");
            let error = result.unwrap_err();
            if case == "period-refuses" {
                let CountLedgerWriteError::Operation(CountLedgerOperationError::PeriodCap(
                    decision,
                )) = error
                else {
                    panic!("expected a typed period refusal");
                };
                assert_eq!(json!(decision)["plannedCredits"], 2);
            } else {
                assert_eq!(error, REFUSAL);
            }
        }
        assert_eq!(trace.borrow().calls, calls);
    }
}

#[test]
fn ordinary_period_uses_only_the_unspent_cap_without_touching_capacity_or_debits() {
    let slot = slot();
    let owner = owner();
    let (stored, seal) = approved_fixture(2);
    let quote = CountOwnedQuote {
        quote: verify_owned_quote(Some(&stored), QUOTE, &owner).unwrap(),
        quote_id: QUOTE,
        owner: &owner,
        request_fingerprint: &seal,
    };
    for (past, planned) in [(1, 1), (3, 0), (9_007_199_254_740_992, 0)] {
        let trace = RefCell::default();
        let tx = Tx {
            payload: Some(stored.clone()),
            admission: Some(Admission {
                previous: past,
                ..Admission::default()
            }),
            ..Tx::new(&slot, &trace)
        };
        let result = run(check_count_ordinary_period(
            tx,
            &slot,
            &quote,
            &gate(&reserve()),
        ));
        if past > 3 {
            assert_eq!(result.unwrap_err(), REFUSAL);
            assert_eq!(
                trace.borrow().calls,
                ["lock", "load", "previous-debits", "rollback"]
            );
        } else {
            let decision: Value = serde_json::from_str(result.unwrap().get()).unwrap();
            assert_eq!(decision["plannedCredits"], planned);
            let mut calls = vec!["lock", "load", "previous-debits"];
            calls.extend(PERIOD_READS);
            calls.push("commit");
            assert_eq!(trace.borrow().calls, calls);
        }
    }
}

#[test]
fn claims_convert_zero_net_capacity_only_for_the_live_execution_and_never_send_on_lost_commit() {
    let slot = slot();
    let owner = owner();
    let query = to_raw_value(&query()).unwrap();
    let key = count_fingerprint(&query).unwrap();
    for case in [
        "ordinary",
        "ordinary-zero",
        "whole-zero",
        "whole-negative",
        "displaced",
        "ended",
        "cap",
        "period-refuses-claim",
        "commit-error",
    ] {
        let trace = RefCell::default();
        let whole = matches!(
            case,
            "whole-zero" | "whole-negative" | "displaced" | "ended"
        );
        let remaining = if case == "whole-negative" { 1 } else { 2 };
        let (stored, _) = approved_fixture(remaining);
        let binding = CountDebitBinding {
            quote: verify_owned_quote(Some(&stored), QUOTE, &owner).unwrap(),
            quote_id: QUOTE,
            owner_fingerprint: OWNER,
            expected_authority_fingerprint: &usage_key(remaining),
            scope_record_id: "scope",
            query: &query,
            query_key: &key,
        };
        let held = || {
            let mut row = allocation(case == "ended");
            row.allocation.converted = 0;
            row
        };
        let mut admission = Admission {
            usage_history: vec![(usage(remaining), AT)],
            period_credits: if case == "period-refuses-claim" {
                49_989
            } else {
                0
            },
            uncertain: u64::from(case == "period-refuses-claim") * 3,
            ..Admission::default()
        };
        if matches!(case, "ordinary-zero" | "whole-zero" | "whole-negative") {
            admission.recent.push(held().allocation);
        }
        if case == "cap" {
            admission.spend.per_kind = 1;
        }
        let tx = Tx {
            payload: Some(stored.clone()),
            admission: Some(admission),
            allocation: if whole { vec![held()] } else { vec![] },
            dberror: (case == "commit-error").then_some("commit"),
            ..Tx::new(&slot, &trace)
        };
        let reserve = reserve();
        let period = gate(&reserve);
        let mode = if whole {
            CountDebitMode::WholeQuote {
                execution_id: if case == "displaced" {
                    EVENT
                } else {
                    EXECUTION
                },
            }
        } else {
            CountDebitMode::Ordinary {
                period: Some(&period),
            }
        };
        let result = run(write_count_claim(tx, &slot, &owner, &binding, mode));
        let mut calls = vec!["lock", "load", "allocation"];
        if !matches!(case, "displaced" | "ended") {
            calls.extend([
                "sealed-approval",
                "latest",
                "latest",
                "usage",
                "usage-history",
                "totals",
                "recent",
                "spent",
            ]);
        }
        if matches!(case, "ordinary" | "whole-zero" | "commit-error") {
            if !whole {
                calls.extend(PERIOD_READS);
            }
            calls.extend(["stamp", "insert", "commit"]);
            let trace = trace.borrow();
            let row = trace
                .row
                .as_ref()
                .unwrap()
                .each_ref()
                .map(|entry| entry.as_deref());
            assert_eq!(
                &row[..8],
                &[
                    Some(EVENT),
                    Some(slot.binding()),
                    Some("debit"),
                    Some(QUOTE),
                    Some(&key),
                    None,
                    Some("scope"),
                    Some("cards")
                ]
            );
            assert_eq!(
                serde_json::from_str::<Value>(row[8].unwrap()).unwrap(),
                json!({"query":query,"credits":1})
            );
            if case == "commit-error" {
                assert_eq!(result, Err(CountLedgerWriteError::Commit("commit")));
            } else {
                assert_eq!(
                    result,
                    Ok(CountDebitClaim::Committed {
                        debit_id: EVENT.into()
                    })
                );
            }
        } else if case == "period-refuses-claim" {
            calls.extend(PERIOD_READS);
            calls.push("rollback");
            let Err(CountLedgerWriteError::Operation(CountLedgerOperationError::PeriodCap(
                decision,
            ))) = result
            else {
                panic!("expected a typed period refusal");
            };
            let decision = json!(decision);
            assert_eq!(decision["plannedCredits"], 1);
            assert_eq!(decision["unreflectedCredits"], 49_992);
        } else {
            assert_eq!(result, Err(REFUSAL));
            calls.push("rollback");
        }
        assert_eq!(trace.borrow().calls, calls);
    }
}

#[test]
fn current_evidence_yields_reuse_but_an_old_unresolved_debit_still_blocks() {
    let slot = slot();
    let owner = owner();
    let (stored, _) = approved_fixture(2);
    let query = to_raw_value(&query()).unwrap();
    let key = count_fingerprint(&query).unwrap();
    let binding = CountDebitBinding {
        quote: verify_owned_quote(Some(&stored), QUOTE, &owner).unwrap(),
        quote_id: QUOTE,
        owner_fingerprint: OWNER,
        expected_authority_fingerprint: &usage_key(2),
        scope_record_id: "scope",
        query: &query,
        query_key: &key,
    };
    for fresh in [true, false] {
        let trace = RefCell::default();
        let latest = || {
            Some(CountClaimLatestDebit {
                event_id: DEBIT.into(),
                recorded_at: "2024-01-01T00:00:00Z".into(),
                result: fresh.then(|| {
                    to_raw_value(&json!({"outcome":"complete","evidence":{
                        "query":query,"validationKind":"page-1-count","sourceId":DEBIT,
                        "totalCount":1,"pageSize":1,"returnedItemCount":1,"returnedPage":1,
                        "observedAt":AT,"expiresAt":EXPIRES
                    }}))
                    .unwrap()
                }),
            })
        };
        let tx = Tx {
            payload: Some(stored.clone()),
            admission: Some(Admission {
                latest: [latest(), latest()].into(),
                ..Admission::default()
            }),
            ..Tx::new(&slot, &trace)
        };
        let result = run(write_count_claim(
            tx,
            &slot,
            &owner,
            &binding,
            CountDebitMode::Ordinary { period: None },
        ));
        let mut calls = vec!["lock", "load", "allocation", "sealed-approval", "latest"];
        if fresh {
            calls.push("commit");
            assert_eq!(result, Ok(CountDebitClaim::ReuseOnly));
        } else {
            calls.extend(["latest", "rollback"]);
            assert_eq!(result, Err(REFUSAL));
        }
        assert_eq!(trace.borrow().calls, calls);
    }
}
