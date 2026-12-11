use std::{
    cell::RefCell,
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
        }
    }
    fn call(&self, name: &'static str) {
        self.trace.borrow_mut().calls.push(name);
    }
}

impl CountLedgerWriteTransaction<&'static str> for Tx<'_> {
    async fn lock_headroom(&mut self, statement: CountLedgerLock) -> Result<(), &'static str> {
        self.call("lock");
        assert_eq!(
            statement.binding(),
            format!("catalog-count:{}", self.slot.binding())
        );
        Ok(())
    }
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
