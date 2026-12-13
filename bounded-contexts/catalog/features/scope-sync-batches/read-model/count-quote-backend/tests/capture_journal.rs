use std::{
    cell::{Cell, RefCell},
    future::{Future, ready},
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};

#[path = "support/capture_planner.rs"]
mod planner_fixture;

const RUN: &str = "00000000-0000-4000-8000-000000000040";
const REQUEST: &str = "00000000-0000-4000-8000-000000000041";
const OTHER: &str = "00000000-0000-4000-8000-000000000042";
const OWNER: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FINGERPRINT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const AT: &str = "2024-02-28T23:55:00.123Z";
const AT_MS: i64 = 1_709_164_500_123;
const TERMINAL_AT: &str = "2024-02-28T23:55:00.140Z";
const EXPIRES: &str = "2024-02-29T00:10:00.123Z";
const REFUSED: CountCaptureJournalError<&str> =
    CountCaptureJournalError::Failed(CountCaptureJournalFailure::Refused);

struct Database {
    rows: RefCell<Vec<Value>>,
    calls: RefCell<Vec<&'static str>>,
}

struct Tx<'a> {
    db: &'a Database,
    pending: Option<Value>,
    fault: Option<&'static str>,
    clock: Cell<(i64, i64)>,
}

impl CountCaptureSealTransaction<&'static str> for Tx<'_> {
    async fn read_latest_owned_capture(
        &mut self,
        owner: CountCaptureOwnerKey<'_>,
    ) -> Result<Option<Box<RawValue>>, &'static str> {
        assert_eq!(owner.bindings(), [OWNER]);
        assert_eq!(self.db.calls.borrow().last(), Some(&"lock"));
        self.db.calls.borrow_mut().push("read-owner");
        Ok(self
            .db
            .rows
            .borrow()
            .last()
            .map(|row| to_raw_value(row).unwrap()))
    }
}

impl CountCaptureJournalTransaction<&'static str> for Tx<'_> {
    async fn lock_capture_journal(&mut self) -> Result<(), &'static str> {
        self.db.calls.borrow_mut().push("lock");
        Ok(())
    }

    async fn read_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> Result<Option<Box<RawValue>>, &'static str> {
        assert_eq!(key.bindings(), [RUN]);
        assert_eq!(
            self.db.calls.borrow().last(),
            Some(&if self.pending.is_some() {
                "append"
            } else {
                "lock"
            })
        );
        self.db.calls.borrow_mut().push("read");
        if let Some(pending) = &self.pending {
            if self.fault == Some("read-back") {
                return Err("read-back");
            }
            let mut pending = pending.clone();
            if self.fault == Some("read-back-changed") {
                pending["receipt"]["classification"]["verdict"] = json!("INCOMPLETE");
            }
            return Ok(Some(to_raw_value(&pending).unwrap()));
        }
        Ok(self
            .db
            .rows
            .borrow()
            .last()
            .map(|value| to_raw_value(value).unwrap()))
    }

    async fn append_capture(&mut self, event: CountCaptureAppend<'_>) -> Result<(), &'static str> {
        let [run, owner, payload] = event.bindings();
        assert_eq!(owner, OWNER);
        match self.db.calls.borrow().last() {
            Some(&"read-owner") => assert_eq!(self.db.latest()["runId"], run),
            Some(&"read") => assert_eq!(run, RUN),
            _ => panic!("append without a retained read"),
        }
        self.db.calls.borrow_mut().push("append");
        if self.fault == Some("append") {
            return Err("append");
        }
        assert!(self.pending.replace(from_str(payload).unwrap()).is_none());
        Ok(())
    }

    fn now_unix_ms(&self) -> i64 {
        let (now, later) = self.clock.get();
        self.clock.set((later, later));
        now
    }
    async fn commit(self) -> Result<(), &'static str> {
        self.db.calls.borrow_mut().push("commit");
        self.db.rows.borrow_mut().extend(self.pending);
        if self.fault == Some("commit") {
            Err("commit")
        } else {
            Ok(())
        }
    }
    async fn rollback(self) -> Result<(), &'static str> {
        self.db.calls.borrow_mut().push("rollback");
        Ok(())
    }
}

impl Database {
    fn new(row: Value) -> Self {
        Self {
            rows: RefCell::new(vec![row]),
            calls: RefCell::default(),
        }
    }
    fn apply(
        &self,
        phase: CountCapturePhase,
        change: CountCaptureChange<'_>,
    ) -> Result<CountCaptureJournalResult, CountCaptureJournalError<&'static str>> {
        self.change("staging", binding(phase), change, None)
    }
    fn change(
        &self,
        environment: &str,
        binding: CountCaptureRequestBinding<'_>,
        change: CountCaptureChange<'_>,
        fault: Option<&'static str>,
    ) -> Result<CountCaptureJournalResult, CountCaptureJournalError<&'static str>> {
        self.calls.borrow_mut().clear();
        let tx = Tx {
            db: self,
            pending: None,
            fault,
            clock: Cell::new((AT_MS, AT_MS)),
        };
        let slot = CountAccountSlot::from_configuration(environment, "fixture");
        let future = change_count_capture(tx, &slot, &binding, change);
        match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("synchronous transaction fixture waited"),
        }
    }
    fn latest(&self) -> Value {
        self.rows.borrow().last().unwrap().clone()
    }
    fn retain(
        &self,
        environment: &str,
        snapshot: &Value,
        receipt: &Value,
        fault: Option<&'static str>,
    ) -> Result<Value, CountCaptureJournalError<&'static str>> {
        self.calls.borrow_mut().clear();
        let sealed =
            CountCaptureSealedRun::from_snapshot(&to_raw_value(snapshot).unwrap(), RUN, OWNER)
                .ok_or(REFUSED)?;
        let tx = Tx {
            db: self,
            pending: None,
            fault,
            clock: Cell::new((AT_MS, AT_MS)),
        };
        let slot = CountAccountSlot::from_configuration(environment, "fixture");
        let receipt = to_raw_value(receipt).unwrap();
        let future = retain_count_capture_receipt(tx, &slot, &sealed, &receipt);
        match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result.map(|raw| from_str(raw.get()).unwrap()),
            Poll::Pending => panic!("synchronous transaction fixture waited"),
        }
    }
    fn verify_calls(&self, expected: &[&str]) {
        assert_eq!(*self.calls.borrow(), expected);
    }

    fn seal(
        &self,
        environment: &str,
        request: &CountCaptureSealRequest<'_>,
        fault: Option<&'static str>,
    ) -> Result<Value, CountCaptureJournalError<&'static str>> {
        self.calls.borrow_mut().clear();
        let tx = Tx {
            db: self,
            pending: None,
            fault,
            clock: Cell::new((AT_MS, AT_MS + 17)),
        };
        let slot = CountAccountSlot::from_configuration(environment, "fixture");
        let future = seal_count_capture(tx, &slot, OWNER, request);
        match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result.map(|raw| from_str(raw.get()).unwrap()),
            Poll::Pending => panic!("synchronous transaction fixture waited"),
        }
    }
}

fn binding(phase: CountCapturePhase) -> CountCaptureRequestBinding<'static> {
    CountCaptureRequestBinding {
        run_id: RUN,
        owner_hash: OWNER,
        request_id: REQUEST,
        phase,
    }
}

fn row(phase: CountCapturePhase) -> Value {
    let phases: Vec<_> = [
        CountCapturePhase::Baseline,
        CountCapturePhase::Bootstrap,
        CountCapturePhase::Quote,
        CountCapturePhase::Acquisition,
        CountCapturePhase::Preview,
        CountCapturePhase::PreConfirm,
    ]
    .into_iter()
    .take_while(|candidate| *candidate <= phase)
    .collect();
    let fixture: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    let mut row = fixture["before"].clone();
    row["expiresAt"] = json!(EXPIRES);
    row["phases"] = json!(phases);
    row["request"] = json!({"requestId":REQUEST,"phase":phase});
    row["windows"] = json!([{"phase":phase,"startedAt":"2024-02-28T23:54:00Z","endedAt":null}]);
    row["periodLedger"] = json!({"plannedCredits":11,"decision":{
            "admitted":true,"reason":null,"runId":"fixture","observedAt":AT,
            "period":{"startsAt":"2024-02-01T00:00:00Z","endsAt":"2024-03-01T00:00:00Z","overageCreditsConsumed":0},
            "plannedCredits":11,"consumedCredits":30,"unreflectedCredits":0
        },"terminal":null});
    row
}

fn usage(
    purpose: CountCapturePurpose,
    unit_key: Option<CountCaptureUnit>,
) -> CountCaptureChange<'static> {
    CountCaptureChange::Debit(CountCapturePossibleSend {
        category: CountCaptureCategory::Usage,
        usage: Some(CountCaptureSendUsage { purpose, unit_key }),
        request_fingerprint: FINGERPRINT,
    })
}
fn cards() -> CountCaptureChange<'static> {
    CountCaptureChange::Debit(CountCapturePossibleSend {
        category: CountCaptureCategory::Cards,
        usage: None,
        request_fingerprint: FINGERPRINT,
    })
}

#[test]
fn exact_sql_is_the_incumbent_journal_not_the_quote_headroom_lock() {
    let source = include_str!("../../count-capture-store.ts");
    for statement in [
        CAPTURE_JOURNAL_LOCK_SQL,
        CAPTURE_JOURNAL_LATEST_SQL,
        CAPTURE_JOURNAL_OWNER_LATEST_SQL,
        CAPTURE_JOURNAL_OWNED_RUNS_SQL,
        CAPTURE_JOURNAL_APPEND_SQL,
    ] {
        assert!(source.contains(statement));
    }
    assert!(source.contains(&format!("[\"{CAPTURE_JOURNAL_LOCK_KEY}\"]")));
    assert_ne!(CAPTURE_JOURNAL_LOCK_KEY, "catalog-count");
}

struct NoticeFixture {
    db: Database,
    owned: Vec<Value>,
    fault: Option<&'static str>,
}

impl CaptureNoticeRuntime for NoticeFixture {
    type Error = &'static str;
    type Journal<'a> = Tx<'a>;

    async fn read_owned_runs(
        &self,
        key: CountCaptureOwnerKey<'_>,
    ) -> Result<Vec<Box<RawValue>>, Self::Error> {
        assert_eq!(key.bindings(), [OWNER]);
        self.db.calls.borrow_mut().push("active-owner");
        Ok(self
            .owned
            .iter()
            .map(|row| to_raw_value(row).unwrap())
            .collect())
    }

    fn now_unix_ms(&self) -> i64 {
        AT_MS
    }

    async fn notice_transaction(&self) -> Result<Self::Journal<'_>, Self::Error> {
        self.db.calls.borrow_mut().push("begin");
        Ok(Tx {
            db: &self.db,
            pending: None,
            fault: self.fault,
            clock: Cell::new((AT_MS, AT_MS)),
        })
    }

    async fn read_committed_notice_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> Result<Option<Box<RawValue>>, Self::Error> {
        assert_eq!(key.bindings(), [RUN]);
        assert_eq!(self.db.calls.borrow().last(), Some(&"commit"));
        self.db.calls.borrow_mut().push("committed-readback");
        let mut row = self.db.latest();
        match self.fault {
            Some("missing-committed") => return Ok(None),
            Some("foreign-committed") => row["ownerHash"] = json!("b".repeat(64)),
            Some("changed-committed") => row["notice"]["body"]["caps"]["total"] = json!(0),
            Some("storage-committed") => return Err("post-commit storage"),
            _ => {}
        }
        Ok(Some(to_raw_value(&row).unwrap()))
    }
}

impl NoticeFixture {
    fn run(
        &self,
        environment: &str,
        owner: &str,
    ) -> Result<Box<RawValue>, CaptureNoticeCommandError<&str>> {
        let slot = CountAccountSlot::from_configuration(environment, "fixture");
        let attempt = run_count_capture_initial_notice(self, &slot, "fixture", owner);
        match pin!(attempt).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("synchronous notice fixture waited"),
        }
    }
}

fn ready_for_notice() -> Value {
    let mut seed = row(CountCapturePhase::Baseline);
    seed["request"] = Value::Null;
    seed["notice"] = Value::Null;
    seed["windows"][0]["endedAt"] = json!(AT);
    seed
}

fn ready_for_quote_readback() -> Value {
    let mut seed = row(CountCapturePhase::Quote);
    seed["request"] = Value::Null;
    seed["windows"][0]["endedAt"] = json!(AT);
    let selection = &seed["baseline"]["selection"];
    let targets = ["cards", "sealed"].into_iter().enumerate().map(|(i, kind)| {
        let unit = &seed["baseline"]["units"][i + 1];
        json!({
            "scopeRecordId": seed["scopeRecordId"], "blocked": false, "source": null,
            "query": {"environment":"staging","accountRevision":selection["accountRevision"],
                "profileKey":unit["profileKey"],"profileVersion":unit["profileVersion"],
                "unitKey":unit["unitKey"],"languageCode":"en","parentValue":"OP01","providerKey":"scrydex",
                "productDomain":"one-piece","kind":kind,"requestFingerprint":FINGERPRINT},
        })
    }).collect::<Vec<_>>();
    seed["quote"] = json!({
        "quoteId":OTHER,"fingerprint":FINGERPRINT,"membershipFingerprint":OWNER,
        "selection":{"mode":"ids","scopeRecordIds":[seed["scopeRecordId"]]},
        "authority":{"fingerprint":OWNER,"allowed":true,"headroom":10},
        "targets":targets,"plannedCredits":2,"cap":2,"expiresAt":AT,"state":"quoted",
    });
    seed
}

struct QuoteCommandFixture {
    db: Database,
    roster: Value,
    stored_quote: Value,
    authority: Value,
    fault: Option<&'static str>,
}

impl QuoteCommandFixture {
    fn new() -> Self {
        let mut seed = ready_for_quote_readback();
        let mut quote = seed["quote"].clone();
        quote.as_object_mut().unwrap().remove("fingerprint");
        quote["fingerprint"] = json!(count_fingerprint(&to_raw_value(&quote).unwrap()).unwrap());
        seed["quote"] = quote.clone();
        let owner =
            json_wire_fingerprint(r#"{"account":"acct","tenantId":"tenant","user":"user"}"#);
        Self {
            roster: seed["baseline"].clone(),
            db: Database::new(seed),
            stored_quote: json!({"owner":owner,"quote":quote}),
            authority: json!({"allowed":true,"fingerprint":OWNER,"headroom":10}),
            fault: None,
        }
    }

    fn call(&self, step: &'static str) {
        self.db.calls.borrow_mut().push(step);
    }

    fn run(&mut self) -> Result<Box<RawValue>, CaptureQuoteReadbackError<&'static str>> {
        let slot = CountAccountSlot::from_configuration("staging", "fixture");
        let owner = QuoteOwner::from_admitted_context("tenant", "acct", "user");
        let attempt = run_count_capture_quote_readback(self, &slot, "fixture", OWNER, &owner);
        match pin!(attempt).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("synchronous quote command fixture waited"),
        }
    }

    fn final_notice(&mut self) -> Result<Box<RawValue>, CaptureQuoteReadbackError<&'static str>> {
        let slot = CountAccountSlot::from_configuration("staging", "fixture");
        let owner = QuoteOwner::from_admitted_context("tenant", "acct", "user");
        let attempt = run_count_capture_final_notice(self, &slot, "fixture", OWNER, &owner);
        match pin!(attempt).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("synchronous notice command fixture waited"),
        }
    }

    fn final_notice_fixture(reuse_count: usize) -> Self {
        let mut f = Self::new();
        let mut rows = f.db.rows.borrow_mut();
        let seed = rows.last_mut().unwrap();
        seed["quoteReadBackAt"] = json!(AT);
        seed["quoteUsage"] = json!({
            "bootstrap":"skipped","creditState":"available","totalCredits":50,
            "remainingCredits":30,"usedCredits":20,"observedAt":"2024-02-28T23:54:00.123Z",
            "ageMs":0,"providerUpdatedAt":null,"lagCategory":"unobserved",
            "unreflectedCredits":1,"reservedCredits":2,"additionalUsageCredits":1,"persisted":true
        });
        let quote = &mut seed["quote"];
        for target in quote["targets"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .take(reuse_count)
        {
            target["source"] = json!({
                "query":target["query"],"validationKind":"complete-cache","sourceId":"cache-synthetic",
                "totalCount":1,"pageSize":1,"observedAt":"2024-02-28T23:40:00.123Z","expiresAt":AT
            });
        }
        let missing = 2 - reuse_count;
        quote["cap"] = json!(missing);
        quote["plannedCredits"] = json!(missing);
        quote.as_object_mut().unwrap().remove("fingerprint");
        quote["fingerprint"] = json!(count_fingerprint(&to_raw_value(&quote).unwrap()).unwrap());
        f.stored_quote["quote"] = quote.clone();
        drop(rows);
        f
    }
}

impl CaptureBaselineReads for QuoteCommandFixture {
    type Error = &'static str;
    async fn read_scope(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> Result<Vec<CaptureBaselineScopeRow>, Self::Error> {
        self.call("scope");
        let selection = &self.roster["selection"];
        assert_eq!(
            scope.binding(),
            selection["scopeRecordId"].as_str().unwrap()
        );
        Ok(vec![CaptureBaselineScopeRow {
            scope_record_id: scope.binding().to_owned(),
            product_domain: "one-piece".to_owned(),
            scope_kind: "set".to_owned(),
            lifecycle_status: "active".to_owned(),
            updated_at: selection["scopeRecordVersion"].as_str().unwrap().to_owned(),
        }])
    }
    async fn read_accepted_mappings(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> Result<Vec<CaptureBaselineMappingRow>, Self::Error> {
        self.call("mappings");
        Ok(self.roster["units"]
            .as_array()
            .unwrap()
            .iter()
            .map(|u| CaptureBaselineMappingRow {
                mapping_id: u["mappingId"].as_str().unwrap().to_owned(),
                scope_record_id: scope.binding().to_owned(),
                provider_key: "scrydex".to_owned(),
                unit_key: u["unitKey"].as_str().unwrap().to_owned(),
                set_id: Some("OP01".to_owned()),
                updated_at: u["mappingVersion"].as_str().unwrap().to_owned(),
            })
            .collect())
    }
    async fn read_scrydex_profile_versions(
        &self,
    ) -> Result<Vec<CaptureBaselineProfileRow>, Self::Error> {
        self.call("profiles");
        Ok(self.roster["units"]
            .as_array()
            .unwrap()
            .iter()
            .map(|u| CaptureBaselineProfileRow {
                profile_key: u["profileKey"].as_str().unwrap().to_owned(),
                profile_version: u["profileVersion"].as_str().unwrap().to_owned(),
                active: true,
                lifecycle: "active".to_owned(),
                unit_key: Some(u["unitKey"].as_str().unwrap().to_owned()),
            })
            .collect())
    }
    async fn read_retained_count_authority(
        &self,
        slot: &CountAccountSlot,
    ) -> Result<Box<RawValue>, Self::Error> {
        self.call("authority");
        assert_eq!(
            slot.binding(),
            CountAccountSlot::from_configuration("staging", "fixture").binding()
        );
        Ok(to_raw_value(&self.authority).unwrap())
    }
    async fn read_effect_counts(&self) -> Result<CaptureBaselineEffectCounts, Self::Error> {
        panic!("quote readback must not read baseline effects")
    }
    fn now_unix_ms(&self) -> i64 {
        AT_MS
    }
}

impl CaptureBaselineRuntime for QuoteCommandFixture {
    type Journal<'a> = Tx<'a>;
    async fn journal_transaction(&self) -> Result<Self::Journal<'_>, Self::Error> {
        let prior = self.db.calls.borrow().last().copied();
        self.call("begin");
        Ok(Tx {
            db: &self.db,
            pending: None,
            fault: match (self.fault, prior) {
                (Some("ack-commit"), Some("committed-notice"))
                | (Some("capture-debit-commit"), Some("quote-debit"))
                | (Some("capture-settle-commit"), Some("capture-transport"))
                | (Some("planner-debit-commit" | "planner-retain-commit"), Some("profiles"))
                | (Some("planner-settle-commit"), Some("planner-usage-send")) => Some("commit"),
                (Some("planner-finish-commit"), Some("commit"))
                    if self.db.latest()["reads"]
                        .as_array()
                        .is_some_and(|reads| reads.len() == 1) =>
                {
                    Some("commit")
                }
                _ => self.fault,
            },
            clock: Cell::new((AT_MS, AT_MS)),
        })
    }
}

impl CaptureQuoteReadbackRuntime for QuoteCommandFixture {
    async fn read_owned_capture_runs(
        &self,
        key: CountCaptureOwnerKey<'_>,
    ) -> Result<Vec<Box<RawValue>>, &'static str> {
        self.call("active-owner");
        assert_eq!(key.bindings(), [OWNER]);
        Ok(vec![to_raw_value(&self.db.latest()).unwrap()])
    }
}

impl CaptureFinalNoticeRuntime for QuoteCommandFixture {
    async fn read_committed_final_notice_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> Result<Option<Box<RawValue>>, &'static str> {
        self.call("committed-notice");
        assert_eq!(key.bindings(), [RUN]);
        let mut row = self.db.latest();
        assert!(row["finalNotice"]["recordedAt"].is_string());
        assert!(row["finalNotice"]["readBackAt"].is_null());
        match self.fault {
            Some("missing-committed") => return Ok(None),
            Some("stale-notice") => row["finalNotice"] = Value::Null,
            Some("foreign-committed") => row["ownerHash"] = json!(FINGERPRINT),
            Some("changed-during-ack") => {
                let mut raced = row.clone();
                raced["finalNotice"]["recordedAt"] = json!(TERMINAL_AT);
                self.db.rows.borrow_mut().push(raced);
            }
            _ => {}
        }
        Ok(Some(to_raw_value(&row).unwrap()))
    }
}

impl RetainedQuoteReads for QuoteCommandFixture {
    type Error = &'static str;
    async fn stored_quote(
        &mut self,
        query: StoredQuoteQuery<'_>,
    ) -> Result<Option<Box<RawValue>>, Self::Error> {
        self.call("stored-quote");
        assert_eq!(
            query.bindings(),
            [
                CountAccountSlot::from_configuration("staging", "fixture").binding(),
                OTHER
            ]
        );
        Ok(Some(to_raw_value(&self.stored_quote).unwrap()))
    }
    async fn historical_results(
        &mut self,
        query: HistoricalResultsQuery<'_>,
    ) -> Result<Vec<HistoricalResult>, Self::Error> {
        self.call("history");
        assert_eq!(query.bindings()[1], OTHER);
        Ok(Vec::new())
    }
    async fn latest_debits(
        &mut self,
        queries: &[LatestDebitQuery<'_>],
    ) -> Result<Vec<LatestObservation>, Self::Error> {
        self.call("debits");
        let keys: Vec<_> = self.stored_quote["quote"]["targets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|target| count_fingerprint(&to_raw_value(&target["query"]).unwrap()).unwrap())
            .collect();
        assert_eq!(
            queries.iter().map(|q| q.bindings()[1]).collect::<Vec<_>>(),
            keys
        );
        Ok(queries
            .iter()
            .map(|_| LatestObservation {
                read_at_ms: AT_MS,
                debit: None,
            })
            .collect())
    }
    async fn quote_state(
        &mut self,
        query: QuoteStateQuery<'_>,
    ) -> Result<Option<QuoteStateRow>, Self::Error> {
        self.call("state");
        assert_eq!(query.bindings(), [OTHER]);
        Ok(
            (self.fault == Some("projected-quote-changed")).then_some(QuoteStateRow {
                approvals: 1,
                outcomes: vec![Some("failed".to_owned())],
            }),
        )
    }
}

#[test]
fn quote_command_composes_exact_owner_roster_authority_projection_and_one_commit() {
    let mut f = QuoteCommandFixture::new();
    let seed = f.db.latest();
    let result: Value = from_str(f.run().unwrap().get()).unwrap();
    assert_eq!(result, json!({"quote":seed["quote"]}));
    let mut next = seed;
    next["quoteReadBackAt"] = json!(AT);
    assert_eq!(f.db.latest(), next);
    assert_eq!(
        *f.db.calls.borrow(),
        [
            "active-owner",
            "scope",
            "mappings",
            "profiles",
            "authority",
            "stored-quote",
            "history",
            "debits",
            "state",
            "begin",
            "lock",
            "read",
            "append",
            "commit",
        ]
    );
}

#[test]
fn quote_command_stops_only_the_selected_run_after_a_preflight_refusal() {
    for (fault, last) in [
        ("roster", "profiles"),
        ("authority", "authority"),
        ("headroom", "authority"),
        ("owned-quote", "stored-quote"),
        ("projected-quote-changed", "state"),
    ] {
        let mut f = QuoteCommandFixture::new();
        match fault {
            "roster" => f.roster["units"][0]["profileVersion"] = json!("different-version"),
            "authority" => f.authority["fingerprint"] = json!("different-fingerprint"),
            "headroom" => f.authority["headroom"] = json!(9),
            "owned-quote" => f.stored_quote["owner"] = json!("foreign-owner"),
            _ => f.fault = Some(fault),
        }
        let error = f.run().unwrap_err();
        assert_eq!(
            error,
            if fault == "owned-quote" {
                CaptureQuoteReadbackError::QuoteRead(ReadRetainedQuoteError::Refused)
            } else {
                CaptureQuoteReadbackError::Refused
            }
        );
        let calls = f.db.calls.borrow();
        let begin = calls.iter().position(|call| *call == "begin").unwrap();
        assert_eq!(calls[begin - 1], last, "{fault}");
        assert_eq!(
            &calls[begin..],
            ["begin", "lock", "read", "append", "commit"],
            "{fault}"
        );
        assert_eq!(f.db.rows.borrow().len(), 2);
        assert_eq!(f.db.latest()["status"], "stopped");
        assert_eq!(f.db.latest()["quoteReadBackAt"], Value::Null);
    }
}

#[test]
fn quote_command_never_stops_an_unselected_owner_or_replays_an_ambiguous_write() {
    let mut foreign = QuoteCommandFixture::new();
    foreign.db.rows.borrow_mut()[0]["ownerHash"] = json!(FINGERPRINT);
    assert_eq!(
        foreign.run().unwrap_err(),
        CaptureQuoteReadbackError::Refused
    );
    assert_eq!(*foreign.db.calls.borrow(), ["active-owner"]);
    assert_eq!(foreign.db.rows.borrow().len(), 1);

    let mut ambiguous = QuoteCommandFixture::new();
    ambiguous.fault = Some("commit");
    assert_eq!(
        ambiguous.run().unwrap_err(),
        CaptureQuoteReadbackError::Record(CountCaptureJournalError::Commit("commit"))
    );
    assert_eq!(
        ambiguous
            .db
            .calls
            .borrow()
            .iter()
            .filter(|&&call| call == "append")
            .count(),
        1
    );
    assert_eq!(ambiguous.db.rows.borrow().len(), 2);
    assert_eq!(ambiguous.db.latest()["quoteReadBackAt"], AT);
    assert_eq!(ambiguous.db.latest()["status"], "open");
}

#[test]
fn final_notice_recomputes_age_and_remaining_cap_and_checks_the_committed_notice() {
    for reused in 0..=2 {
        let mut f = QuoteCommandFixture::final_notice_fixture(reused);
        let original = f.db.latest();
        let response: Value = from_str(f.final_notice().unwrap().get()).unwrap();
        let rows = f.db.rows.borrow();
        assert_eq!(rows.len(), 3);
        let quote = &original["quote"];
        let mut usage = original["quoteUsage"].clone();
        usage["ageMs"] = json!(60_000);
        let targets = quote["targets"].as_array().unwrap();
        let body = json!({
            "quoteId":OTHER,"fingerprint":quote["fingerprint"],"membershipFingerprint":quote["membershipFingerprint"],
            "authority":quote["authority"],"expiresAt":AT,"plannedCount":2-reused,"serverCap":2-reused,
            "perKindBound":1,"plannedKinds":&["cards","sealed"][reused..],"reused":&targets[..reused],
            "remainingPreview":4,"remainingPreConfirm":4,"remainingTotal":10-reused,
            "usage":usage,"host":original["host"],"countDebits":"separate-from-batch-reservation"
        });
        let fingerprint = count_fingerprint(&to_raw_value(&body).unwrap()).unwrap();
        let mut written = original;
        written["finalNotice"] =
            json!({"recordedAt":AT,"fingerprint":fingerprint,"readBackAt":null,"body":body});
        assert_eq!(rows[1], written);
        written["finalNotice"]["readBackAt"] = json!(AT);
        assert_eq!(rows[2], written);
        assert_eq!(response, json!({"notice":written["finalNotice"]}));
        let calls = f.db.calls.borrow();
        assert_eq!(
            &calls[9..],
            [
                "begin",
                "lock",
                "read",
                "append",
                "commit",
                "committed-notice",
                "begin",
                "lock",
                "read",
                "append",
                "commit"
            ]
        );
    }
}

#[test]
fn final_notice_refuses_missing_prerequisites_and_never_acknowledges_a_changed_row() {
    for field in ["quoteReadBackAt", "quoteUsage"] {
        let mut f = QuoteCommandFixture::final_notice_fixture(0);
        f.db.rows.borrow_mut()[0][field] = Value::Null;
        assert_eq!(
            f.final_notice().unwrap_err(),
            CaptureQuoteReadbackError::Record(REFUSED)
        );
        assert_eq!(f.db.rows.borrow().len(), 2);
        assert_eq!(f.db.latest()["status"], "stopped");
        assert!(f.db.latest()["finalNotice"].is_null());
    }
    for fault in [
        "missing-committed",
        "stale-notice",
        "foreign-committed",
        "changed-during-ack",
    ] {
        let mut f = QuoteCommandFixture::final_notice_fixture(0);
        f.fault = Some(fault);
        let expected = if fault == "changed-during-ack" {
            CaptureQuoteReadbackError::NoticeReadback(REFUSED)
        } else {
            CaptureQuoteReadbackError::UnusableCommittedNotice
        };
        assert_eq!(f.final_notice().unwrap_err(), expected);
        assert_eq!(f.db.latest()["status"], "stopped");
        assert!(f.db.latest()["finalNotice"]["readBackAt"].is_null());
    }
}

#[test]
fn final_notice_does_not_replay_either_ambiguous_commit() {
    for fault in ["commit", "ack-commit"] {
        let mut f = QuoteCommandFixture::final_notice_fixture(0);
        f.fault = Some(fault);
        let commit = CountCaptureJournalError::Commit("commit");
        if fault == "commit" {
            assert_eq!(
                f.final_notice().unwrap_err(),
                CaptureQuoteReadbackError::Record(commit)
            );
            assert_eq!(f.db.rows.borrow().len(), 2);
            assert!(!f.db.calls.borrow().contains(&"committed-notice"));
            assert!(f.db.latest()["finalNotice"]["readBackAt"].is_null());
        } else {
            assert_eq!(
                f.final_notice().unwrap_err(),
                CaptureQuoteReadbackError::NoticeReadback(commit)
            );
            assert_eq!(f.db.rows.borrow().len(), 3);
            assert_eq!(f.db.latest()["finalNotice"]["readBackAt"], AT);
        }
        assert_eq!(f.db.latest()["status"], "open");
    }
}

fn acquisition_seed(reused: usize) -> Value {
    let mut f = QuoteCommandFixture::final_notice_fixture(reused);
    f.db.rows.borrow_mut()[0]["usage"] = json!({
        "recordedAt":AT,"state":"persisted","required":11,
        "authority":{"fingerprint":OWNER,"allowed":true,"headroom":30}
    });
    f.final_notice().unwrap();
    f.db.latest()
}

type AcquireError = CaptureAcquisitionCommandError<&'static str, &'static str, &'static str>;

impl QuoteCommandFixture {
    fn acquisition_command_fixture(reused: usize) -> Self {
        let mut f = Self::final_notice_fixture(reused);
        let mut rows = f.db.rows.borrow_mut();
        let seed = rows.last_mut().unwrap();
        seed["usage"] = json!({
            "recordedAt":AT,"state":"persisted","required":11,
            "authority":{"fingerprint":OWNER,"allowed":true,"headroom":30}
        });
        let quote = &mut seed["quote"];
        for (target, kind) in quote["targets"].as_array_mut().unwrap().iter_mut().zip([
            ScrydexCountKind::OnePieceCards,
            ScrydexCountKind::OnePieceSealed,
        ]) {
            target["query"]["requestFingerprint"] = json!(
                ScrydexCountRequest::page_one(
                    kind,
                    target["query"]["parentValue"].as_str().unwrap()
                )
                .unwrap()
                .fingerprint()
                .unwrap()
            );
            if !target["source"].is_null() {
                target["source"]["query"] = target["query"].clone();
            }
        }
        quote.as_object_mut().unwrap().remove("fingerprint");
        quote["fingerprint"] = json!(count_fingerprint(&to_raw_value(&quote).unwrap()).unwrap());
        f.stored_quote["quote"] = quote.clone();
        drop(rows);
        f.final_notice().unwrap();
        f.db.calls.borrow_mut().clear();
        f
    }

    fn acquire(&mut self, fingerprint: Option<&str>) -> Result<Box<RawValue>, AcquireError> {
        let fingerprint = fingerprint
            .unwrap_or(self.stored_quote["quote"]["fingerprint"].as_str().unwrap())
            .to_owned();
        let slot = CountAccountSlot::from_configuration("staging", "fixture");
        let owner = QuoteOwner::from_admitted_context("tenant", "acct", "user");
        let attempt = run_count_capture_acquisition(
            self,
            &slot,
            "fixture",
            CaptureAcquisitionInput {
                owner_hash: OWNER,
                quote_owner: &owner,
                request_id: REQUEST,
                quote_id: OTHER,
                fingerprint: &fingerprint,
            },
        );
        match pin!(attempt).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("synchronous acquisition fixture waited"),
        }
    }

    fn times_called(&self, step: &str) -> usize {
        self.db
            .calls
            .borrow()
            .iter()
            .filter(|&&call| call == step)
            .count()
    }
}

impl CountSelectionReads for QuoteCommandFixture {
    type ResolveError = &'static str;
    async fn resolve_count_selection(
        &mut self,
        selection: &RawValue,
    ) -> Result<CountSelectionResolution, Self::ResolveError> {
        self.call("resolve");
        let quote = &self.stored_quote["quote"];
        assert_eq!(
            from_str::<Value>(selection.get()).unwrap(),
            quote["selection"]
        );
        Ok(CountSelectionResolution {
            membership_fingerprint: quote["membershipFingerprint"].as_str().unwrap().to_owned(),
            targets: quote["targets"]
                .as_array()
                .unwrap()
                .iter()
                .map(|target| to_raw_value(target).unwrap())
                .collect(),
        })
    }
    fn now_unix_ms(&self) -> i64 {
        AT_MS
    }
}

impl CountQuoteContext for QuoteCommandFixture {
    type LedgerError = &'static str;
    async fn read_count_authority(&mut self) -> Result<ObservedCountAuthority, Self::LedgerError> {
        self.call("quote-authority");
        Ok(ObservedCountAuthority {
            fingerprint: OWNER.into(),
            allowed: true,
            headroom: Some(10),
        })
    }
    fn count_acquisition_enabled(&self) -> bool {
        true
    }
}

impl CountAttemptPorts for QuoteCommandFixture {
    type Period = ();
    async fn claim_debit(
        &mut self,
        count: &CountDebitBinding<'_>,
        mode: CountDebitMode<'_, Self::Period>,
    ) -> CountDebitClaim {
        assert!(matches!(mode, CountDebitMode::Ordinary { period: None }));
        assert!(self.db.latest()["approvalAt"].is_string());
        assert_eq!(count.quote_id, OTHER);
        assert_eq!(count.owner_fingerprint, self.stored_quote["owner"]);
        self.call("quote-debit");
        if self.fault == Some("quote-debit-refused") {
            CountDebitClaim::Refused
        } else {
            CountDebitClaim::Committed {
                debit_id: format!("quote-debit-{}", self.times_called("quote-debit")),
            }
        }
    }
    async fn send_once(
        &mut self,
        _: &CountDebitBinding<'_>,
        _: &str,
        _: &ScrydexCountRequest,
    ) -> Result<CountPageResponse, CountAttemptFailure> {
        panic!("ordinary transport cannot send for a capture")
    }
    async fn record_result(
        &mut self,
        _: &CountDebitBinding<'_>,
        debit_id: &str,
        result: &RawValue,
    ) -> bool {
        assert_eq!(
            debit_id,
            format!("quote-debit-{}", self.times_called("quote-debit"))
        );
        self.call(
            match from_str::<Value>(result.get()).unwrap()["outcome"].as_str() {
                Some("complete") => "quote-result-complete",
                Some("failed") => "quote-result-failed",
                Some("uncertain") => "quote-result-uncertain",
                _ => panic!("unknown quote attempt outcome"),
            },
        );
        self.fault != Some("quote-result-commit")
    }
}

impl CountAcquisitionPorts for QuoteCommandFixture {
    async fn load_owned_quote(
        &mut self,
        quote_id: &str,
        owner: &str,
    ) -> Result<Option<Box<RawValue>>, Self::LedgerError> {
        self.call("engine-quote");
        assert_eq!(quote_id, OTHER);
        assert_eq!(owner, self.stored_quote["owner"]);
        Ok(Some(to_raw_value(&self.stored_quote).unwrap()))
    }
    async fn admit_ordinary_period(
        &mut self,
        _: &CountOwnedQuote<'_>,
        _: &Self::Period,
    ) -> Result<Box<RawValue>, Self::LedgerError> {
        panic!("the capture period is checked in the capture journal")
    }
    async fn reserve_whole_quote(
        &mut self,
        _: &CountOwnedQuote<'_>,
        _: &ObservedCountAuthority,
        _: Option<&Self::Period>,
    ) -> Result<CountWholeReservation, Self::LedgerError> {
        panic!("capture uses per-target claims")
    }
    async fn approve_count_quote(
        &mut self,
        _: &CountOwnedQuote<'_>,
    ) -> Result<(), Self::LedgerError> {
        assert!(self.db.latest()["approvalAt"].is_string());
        self.call("quote-approval");
        Ok(())
    }
    async fn end_count_allocation(
        &mut self,
        _: &CountOwnedQuote<'_>,
        _: &str,
        _: CountAttemptState,
    ) -> bool {
        panic!("no allocation to end")
    }
}

impl CaptureAcquisitionRuntime for QuoteCommandFixture {
    async fn send_captured_once(
        &mut self,
        capture: &CountCaptureRequestBinding<'_>,
        count: &CountDebitBinding<'_>,
        debit_id: &str,
        wire: &ScrydexCountRequest,
    ) -> Result<CapturedCountPage, CountAttemptFailure> {
        assert_eq!(
            (capture.run_id, capture.owner_hash, capture.request_id),
            (RUN, OWNER, REQUEST)
        );
        assert_eq!(capture.phase, CountCapturePhase::Acquisition);
        assert_eq!(count.quote_id, OTHER);
        assert_eq!(
            debit_id,
            format!("quote-debit-{}", self.times_called("quote-debit"))
        );
        assert!(self.db.calls.borrow().ends_with(&[
            "quote-debit",
            "begin",
            "lock",
            "read",
            "append",
            "commit"
        ]));
        let row = self.db.latest();
        let send = row["sends"].as_array().unwrap().last().unwrap();
        assert_eq!(send["requestId"], REQUEST);
        assert_eq!(send["requestFingerprint"], wire.fingerprint().unwrap());
        assert!(send["status"].is_null());
        assert_eq!(wire.query()[0], ("page", "1".into()));
        self.call("capture-transport");
        Ok(CapturedCountPage {
            status: if self.fault == Some("http-503") {
                503
            } else {
                200
            },
            redirected: self.fault == Some("redirected"),
            page: Ok(CountPageResponse {
                body: to_raw_value(&if self.fault == Some("bad-body") {
                    json!({})
                } else {
                    json!({"total_count":2,"page_size":1,"page":1,"count":1,"data":[{}]})
                })
                .unwrap(),
                observed_unix_ms: AT_MS,
            }),
        })
    }
}

#[test]
fn capture_acquisition_only_sends_when_both_ledgers_acknowledge_then_retains_and_finishes() {
    for reused in 0..=2 {
        let mut f = QuoteCommandFixture::acquisition_command_fixture(reused);
        assert_eq!(f.acquire(None).unwrap().get(), r#"{"retained":true}"#);
        assert_eq!(f.times_called("scope"), 2);
        assert_eq!(f.times_called("quote-debit"), 2 - reused);
        assert_eq!(f.times_called("capture-transport"), 2 - reused);
        assert_eq!(f.times_called("quote-result-complete"), 2 - reused);
        for send in f.db.latest()["sends"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["requestId"] == REQUEST)
        {
            assert_eq!(send["status"], 200);
        }
        assert_eq!(f.db.latest()["acquisition"]["state"], "complete");
        assert!(f.db.latest()["request"].is_null());
    }
}

#[test]
fn capture_acquisition_stops_before_send_on_changed_quote_or_unacknowledged_debit() {
    use CaptureAcquisitionCommandError::Journal;
    use CaptureAcquisitionJournalError::Write;
    use CaptureAcquisitionStage::{Approve, Debit, Retain};
    let mut wrong = QuoteCommandFixture::acquisition_command_fixture(0);
    assert_eq!(
        wrong.acquire(Some(FINGERPRINT)).unwrap_err(),
        Journal(Approve, Write(REFUSED))
    );
    assert_eq!(wrong.times_called("quote-debit"), 0);
    for (fault, error) in [
        ("quote-debit-refused", Journal(Retain, Write(REFUSED))),
        (
            "capture-debit-commit",
            Journal(Debit, Write(CountCaptureJournalError::Commit("commit"))),
        ),
    ] {
        let mut f = QuoteCommandFixture::acquisition_command_fixture(0);
        f.fault = Some(fault);
        assert_eq!(f.acquire(None).unwrap_err(), error);
        assert_eq!(f.times_called("quote-debit"), 1);
        assert_eq!(f.times_called("capture-transport"), 0);
        if fault == "capture-debit-commit" {
            assert_eq!(f.db.latest()["status"], "open");
            assert_eq!(f.times_called("begin"), 3); // no capture replay or stop after ambiguity
        }
    }
}

#[test]
fn capture_acquisition_does_not_settle_redirects_or_non_success_and_stops_on_bad_body() {
    for (fault, status) in [
        ("redirected", Value::Null),
        ("http-503", Value::Null),
        ("bad-body", json!(200)),
    ] {
        let mut f = QuoteCommandFixture::acquisition_command_fixture(0);
        f.fault = Some(fault);
        assert_eq!(
            f.acquire(None).unwrap_err(),
            CaptureAcquisitionCommandError::Journal(
                CaptureAcquisitionStage::Retain,
                CaptureAcquisitionJournalError::Write(REFUSED)
            )
        );
        assert_eq!(f.times_called("capture-transport"), 1);
        assert_eq!(f.times_called("quote-result-failed"), 1);
        let row = f.db.latest();
        assert_eq!(
            row["sends"].as_array().unwrap().last().unwrap()["status"],
            status
        );
        assert_eq!(row["status"], "stopped");
        assert!(row.get("acquisition").is_none_or(Value::is_null));
    }
}

#[test]
fn capture_acquisition_does_not_replay_an_ambiguous_settlement_or_retain_an_unacknowledged_quote_result()
 {
    use CaptureAcquisitionCommandError::Journal;
    use CaptureAcquisitionJournalError::Write;
    use CaptureAcquisitionStage::{Retain, Settle};
    for (fault, error) in [
        (
            "capture-settle-commit",
            Journal(Settle, Write(CountCaptureJournalError::Commit("commit"))),
        ),
        ("quote-result-commit", Journal(Retain, Write(REFUSED))),
    ] {
        let mut f = QuoteCommandFixture::acquisition_command_fixture(0);
        f.fault = Some(fault);
        assert_eq!(f.acquire(None).unwrap_err(), error);
        assert_eq!(f.times_called("capture-transport"), 1);
        let row = f.db.latest();
        assert_eq!(
            row["sends"].as_array().unwrap().last().unwrap()["status"],
            200
        );
        assert!(row.get("acquisition").is_none_or(Value::is_null));
        assert_eq!(
            row["status"],
            if fault == "capture-settle-commit" {
                "open"
            } else {
                "stopped"
            }
        );
    }
}

fn open_acquisition(seed: Value) -> Database {
    let db = Database::new(seed);
    let slot = CountAccountSlot::from_configuration("staging", "fixture");
    let binding = binding(CountCapturePhase::Acquisition);
    let tx = Tx {
        db: &db,
        pending: None,
        fault: None,
        clock: Cell::new((AT_MS, AT_MS)),
    };
    let attempt = begin_count_capture_phase(tx, &slot, &binding);
    assert_eq!(
        pin!(attempt).poll(&mut Context::from_waker(Waker::noop())),
        Poll::Ready(Ok(())),
    );
    db
}

fn approved(
    db: &Database,
) -> Result<CountCaptureJournalResult, CountCaptureJournalError<&'static str>> {
    let row = db.latest();
    db.apply(
        CountCapturePhase::Acquisition,
        CountCaptureChange::ApproveAcquisition {
            quote_id: OTHER,
            fingerprint: row["quote"]["fingerprint"].as_str().unwrap(),
        },
    )
}

fn acquired_quote(seed: &Value) -> Value {
    let mut acquired = seed["quote"].clone();
    acquired["state"] = json!("complete");
    for target in acquired["targets"].as_array_mut().unwrap() {
        if target["source"].is_null() {
            target["source"] = json!({
                "query":target["query"],"validationKind":"page-1-count","sourceId":"synthetic-debit",
                "totalCount":1,"pageSize":1,"observedAt":AT,"expiresAt":EXPIRES,
                "returnedPage":1,"returnedItemCount":1
            });
        }
    }
    acquired
}

fn settle_target(db: &Database, category: CountCaptureCategory, sequence: u8) {
    use CountCaptureJournalResult::{Debited, Recorded};
    assert_eq!(
        db.apply(
            CountCapturePhase::Acquisition,
            CountCaptureChange::Debit(CountCapturePossibleSend {
                category,
                usage: None,
                request_fingerprint: FINGERPRINT,
            }),
        ),
        Ok(Debited(sequence)),
    );
    assert_eq!(
        db.apply(
            CountCapturePhase::Acquisition,
            CountCaptureChange::Result {
                sequence,
                status: 200
            },
        ),
        Ok(Recorded),
    );
}

#[test]
fn count_capture_approves_then_retains_only_the_exact_completed_acquisition() {
    use CountCaptureCategory::{Cards, Sealed};
    use CountCaptureJournalResult::{Finished, Recorded};
    for reused in 0..=2 {
        let seed = acquisition_seed(reused);
        let db = open_acquisition(seed.clone());
        let phase = CountCapturePhase::Acquisition;
        let before = db.latest();
        assert_eq!(approved(&db), Ok(Recorded));
        db.verify_calls(&["lock", "read", "append", "commit"]);
        let mut expected = before;
        expected["approvalAt"] = json!(AT);
        assert_eq!(
            db.latest(),
            expected,
            "approval must not debit or persist evidence"
        );
        for (index, category) in [Cards, Sealed][reused..].iter().copied().enumerate() {
            settle_target(&db, category, (index + 1) as u8);
        }
        let result = acquired_quote(&seed);
        let mut expected = db.latest();
        assert_eq!(
            db.apply(
                phase,
                CountCaptureChange::RetainAcquisition(&to_raw_value(&result).unwrap())
            ),
            Ok(Recorded),
        );
        db.verify_calls(&["lock", "read", "append", "commit"]);
        expected["acquisition"] = result;
        assert_eq!(db.latest(), expected);
        assert_eq!(db.apply(phase, CountCaptureChange::Finish), Ok(Finished));
        assert_eq!(
            db.latest()["windows"].as_array().unwrap().last().unwrap()["endedAt"],
            AT
        );
        assert!(db.latest()["request"].is_null());
    }
}

#[test]
fn count_capture_approval_refuses_wrong_or_unacknowledged_quote_before_any_debit() {
    let phase = CountCapturePhase::Acquisition;
    let seed = acquisition_seed(0);
    for fault in [
        "quote",
        "fingerprint",
        "notice",
        "already-approved",
        "stale-quote",
    ] {
        let mut seed = seed.clone();
        match fault {
            "notice" => seed["finalNotice"]["readBackAt"] = Value::Null,
            "already-approved" => seed["approvalAt"] = json!(AT),
            "stale-quote" => seed["quote"]["expiresAt"] = json!("2024-02-28T23:55:00.122Z"),
            _ => {}
        }
        let db = open_acquisition(seed.clone());
        let change = CountCaptureChange::ApproveAcquisition {
            quote_id: if fault == "quote" { RUN } else { OTHER },
            fingerprint: if fault == "fingerprint" {
                OWNER
            } else {
                seed["quote"]["fingerprint"].as_str().unwrap()
            },
        };
        assert_eq!(db.apply(phase, change), Err(REFUSED), "{fault}");
        assert_eq!(db.latest()["status"], "stopped");
        assert_eq!(db.latest()["sends"], seed["sends"]);
        assert_eq!(db.latest()["approvalAt"], seed["approvalAt"]);
    }
    let db = open_acquisition(seed.clone());
    assert_eq!(db.apply(phase, cards()), Err(REFUSED));
    assert_eq!(db.latest()["sends"], seed["sends"]);
    let db = open_acquisition(seed.clone());
    let mut foreign = binding(phase);
    foreign.owner_hash = FINGERPRINT;
    assert_eq!(
        db.change(
            "staging",
            foreign,
            CountCaptureChange::ApproveAcquisition {
                quote_id: OTHER,
                fingerprint: seed["quote"]["fingerprint"].as_str().unwrap()
            },
            None,
        ),
        Err(REFUSED),
    );
    db.verify_calls(&["lock", "read", "rollback"]);
    assert_eq!(db.latest()["status"], "open");
}

#[test]
fn count_capture_refuses_unsettled_or_mismatched_acquisition_evidence() {
    let phase = CountCapturePhase::Acquisition;
    let seed = acquisition_seed(1);
    for fault in [
        "unsettled",
        "too-few",
        "wrong-quote",
        "wrong-fingerprint",
        "membership",
        "selection",
        "cap",
        "planned",
        "incomplete",
        "swapped",
        "blocked",
        "source-query",
        "stale",
        "future",
        "expired",
        "source-missing",
    ] {
        let db = open_acquisition(seed.clone());
        assert_eq!(approved(&db), Ok(CountCaptureJournalResult::Recorded));
        match fault {
            "too-few" => {}
            "unsettled" => {
                assert_eq!(
                    db.apply(
                        phase,
                        CountCaptureChange::Debit(CountCapturePossibleSend {
                            category: CountCaptureCategory::Sealed,
                            usage: None,
                            request_fingerprint: FINGERPRINT,
                        })
                    ),
                    Ok(CountCaptureJournalResult::Debited(1)),
                );
            }
            _ => settle_target(&db, CountCaptureCategory::Sealed, 1),
        }
        let mut result = acquired_quote(&seed);
        match fault {
            "wrong-quote" => result["quoteId"] = json!(RUN),
            "wrong-fingerprint" => result["fingerprint"] = json!(OWNER),
            "membership" => result["membershipFingerprint"] = json!("different"),
            "selection" => result["selection"] = json!({"mode":"ids","scopeRecordIds":["other"]}),
            "cap" => result["cap"] = json!(0),
            "planned" => result["plannedCredits"] = json!(0),
            "incomplete" => result["state"] = json!("uncertain"),
            "swapped" => result["targets"].as_array_mut().unwrap().swap(0, 1),
            "blocked" => result["targets"][1]["blocked"] = json!(true),
            "source-query" => {
                result["targets"][1]["source"]["query"] = result["targets"][0]["query"].clone()
            }
            "stale" => {
                result["targets"][1]["source"]["observedAt"] = json!("2024-02-28T23:40:00.122Z")
            }
            "future" => result["targets"][1]["source"]["observedAt"] = json!(TERMINAL_AT),
            "expired" => {
                result["targets"][1]["source"]["expiresAt"] = json!("2024-02-28T23:55:00.122Z")
            }
            "source-missing" => result["targets"][1]["source"] = Value::Null,
            _ => {}
        }
        let sends = db.latest()["sends"].clone();
        assert_eq!(
            db.apply(
                phase,
                CountCaptureChange::RetainAcquisition(&to_raw_value(&result).unwrap())
            ),
            Err(REFUSED),
            "{fault}",
        );
        assert_eq!(db.latest()["status"], "stopped");
        assert!(db.latest()["acquisition"].is_null());
        assert_eq!(db.latest()["sends"], sends);
    }
}

#[test]
fn capture_acquisition_journal_does_not_acknowledge_a_lost_commit_response() {
    let seed = acquisition_seed(2);
    let phase = CountCapturePhase::Acquisition;
    let result = to_raw_value(&acquired_quote(&seed)).unwrap();
    for retention in [false, true] {
        let db = open_acquisition(seed.clone());
        let change = if retention {
            assert_eq!(approved(&db), Ok(CountCaptureJournalResult::Recorded));
            CountCaptureChange::RetainAcquisition(&result)
        } else {
            CountCaptureChange::ApproveAcquisition {
                quote_id: OTHER,
                fingerprint: seed["quote"]["fingerprint"].as_str().unwrap(),
            }
        };
        let before = db.rows.borrow().len();
        assert_eq!(
            db.change("staging", binding(phase), change, Some("commit")),
            Err(CountCaptureJournalError::Commit("commit")),
        );
        db.verify_calls(&["lock", "read", "append", "commit"]);
        assert_eq!(db.rows.borrow().len(), before + 1);
        assert_eq!(db.latest()["status"], "open");
        assert_eq!(db.latest()["approvalAt"], AT);
        assert_eq!(db.latest()["acquisition"]["state"] == "complete", retention);
    }
}

fn read_back_quote(
    db: &Database,
    observed: &MatchedCaptureQuote,
    fault: Option<&'static str>,
) -> Result<Box<RawValue>, CountCaptureJournalError<&'static str>> {
    let slot = CountAccountSlot::from_configuration("staging", "fixture");
    let tx = Tx {
        db,
        pending: None,
        fault,
        clock: Cell::new((AT_MS, AT_MS)),
    };
    let result = record_count_capture_quote_readback(tx, &slot, observed);
    match pin!(result).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synchronous quote fixture waited"),
    }
}

#[test]
fn journals_the_exact_owned_quote_and_refuses_an_ambiguous_commit_without_replay() {
    let seed = ready_for_quote_readback();
    let observed = MatchedCaptureQuote::from_owned_read(
        &to_raw_value(&seed).unwrap(),
        RUN,
        OWNER,
        &to_raw_value(&seed["quote"]).unwrap(),
        AT_MS,
    )
    .unwrap();
    for fault in [None, Some("commit")] {
        let db = Database::new(seed.clone());
        let result = read_back_quote(&db, &observed, fault);
        if fault.is_some() {
            assert_eq!(
                result.unwrap_err(),
                CountCaptureJournalError::Commit("commit")
            );
        } else {
            assert_eq!(
                from_str::<Value>(result.unwrap().get()).unwrap(),
                seed["quote"]
            );
        }
        let mut expected = seed.clone();
        expected["quoteReadBackAt"] = json!(AT);
        assert_eq!(db.latest(), expected);
        assert_eq!(*db.calls.borrow(), ["lock", "read", "append", "commit"]);
    }
}

#[test]
fn quote_readback_normalizes_only_an_exact_zero_spend_retained_quote() {
    let mut seed = ready_for_quote_readback();
    seed["quote"]["plannedCredits"] = json!(0);
    seed["quote"]["cap"] = json!(0);
    seed["quote"]["authority"]["headroom"] = json!(8);
    for target in seed["quote"]["targets"].as_array_mut().unwrap() {
        target["source"] = json!({
            "query":target["query"],"validationKind":"complete-cache","sourceId":"cache-synthetic",
            "totalCount":1,"pageSize":1,"observedAt":"2024-02-28T23:40:00.123Z","expiresAt":AT,
        });
    }
    let mut retained = seed["quote"].clone();
    retained["state"] = json!("complete");
    let check = |value: &Value, owner, at| {
        MatchedCaptureQuote::from_owned_read(
            &to_raw_value(&seed).unwrap(),
            RUN,
            owner,
            &to_raw_value(value).unwrap(),
            at,
        )
    };
    let matched = check(&retained, OWNER, AT_MS).unwrap();
    let db = Database::new(seed.clone());
    assert_eq!(
        from_str::<Value>(read_back_quote(&db, &matched, None).unwrap().get()).unwrap(),
        seed["quote"]
    );
    assert!(check(&retained, OWNER, AT_MS + 1).is_none());
    assert!(check(&retained, FINGERPRINT, AT_MS).is_none());
    retained["targets"][0]["source"]["sourceId"] = json!("other-cache");
    assert!(check(&retained, OWNER, AT_MS).is_none());
    for (path, value) in [
        ("observedAt", json!("2024-02-28T23:40:00.122Z")),
        ("observedAt", json!("2024-02-28T23:55:00.124Z")),
        ("expiresAt", json!("2024-02-28T23:55:00.122Z")),
        ("query", seed["quote"]["targets"][1]["query"].clone()),
    ] {
        let mut invalid = seed.clone();
        invalid["quote"]["targets"][0]["source"][path] = value;
        let obs = MatchedCaptureQuote::from_owned_read(
            &to_raw_value(&invalid).unwrap(),
            RUN,
            OWNER,
            &to_raw_value(&invalid["quote"]).unwrap(),
            AT_MS,
        )
        .unwrap();
        let db = Database::new(invalid);
        assert_eq!(
            read_back_quote(&db, &obs, None).unwrap_err(),
            REFUSED,
            "{path}"
        );
        assert_eq!(db.latest()["status"], "stopped");
    }
    let seed = ready_for_quote_readback();
    let mut retained = seed["quote"].clone();
    retained["state"] = json!("complete");
    assert!(
        MatchedCaptureQuote::from_owned_read(
            &to_raw_value(&seed).unwrap(),
            RUN,
            OWNER,
            &to_raw_value(&retained).unwrap(),
            AT_MS
        )
        .is_none()
    );
}

#[test]
fn quote_readback_keeps_existing_staging_scope_credit_and_race_refusals() {
    let seed = ready_for_quote_readback();
    let matched = |run: &Value| {
        MatchedCaptureQuote::from_owned_read(
            &to_raw_value(run).unwrap(),
            RUN,
            OWNER,
            &to_raw_value(&run["quote"]).unwrap(),
            AT_MS,
        )
        .unwrap()
    };
    for (path, replacement) in [
        ("/quote/selection/scopeRecordIds/0", json!("other-scope")),
        ("/quote/targets/0/scopeRecordId", json!("other-scope")),
        ("/quote/targets/0/blocked", json!(true)),
        ("/quote/targets/0/query/parentValue", json!("OP02")),
        (
            "/quote/targets/0/query/unitKey",
            json!("scrydex:one-piece:set:reference-data"),
        ),
        (
            "/quote/targets/0/query/profileVersion",
            json!("different-profile"),
        ),
        ("/quote/targets/1/query/kind", json!("cards")),
        ("/quote/plannedCredits", json!(1)),
        ("/quote/cap", json!(1)),
        ("/quote/authority/headroom", json!(9)),
        ("/quote/authority/headroom", Value::Null),
        ("/quote/authority/allowed", json!(false)),
        ("/quote/state", json!("approved")),
    ] {
        let mut run = seed.clone();
        *run.pointer_mut(path).unwrap() = replacement;
        let obs = matched(&run);
        let db = Database::new(run);
        assert_eq!(
            read_back_quote(&db, &obs, None).unwrap_err(),
            REFUSED,
            "{path}"
        );
        assert_eq!(db.latest()["status"], "stopped", "{path}");
        assert!(db.latest()["quoteReadBackAt"].is_null(), "{path}");
        assert_eq!(db.rows.borrow().len(), 2, "{path}");
    }
    let obs = matched(&seed);
    for (path, replacement) in [
        ("/quoteReadBackAt", json!(AT)),
        ("/request", json!({"requestId":REQUEST,"phase":"quote"})),
        (
            "/quote/membershipFingerprint",
            json!("different-membership"),
        ),
    ] {
        let mut run = seed.clone();
        *run.pointer_mut(path).unwrap() = replacement;
        let db = Database::new(run);
        assert_eq!(read_back_quote(&db, &obs, None).unwrap_err(), REFUSED);
        assert_eq!(db.latest()["status"], "stopped");
        assert_eq!(db.rows.borrow().len(), 2);
    }
}

#[test]
fn selects_exactly_one_owned_active_run_and_returns_the_committed_notice() {
    let seed = ready_for_notice();
    let mut expired = seed.clone();
    expired["runId"] = json!(OTHER);
    expired["expiresAt"] = json!(AT);
    let fixture = NoticeFixture {
        db: Database::new(seed.clone()),
        owned: vec![expired, seed],
        fault: None,
    };
    let reply: Value = from_str(fixture.run("staging", OWNER).unwrap().get()).unwrap();
    let written = fixture.db.latest();
    assert_eq!(reply, json!({"notice":written["notice"]}));
    assert_eq!(written["notice"]["recordedAt"], AT);
    assert_eq!(written["notice"]["body"]["kind"], "initial");
    assert_eq!(written["sends"], json!([]));
    assert_eq!(fixture.db.rows.borrow().len(), 2);
    assert_eq!(
        *fixture.db.calls.borrow(),
        [
            "active-owner",
            "begin",
            "lock",
            "read",
            "append",
            "read",
            "commit",
            "committed-readback"
        ]
    );
}

#[test]
fn refuses_ambiguous_expired_or_foreign_owner_reads_before_opening_a_write() {
    use CaptureNoticeCommandError::Refused;
    let seed = ready_for_notice();
    let mut second = seed.clone();
    second["runId"] = json!(OTHER);
    let mut expired = second.clone();
    expired["expiresAt"] = json!(AT);
    let mut foreign = second.clone();
    foreign["ownerHash"] = json!("b".repeat(64));
    for roster in [
        vec![],
        vec![expired],
        vec![seed.clone(), foreign],
        vec![seed.clone(), second],
    ] {
        let fixture = NoticeFixture {
            db: Database::new(seed.clone()),
            owned: roster,
            fault: None,
        };
        assert_eq!(fixture.run("staging", OWNER).unwrap_err(), Refused);
        assert_eq!(*fixture.db.calls.borrow(), ["active-owner"]);
        assert_eq!(fixture.db.rows.borrow().len(), 1);
    }
    let fixture = NoticeFixture {
        db: Database::new(seed.clone()),
        owned: vec![seed],
        fault: None,
    };
    assert_eq!(fixture.run("production", OWNER).unwrap_err(), Refused);
    assert_eq!(
        fixture.run("staging", "not-a-host-owner").unwrap_err(),
        Refused
    );
    assert!(fixture.db.calls.borrow().is_empty());
}

#[test]
fn never_retries_an_ambiguous_commit_or_returns_unverified_notice_readback() {
    use CaptureNoticeCommandError::{ReadBack, Record, UnusableReadBack};
    for (fault, expected) in [
        ("commit", Record(CountCaptureJournalError::Commit("commit"))),
        ("missing-committed", UnusableReadBack),
        ("foreign-committed", UnusableReadBack),
        ("changed-committed", UnusableReadBack),
        ("storage-committed", ReadBack("post-commit storage")),
    ] {
        let seed = ready_for_notice();
        let fixture = NoticeFixture {
            db: Database::new(seed.clone()),
            owned: vec![seed],
            fault: Some(fault),
        };
        assert_eq!(fixture.run("staging", OWNER).unwrap_err(), expected);
        let calls = fixture.db.calls.borrow();
        assert_eq!(calls.iter().filter(|&&call| call == "append").count(), 1);
        assert_eq!(calls.contains(&"committed-readback"), fault != "commit");
        assert!(!calls.contains(&"rollback"));
        assert_eq!(fixture.db.rows.borrow().len(), 2);
    }
}

#[test]
fn seals_the_latest_owned_dispatch_once_and_preserves_its_evidence() {
    let matrix: Value = from_str(include_str!("capture-seal-cases.json")).unwrap();
    let journal: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    let planner: Value = from_str(include_str!("capture-planner-cases.json")).unwrap();
    let mut confirmation = planner["preview"].as_object().unwrap().clone();
    confirmation.extend(planner["confirmation"].as_object().unwrap().clone());
    for case in matrix["cases"].as_array().unwrap() {
        let mut seed = journal["before"].clone();
        if let Some(reads) = case["reads"].as_u64() {
            let rows = [
                planner["preview"].clone(),
                Value::Object(confirmation.clone()),
            ];
            seed["reads"] = json!(&rows[..reads as usize]);
        }
        if let Some(status) = case["statusCode"].as_u64() {
            seed["sends"] = journal["result"]["sends"].clone();
            seed["sends"][0]["status"] = json!(status);
        } else if case["pending"] == true {
            seed["sends"] = journal["debit"]["sends"].clone();
        }
        if case["stopped"] == true {
            seed["status"] = json!("stopped");
        }
        if case["expired"] == true {
            seed["expiresAt"] = json!("2024-02-28T23:55:00.122Z");
        }
        if case["terminal"] == "preserve" {
            seed["periodLedger"]["terminal"] = json!({
                "outcome":"uncertain","at":"2024-02-28T23:54:00.000Z","unreflectedCredits":0
            });
        } else if case["terminal"] == "absent" {
            seed["periodLedger"] = Value::Null;
        }
        if case["foreign"] == true {
            seed["ownerHash"] = json!("d".repeat(64));
        }
        if case["frozen"] == true {
            seed["status"] = json!("frozen");
            seed["frozenAt"] = json!(AT);
            seed["seal"] = json!({"from":"open","runnerRunId":"300","runnerRunAttempt":1});
        }
        // The owner lookup, not a requested run ID or a historical dispatch,
        // picks the last row. Deliberately keep a different run in front of it.
        let db = Database::new(journal["before"].clone());
        seed["runId"] = json!(OTHER);
        db.rows.borrow_mut().push(seed.clone());
        let request = CountCaptureSealRequest {
            dispatch_id: case["dispatch"].as_str().unwrap_or("synthetic-dispatch"),
            runner_run_id: case["runner"].as_str().unwrap_or("300"),
            runner_run_attempt: case["attempt"].as_u64().unwrap_or(1) as u16,
        };
        let result = db.seal("staging", &request, None);
        if let Some(terminal) = case["terminal"].as_str() {
            let mut expected = seed.clone();
            expected["status"] = json!("frozen");
            expected["frozenAt"] = json!(AT);
            expected["seal"] =
                json!({"from":seed["status"],"runnerRunId":"300","runnerRunAttempt":1});
            if terminal != "preserve" && terminal != "absent" {
                expected["periodLedger"]["terminal"] = json!({
                    "outcome":terminal,"at":TERMINAL_AT,"unreflectedCredits":seed["sends"].as_array().unwrap().len()
                });
            }
            assert_eq!(result, Ok(expected.clone()), "{}", case["name"]);
            assert_eq!(db.latest(), expected, "{}", case["name"]);
            db.verify_calls(&["lock", "read-owner", "append", "commit"]);
            assert_eq!(db.rows.borrow().len(), 3);
            assert_eq!(db.seal("staging", &request, None), Err(REFUSED));
            db.verify_calls(&["lock", "read-owner", "rollback"]);
            assert_eq!(db.rows.borrow().len(), 3);
        } else {
            assert_eq!(result, Err(REFUSED), "{}", case["name"]);
            db.verify_calls(&["lock", "read-owner", "rollback"]);
            assert_eq!(db.rows.borrow().len(), 2);
            assert_eq!(db.latest(), seed);
        }
    }
}

#[test]
fn a_stale_dispatch_cannot_select_an_older_row_and_an_unknown_commit_cannot_reseal() {
    let journal: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    let older = journal["before"].clone();
    let mut newer = older.clone();
    newer["runId"] = json!(OTHER);
    newer["host"]["dispatchId"] = json!("newer-synthetic-dispatch");
    let db = Database::new(older);
    db.rows.borrow_mut().push(newer);
    let request = CountCaptureSealRequest {
        dispatch_id: "synthetic-dispatch",
        runner_run_id: "300",
        runner_run_attempt: 1,
    };
    assert_eq!(db.seal("staging", &request, None), Err(REFUSED));
    db.verify_calls(&["lock", "read-owner", "rollback"]);
    let request = CountCaptureSealRequest {
        dispatch_id: "newer-synthetic-dispatch",
        ..request
    };
    assert_eq!(db.seal("production", &request, None), Err(REFUSED));
    db.verify_calls(&["rollback"]);
    assert_eq!(
        db.seal("staging", &request, Some("append")),
        Err(CountCaptureJournalError::Failed(
            CountCaptureJournalFailure::Storage("append")
        ))
    );
    db.verify_calls(&["lock", "read-owner", "append", "rollback"]);
    assert_eq!(db.rows.borrow().len(), 2);
    assert_eq!(
        db.seal("staging", &request, Some("commit")),
        Err(CountCaptureJournalError::Commit("commit"))
    );
    db.verify_calls(&["lock", "read-owner", "append", "commit"]);
    assert_eq!(db.seal("staging", &request, None), Err(REFUSED));
    db.verify_calls(&["lock", "read-owner", "rollback"]);
    assert_eq!(db.rows.borrow().len(), 3);
}

#[test]
fn the_owner_seal_fences_sends_and_is_the_boundary_for_receipt_retention() {
    let journal: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    let db = Database::new(journal["before"].clone());
    let request = CountCaptureSealRequest {
        dispatch_id: "synthetic-dispatch",
        runner_run_id: "300",
        runner_run_attempt: 1,
    };
    let sealed = db.seal("staging", &request, None).unwrap();
    let send = usage(CountCapturePurpose::Bootstrap, None);
    assert_eq!(db.apply(CountCapturePhase::Bootstrap, send), Err(REFUSED));
    db.verify_calls(&["lock", "read", "commit"]);
    assert_eq!(db.latest(), sealed);

    let (_, mut receipt) = sealed_receipt("stop");
    // The receipt can be assembled later; its recorded boundary must come
    // from this seal, not from the timestamp of the receipt itself.
    receipt["evidence"]["frozenAt"] = sealed["frozenAt"].clone();
    assert_eq!(
        db.retain("staging", &sealed, &receipt, None),
        Ok(receipt.clone())
    );
    db.verify_calls(&["lock", "read", "append", "read", "commit"]);
    let mut expected = sealed;
    expected["receipt"] = receipt;
    assert_eq!(db.latest(), expected);
    assert_eq!(db.rows.borrow().len(), 3);
}

#[test]
fn bootstrap_transitions_match_rows_emitted_by_the_incumbent_store() {
    // The unchanged TypeScript store emitted these from its real run
    // admission, baseline and bootstrap operations over an in-memory
    // transaction. Only the synthetic run/request IDs were stabilized.
    let fixture: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    assert_eq!(fixture["at"], AT);
    let db = Database::new(fixture["before"].clone());
    let mut expected = fixture["before"].clone();
    let phase = CountCapturePhase::Bootstrap;
    let send = || usage(CountCapturePurpose::Bootstrap, None);
    let patch = |value: &mut Value, key| {
        let fields = fixture.get(key).unwrap().as_object().unwrap();
        value.as_object_mut().unwrap().extend(fields.clone());
    };
    assert_eq!(
        db.apply(phase, send()),
        Ok(CountCaptureJournalResult::Debited(1))
    );
    patch(&mut expected, "debit");
    assert_eq!(db.latest(), expected);
    let uncertain = Database::new(db.latest());
    assert_eq!(uncertain.apply(phase, send()), Err(REFUSED));
    let mut stopped = expected.clone();
    patch(&mut stopped, "stop");
    assert_eq!(uncertain.latest(), stopped);
    assert_eq!(
        db.apply(
            phase,
            CountCaptureChange::Result {
                sequence: 1,
                status: 204
            }
        ),
        Ok(CountCaptureJournalResult::Recorded)
    );
    patch(&mut expected, "result");
    assert_eq!(db.latest(), expected);
    assert_eq!(
        db.apply(phase, CountCaptureChange::Finish),
        Ok(CountCaptureJournalResult::Finished)
    );
    patch(&mut expected, "finish");
    assert_eq!(db.latest(), expected);
}

fn bootstrap_period_fixture() -> (Value, Value, ObservedCountAuthority) {
    let fixture: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    let mut row = fixture["before"].clone();
    let decision = row["periodLedger"]["decision"].take();
    row["periodLedger"]["plannedCredits"] = json!(11);
    let authority = ObservedCountAuthority {
        fingerprint: FINGERPRINT.to_owned(),
        allowed: true,
        headroom: Some(11),
    };
    (row, decision, authority)
}

#[test]
fn bootstrap_period_and_usage_bind_actual_send_count_and_commit_in_order() {
    use CountCaptureChange::{Finish, RecordBootstrapPeriod, RecordBootstrapUsage, Result};
    use CountCaptureJournalResult::{Debited, Finished, Recorded};
    let phase = CountCapturePhase::Bootstrap;
    for preflight in [false, true] {
        let (row, mut decision, authority) = bootstrap_period_fixture();
        let db = Database::new(row);
        if preflight {
            assert_eq!(
                db.apply(phase, usage(CountCapturePurpose::Bootstrap, None)),
                Ok(Debited(1))
            );
            assert_eq!(
                db.apply(
                    phase,
                    Result {
                        sequence: 1,
                        status: 204
                    }
                ),
                Ok(Recorded)
            );
        }
        let planned = 10 + u8::from(preflight);
        decision["plannedCredits"] = json!(planned);
        let sends = db.latest()["sends"].clone();
        let raw = to_raw_value(&decision).unwrap();
        assert_eq!(db.apply(phase, RecordBootstrapPeriod(&raw)), Ok(Recorded));
        db.verify_calls(&["lock", "read", "append", "commit"]);
        assert_eq!(
            db.latest()["periodLedger"],
            json!({
                "plannedCredits": planned, "decision": decision, "terminal": null
            })
        );
        assert!(db.latest()["usage"].is_null());

        assert_eq!(
            db.apply(phase, RecordBootstrapUsage(&authority)),
            Ok(Recorded)
        );
        db.verify_calls(&["lock", "read", "append", "commit"]);
        assert_eq!(
            db.latest()["usage"],
            json!({
                "recordedAt": AT, "state": if preflight { "persisted" } else { "skipped" },
                "required": 11, "authority": authority
            })
        );
        assert_eq!(db.apply(phase, Finish), Ok(Finished));
        assert_eq!(db.latest()["sends"], sends);
        assert!(db.latest()["request"].is_null());
    }
}

#[test]
fn bootstrap_period_refuses_wrong_dispatch_total_unresolved_send_and_forged_allowance() {
    use CountCaptureChange::RecordBootstrapPeriod;
    let phase = CountCapturePhase::Bootstrap;
    for (field, value) in [
        ("runId", json!("other-dispatch")),
        ("plannedCredits", json!(11)),
        ("consumedCredits", json!(50_000)),
        ("observedAt", Value::Null),
        ("reason", json!("usage-period-cap")),
    ] {
        let (row, mut decision, _) = bootstrap_period_fixture();
        decision[field] = value;
        let db = Database::new(row);
        assert_eq!(
            db.apply(
                phase,
                RecordBootstrapPeriod(&to_raw_value(&decision).unwrap())
            ),
            Err(REFUSED)
        );
        assert_eq!(db.latest()["status"], "stopped");
        assert!(db.latest()["periodLedger"]["decision"].is_null());
    }
    let (row, mut decision, _) = bootstrap_period_fixture();
    decision["plannedCredits"] = json!(11);
    let db = Database::new(row);
    assert_eq!(
        db.apply(phase, usage(CountCapturePurpose::Bootstrap, None)),
        Ok(CountCaptureJournalResult::Debited(1))
    );
    assert_eq!(
        db.apply(
            phase,
            RecordBootstrapPeriod(&to_raw_value(&decision).unwrap())
        ),
        Err(REFUSED)
    );
    assert_eq!(
        db.latest()["periodLedger"]["terminal"]["outcome"],
        "uncertain"
    );
    assert!(db.latest()["usage"].is_null());
}

#[test]
fn bootstrap_usage_requires_a_committed_admission_and_full_count_headroom() {
    use CountCaptureChange::{RecordBootstrapPeriod, RecordBootstrapUsage};
    let phase = CountCapturePhase::Bootstrap;
    let (row, _, authority) = bootstrap_period_fixture();
    let db = Database::new(row);
    assert_eq!(
        db.apply(phase, RecordBootstrapUsage(&authority)),
        Err(REFUSED)
    );
    for (admitted, allowed, headroom) in [
        (false, true, Some(11)),
        (true, false, Some(11)),
        (true, true, Some(10)),
        (true, true, None),
    ] {
        let (row, mut decision, mut authority) = bootstrap_period_fixture();
        authority.allowed = allowed;
        authority.headroom = headroom;
        if !admitted {
            decision["admitted"] = json!(false);
            decision["reason"] = json!("usage-period-cap");
            decision["consumedCredits"] = Value::Null;
        }
        let db = Database::new(row);
        assert_eq!(
            db.apply(
                phase,
                RecordBootstrapPeriod(&to_raw_value(&decision).unwrap())
            ),
            Ok(CountCaptureJournalResult::Recorded)
        );
        assert_eq!(
            db.apply(phase, RecordBootstrapUsage(&authority)),
            Err(REFUSED)
        );
        assert_eq!(db.latest()["periodLedger"]["decision"], decision);
        assert_eq!(
            db.latest()["periodLedger"]["terminal"]["outcome"],
            "refused"
        );
        assert!(db.latest()["usage"].is_null());
    }
}

#[test]
fn bootstrap_ambiguous_commits_preserve_evidence_and_refuse_replay() {
    use CountCaptureChange::{RecordBootstrapPeriod, RecordBootstrapUsage};
    let phase = CountCapturePhase::Bootstrap;
    let (row, decision, authority) = bootstrap_period_fixture();
    let period = to_raw_value(&decision).unwrap();
    for change in [
        RecordBootstrapPeriod(&period),
        RecordBootstrapUsage(&authority),
    ] {
        let db = Database::new(row.clone());
        let is_usage = matches!(change, RecordBootstrapUsage(_));
        if is_usage {
            assert_eq!(
                db.apply(phase, RecordBootstrapPeriod(&period)),
                Ok(CountCaptureJournalResult::Recorded)
            );
        }
        assert_eq!(
            db.change("staging", binding(phase), change, Some("commit")),
            Err(CountCaptureJournalError::Commit("commit"))
        );
        let committed = db.latest();
        assert_eq!(committed["periodLedger"]["decision"], decision);
        assert_eq!(committed["usage"].is_object(), is_usage);
        let replay = if is_usage {
            RecordBootstrapUsage(&authority)
        } else {
            RecordBootstrapPeriod(&period)
        };
        assert_eq!(db.apply(phase, replay), Err(REFUSED));
        assert_eq!(db.latest()["usage"], committed["usage"]);
        assert_eq!(db.latest()["periodLedger"]["decision"], decision);
        assert_eq!(db.latest()["status"], "stopped");
    }
}

#[test]
fn retained_v1_envelope_matches_the_incumbent_matrix_and_refuses_before_append() {
    let bootstrap: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    let fixture: Value = from_str(include_str!("capture-envelope-cases.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let mut initial = bootstrap["before"].clone();
        if case["authority"] == true {
            initial["authority"] = fixture["authority"].clone();
        }
        if case["send"] == true {
            initial["sends"] = bootstrap["debit"]["sends"].clone();
        }
        for pointer in case["remove"].as_array().into_iter().flatten() {
            initial
                .as_object_mut()
                .unwrap()
                .remove(pointer.as_str().unwrap())
                .unwrap();
        }
        for change in case["set"].as_array().into_iter().flatten() {
            let (parent, key) = change[0].as_str().unwrap().rsplit_once('/').unwrap();
            initial
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert(key.to_owned(), change[1].clone());
        }
        let db = Database::new(initial);
        let result = db.apply(CountCapturePhase::Bootstrap, CountCaptureChange::Stop);
        if case["accepted"] == true {
            assert_eq!(
                result,
                Ok(CountCaptureJournalResult::Stopped),
                "{}",
                case["name"]
            );
            db.verify_calls(&["lock", "read", "append", "commit"]);
            let row = db.latest();
            assert_eq!(row["status"], "stopped");
            if case["remove"].is_array() {
                assert_eq!(row["windows"], json!([]));
                assert_eq!(row["reads"], json!([]));
                assert_eq!(row["receipt"], Value::Null);
            }
        } else {
            assert_eq!(result, Err(REFUSED), "{}", case["name"]);
            db.verify_calls(&["lock", "read", "rollback"]);
            assert_eq!(db.rows.borrow().len(), 1);
        }
    }
}

#[test]
fn retained_planner_reads_match_the_incumbent_and_reject_before_append() {
    let fixture: Value = from_str(include_str!("capture-planner-cases.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let mut reads = json!([fixture["preview"].clone()]);
        if case["appendConfirmation"] == true {
            let mut confirmation = fixture["preview"].as_object().unwrap().clone();
            confirmation.extend(fixture["confirmation"].as_object().unwrap().clone());
            reads
                .as_array_mut()
                .unwrap()
                .push(Value::Object(confirmation));
        }
        if case["appendPreview"] == true {
            reads
                .as_array_mut()
                .unwrap()
                .push(fixture["preview"].clone());
        }
        for change in case["set"].as_array().into_iter().flatten() {
            let (parent, key) = change[0].as_str().unwrap().rsplit_once('/').unwrap();
            reads
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert(key.to_owned(), change[1].clone());
        }
        for pointer in case["remove"].as_array().into_iter().flatten() {
            let (parent, key) = pointer.as_str().unwrap().rsplit_once('/').unwrap();
            reads
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .remove(key)
                .unwrap();
        }
        let mut initial = row(CountCapturePhase::Preview);
        initial["reads"] = reads.clone();
        let db = Database::new(initial);
        let result = db.apply(CountCapturePhase::Preview, CountCaptureChange::Stop);
        if case["accepted"] == true {
            assert_eq!(
                result,
                Ok(CountCaptureJournalResult::Stopped),
                "{}",
                case["name"]
            );
            db.verify_calls(&["lock", "read", "append", "commit"]);
            assert_eq!(db.latest()["reads"], reads, "{}", case["name"]);
        } else {
            assert_eq!(result, Err(REFUSED), "{}", case["name"]);
            db.verify_calls(&["lock", "read", "rollback"]);
            assert_eq!(db.rows.borrow().len(), 1, "{}", case["name"]);
        }
    }
}

const PRECONFIRM_REQUEST: &str = "00000000-0000-4000-8000-000000000043";

fn planner_write_fixture() -> (Value, Value, Value) {
    let fixture: Value = from_str(include_str!("capture-planner-cases.json")).unwrap();
    let mut preview = fixture["preview"].clone();
    preview["requestId"] = json!(REQUEST);
    let plan = &preview["plan"];
    let scope = &plan["scopes"][0];
    let mut seed = row(CountCapturePhase::Preview);
    let acquired = acquisition_seed(0);
    seed["usage"] = acquired["usage"].clone();
    seed["quote"] = acquired["quote"].clone();
    seed["acquisition"] = acquired_quote(&seed);
    seed["budget"] = plan["budget"].clone();
    seed["baseline"]["selection"]["scopeRecordVersion"] = scope["scopeRecordVersion"].clone();
    for (i, unit) in seed["baseline"]["units"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .enumerate()
    {
        let observed = &scope["units"][i];
        let mapping = &scope["mappingVersions"][i];
        assert_eq!(unit["unitKey"], observed["unitKey"]);
        unit["profileKey"] = observed["profileKey"].clone();
        unit["profileVersion"] = observed["profileVersion"].clone();
        unit["mappingId"] = mapping["mappingId"].clone();
        unit["mappingVersion"] = mapping["version"].clone();
    }
    let mut preconfirm = fixture["preview"].as_object().unwrap().clone();
    preconfirm.extend(fixture["confirmation"].as_object().unwrap().clone());
    preconfirm.insert("requestId".into(), json!(PRECONFIRM_REQUEST));
    (seed, preview, Value::Object(preconfirm))
}

fn preconfirm_binding() -> CountCaptureRequestBinding<'static> {
    CountCaptureRequestBinding {
        request_id: PRECONFIRM_REQUEST,
        ..binding(CountCapturePhase::PreConfirm)
    }
}

fn retain_plan(
    db: &Database,
    binding: CountCaptureRequestBinding<'_>,
    result: &Value,
    fault: Option<&'static str>,
) -> Result<CountCaptureJournalResult, CountCaptureJournalError<&'static str>> {
    let raw = to_raw_value(result).unwrap();
    db.change(
        "staging",
        binding,
        CountCaptureChange::RetainPlannerRead(&raw),
        fault,
    )
}

fn begin_preconfirm(db: &Database) -> Result<(), CountCaptureJournalError<&'static str>> {
    let tx = Tx {
        db,
        pending: None,
        fault: None,
        clock: Cell::new((AT_MS, AT_MS)),
    };
    let slot = CountAccountSlot::from_configuration("staging", "fixture");
    let binding = preconfirm_binding();
    let attempt = begin_count_capture_phase(tx, &slot, &binding);
    match pin!(attempt).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synchronous planner journal fixture waited"),
    }
}

#[test]
fn planner_journal_retains_the_bound_preview_and_preconfirm_under_the_same_lock() {
    use CountCaptureJournalResult::{Finished, Recorded};
    let (seed, mut preview, preconfirm) = planner_write_fixture();
    preview["plan"]["scopes"][0]["mappingVersions"]
        .as_array_mut()
        .unwrap()
        .reverse();
    let db = Database::new(seed.clone());
    assert_eq!(
        retain_plan(&db, binding(CountCapturePhase::Preview), &preview, None),
        Ok(Recorded)
    );
    db.verify_calls(&["lock", "read", "append", "commit"]);
    assert_eq!(db.latest()["reads"], json!([preview]));
    assert_eq!(
        db.apply(CountCapturePhase::Preview, CountCaptureChange::Finish),
        Ok(Finished)
    );
    assert_eq!(begin_preconfirm(&db), Ok(()));
    assert_eq!(
        retain_plan(&db, preconfirm_binding(), &preconfirm, None),
        Ok(Recorded)
    );
    db.verify_calls(&["lock", "read", "append", "commit"]);
    assert_eq!(
        db.change(
            "staging",
            preconfirm_binding(),
            CountCaptureChange::Finish,
            None
        ),
        Ok(Finished),
    );
    let row = db.latest();
    assert_eq!(row["reads"], json!([preview, preconfirm]));
    assert_eq!(row["approvalAt"], seed["approvalAt"]);
    assert_eq!(row["acquisition"], seed["acquisition"]);
    assert_eq!(row["sends"], seed["sends"]);
    assert!(row["request"].is_null());
}

#[test]
fn planner_journal_refuses_displaced_request_and_changed_plan_selection_budget_or_roster() {
    let (seed, preview, _) = planner_write_fixture();
    for (path, value) in [
        ("/requestId", json!(OTHER)),
        ("/effectsCapability", json!(true)),
        ("/plan/selection/scopeRecordIds/0", json!("other-scope")),
        ("/plan/budget/defaultProviderConcurrency", json!(2)),
        ("/plan/scopes/0/scopeRecordVersion", json!(AT)),
        (
            "/plan/scopes/0/mappingVersions/0/mappingId",
            json!("other-mapping"),
        ),
        ("/plan/scopes/0/mappingVersions/0/version", json!(AT)),
    ] {
        let mut candidate = preview.clone();
        *candidate.pointer_mut(path).unwrap() = value;
        let db = Database::new(seed.clone());
        assert_eq!(
            retain_plan(&db, binding(CountCapturePhase::Preview), &candidate, None),
            Err(REFUSED),
            "{path}"
        );
        db.verify_calls(&["lock", "read", "append", "commit"]);
        assert_eq!(db.latest()["status"], "stopped", "{path}");
        assert_eq!(db.latest()["reads"], json!([]), "{path}");
    }
    // Change a selected profile in both internally consistent plan rows, so
    // a strict decoder alone cannot distinguish it from the baseline.
    let mut candidate = preview.clone();
    let scope = &mut candidate["plan"]["scopes"][0];
    scope["units"][0]["profileVersion"] = json!("other-version");
    scope["profileVersions"][0]["profileVersion"] = json!("other-version");
    let db = Database::new(seed.clone());
    assert_eq!(
        retain_plan(&db, binding(CountCapturePhase::Preview), &candidate, None),
        Err(REFUSED)
    );
    assert_eq!(db.latest()["reads"], json!([]));

    let db = Database::new(seed);
    let foreign = CountCaptureRequestBinding {
        owner_hash: FINGERPRINT,
        ..binding(CountCapturePhase::Preview)
    };
    assert_eq!(retain_plan(&db, foreign, &preview, None), Err(REFUSED));
    db.verify_calls(&["lock", "read", "rollback"]);
    assert_eq!(db.latest()["status"], "open");
}

#[test]
fn planner_journal_refuses_repeat_preview_and_preconfirm_without_the_exact_retained_preview() {
    use CountCaptureJournalResult::Recorded;
    let (seed, preview, preconfirm) = planner_write_fixture();
    let preview_binding = || binding(CountCapturePhase::Preview);
    let db = Database::new(seed.clone());
    assert_eq!(
        retain_plan(&db, preview_binding(), &preview, None),
        Ok(Recorded)
    );
    assert_eq!(
        retain_plan(&db, preview_binding(), &preview, None),
        Err(REFUSED)
    );
    assert_eq!(db.latest()["reads"], json!([preview]));

    let db = Database::new(seed.clone());
    assert_eq!(
        retain_plan(&db, preview_binding(), &preconfirm, None),
        Err(REFUSED)
    );
    assert_eq!(db.latest()["reads"], json!([]));

    for missing in [true, false] {
        let db = Database::new(seed.clone());
        if !missing {
            assert_eq!(
                retain_plan(&db, preview_binding(), &preview, None),
                Ok(Recorded)
            );
        }
        db.apply(CountCapturePhase::Preview, CountCaptureChange::Finish)
            .unwrap();
        begin_preconfirm(&db).unwrap();
        let mut observed = preconfirm.clone();
        if !missing {
            observed["comparedFingerprint"] = json!(FINGERPRINT);
        }
        assert_eq!(
            retain_plan(&db, preconfirm_binding(), &observed, None),
            Err(REFUSED)
        );
        assert_eq!(
            db.latest()["reads"],
            if missing { json!([]) } else { json!([preview]) }
        );
    }
}

#[test]
fn planner_journal_cannot_acknowledge_a_read_on_an_ambiguous_commit() {
    let (seed, preview, _) = planner_write_fixture();
    let db = Database::new(seed);
    assert_eq!(
        retain_plan(
            &db,
            binding(CountCapturePhase::Preview),
            &preview,
            Some("commit")
        ),
        Err(CountCaptureJournalError::Commit("commit")),
    );
    db.verify_calls(&["lock", "read", "append", "commit"]);
    assert_eq!(db.latest()["reads"], json!([preview]));
    assert_eq!(db.latest()["request"]["requestId"], REQUEST);
}

impl CapturePlannerRuntime for QuoteCommandFixture {
    async fn send_captured_usage_once(
        &self,
        slot: &CountAccountSlot,
        binding: &CountCaptureRequestBinding<'_>,
        request: CapturePlannerUsageRequest,
    ) -> Result<CapturedPlannerUsageResponse, &'static str> {
        assert_eq!(
            slot.binding(),
            CountAccountSlot::from_configuration("staging", "fixture").binding()
        );
        assert_eq!((binding.run_id, binding.owner_hash), (RUN, OWNER));
        assert!(
            self.db
                .calls
                .borrow()
                .ends_with(&["begin", "lock", "read", "append", "commit"])
        );
        let row = self.db.latest();
        let send = row["sends"].as_array().unwrap().last().unwrap();
        assert_eq!(send["category"], "usage");
        assert_eq!(send["requestId"], binding.request_id);
        assert_eq!(send["phase"], json!(binding.phase));
        assert_eq!(
            send["requestFingerprint"],
            count_fingerprint(
                &to_raw_value(&json!({"method":"GET","path":"account/v1/usage"})).unwrap()
            )
            .unwrap()
        );
        assert!(send["status"].is_null());
        assert_eq!(
            send["usage"],
            match request {
                CapturePlannerUsageRequest::Readiness => json!({"purpose":"readiness"}),
                CapturePlannerUsageRequest::PlanImport(unit) =>
                    json!({"purpose":"planImport","unitKey":unit}),
            }
        );
        self.call("planner-usage-send");
        if self.fault == Some("usage-transport") {
            return Err("synthetic-transport-failed");
        }
        Ok(CapturedPlannerUsageResponse {
            status: if self.fault == Some("usage-503") {
                503
            } else {
                200
            },
            redirected: self.fault == Some("usage-redirected"),
            body: if self.fault == Some("usage-unreadable") {
                None
            } else {
                Some(to_raw_value(&json!({"volatile":"not retained by the journal"})).unwrap())
            },
        })
    }
}

#[derive(Clone, Copy)]
enum UsageExpectation {
    Body,
    Unreadable,
    Stop,
}

struct CommandPlanner {
    observed: planner_fixture::Fixture,
    attempts: Vec<(CapturePlannerUsageRequest, UsageExpectation)>,
    resolved: usize,
}

impl CapturePlanner for CommandPlanner {
    type Error = &'static str;
    async fn resolve(
        &mut self,
        input: CapturePlannerResolveInput<'_>,
        usage: &mut impl CapturePlannerUsage,
    ) -> Result<ResolvedCapturePlannerRead, Self::Error> {
        self.resolved += 1;
        assert_eq!(
            (input.binding.run_id, input.binding.owner_hash),
            (RUN, OWNER)
        );
        assert_eq!(
            from_str::<Value>(input.selection.get()).unwrap(),
            self.observed.preview["selection"]
        );
        assert_eq!(
            from_str::<Value>(input.budget.get()).unwrap(),
            self.observed.preview["budget"]
        );
        for &(request, expected) in &self.attempts {
            match (usage.read_usage(request).await, expected) {
                (CapturePlannerUsageResult::Body(body), UsageExpectation::Body) => {
                    assert_eq!(
                        from_str::<Value>(body.get()).unwrap()["volatile"],
                        "not retained by the journal"
                    );
                }
                (CapturePlannerUsageResult::Unreadable, UsageExpectation::Unreadable)
                | (CapturePlannerUsageResult::Stopped, UsageExpectation::Stop) => (),
                _ => panic!("wrong gated usage outcome"),
            }
        }
        // Deliberately return a valid observation even after a refused usage
        // call. The command must not let a swallowed failure retain evidence.
        Ok(self.observed.resolved())
    }
}

fn planner_command_fixture() -> (QuoteCommandFixture, CommandPlanner) {
    const VERSION: &str = "2026-10-13T07:00:00.000Z";
    let (mut seed, _, _) = planner_write_fixture();
    seed["request"] = Value::Null;
    seed["phases"].as_array_mut().unwrap().pop();
    seed["windows"] = json!([]);
    seed["baseline"]["selection"]["scopeRecordVersion"] = json!(VERSION);
    for unit in seed["baseline"]["units"].as_array_mut().unwrap() {
        unit["mappingVersion"] = json!(VERSION);
    }
    let mut fixture = QuoteCommandFixture::new();
    fixture.roster = seed["baseline"].clone();
    fixture.db = Database::new(seed);
    let mut observed = planner_fixture::Fixture::incumbent();
    observed.scopes[0]["scopeRecordVersion"] = json!(VERSION);
    for mapping in observed.scopes[0]["mappingVersions"]
        .as_array_mut()
        .unwrap()
    {
        mapping["version"] = json!(VERSION);
    }
    (
        fixture,
        CommandPlanner {
            observed,
            attempts: Vec::new(),
            resolved: 0,
        },
    )
}

fn planner_command(
    fixture: &QuoteCommandFixture,
    planner: &mut CommandPlanner,
    mode: CapturePlannerReadMode<'_>,
    selection: &Value,
    budget: Option<&Value>,
) -> Result<Value, CapturePlannerCommandError<&'static str, &'static str>> {
    let slot = CountAccountSlot::from_configuration("staging", "fixture");
    let selection = to_raw_value(selection).unwrap();
    let budget = budget.map(|value| to_raw_value(value).unwrap());
    let input = CapturePlannerCommandInput {
        owner_hash: OWNER,
        selection: &selection,
        budget: budget.as_deref(),
        mode,
        request_id: match mode {
            CapturePlannerReadMode::Preview => REQUEST,
            CapturePlannerReadMode::PreConfirm { .. } => PRECONFIRM_REQUEST,
        },
    };
    let attempt = run_count_capture_planner(fixture, planner, &slot, "fixture", input);
    match pin!(attempt).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result.map(|value| from_str(value.get()).unwrap()),
        Poll::Pending => panic!("synchronous planner fixture waited"),
    }
}

fn captured_selection() -> Value {
    json!({"mode":"ids","scopeRecordIds":["scope-synthetic-op01"]})
}

fn captured_budget() -> Value {
    json!({"creditedProviderRequestLimits":{"scrydex":10}})
}

#[test]
fn planner_command_runs_owned_preview_and_read_only_preconfirm_with_exact_usage_debits() {
    use CapturePlannerReadMode::{PreConfirm, Preview};
    use CapturePlannerUsageRequest::{PlanImport, Readiness};
    let (fixture, mut planner) = planner_command_fixture();
    planner.attempts = [
        Readiness,
        PlanImport(CountCaptureUnit::Set),
        PlanImport(CountCaptureUnit::Cards),
        PlanImport(CountCaptureUnit::Sealed),
    ]
    .map(|purpose| (purpose, UsageExpectation::Body))
    .to_vec();
    let preview = planner_command(
        &fixture,
        &mut planner,
        Preview,
        &captured_selection(),
        Some(&captured_budget()),
    )
    .unwrap();
    assert_eq!(preview, planner.observed.preview);
    assert_eq!(fixture.times_called("planner-usage-send"), 4);
    assert!(fixture.db.latest()["request"].is_null());
    let fingerprint = preview["planFingerprint"].as_str().unwrap();
    assert_eq!(
        fingerprint,
        planner.observed.confirmation["comparedFingerprint"]
    );
    planner.attempts.clear();
    planner.observed.preview["planFingerprint"] = json!(FINGERPRINT);
    let preconfirm = planner_command(
        &fixture,
        &mut planner,
        PreConfirm {
            compared_fingerprint: fingerprint,
        },
        &captured_selection(),
        Some(&captured_budget()),
    )
    .unwrap();
    assert_eq!(
        preconfirm,
        json!({"comparedFingerprint":fingerprint,"currentFingerprint":FINGERPRINT,
        "eligible":false,"refusal":"scope_sync_batch_stale_preview","effectsCapability":false})
    );
    let row = fixture.db.latest();
    assert_eq!(row["reads"][0]["requestId"], REQUEST);
    assert_eq!(row["reads"][1]["requestId"], PRECONFIRM_REQUEST);
    assert_eq!(row["reads"][1]["refusal"], "scope-sync-batch-stale-preview");
    assert_eq!(row["reads"][1]["comparedFingerprint"], fingerprint);
    assert!(row["request"].is_null());
    assert_eq!(planner.resolved, 2);
    let sends = row["sends"].as_array().unwrap();
    assert_eq!(
        sends
            .iter()
            .filter(|send| send["requestId"] == REQUEST && send["status"] == 200)
            .count(),
        4
    );
    assert!(!row.to_string().contains("not retained by the journal"));
}

#[test]
fn planner_command_refuses_changed_preflight_inputs_before_resolving_or_sending() {
    use CapturePlannerReadMode::{PreConfirm, Preview};
    for (selection, budget, mode, remove_acquisition, change_roster) in [
        (
            json!({"mode":"ids","scopeRecordIds":["different"]}),
            captured_budget(),
            Preview,
            false,
            false,
        ),
        (
            captured_selection(),
            json!({"creditedProviderRequestLimits":{"scrydex":11}}),
            Preview,
            false,
            false,
        ),
        (
            captured_selection(),
            captured_budget(),
            Preview,
            true,
            false,
        ),
        (
            captured_selection(),
            captured_budget(),
            Preview,
            false,
            true,
        ),
        (
            captured_selection(),
            captured_budget(),
            PreConfirm {
                compared_fingerprint: FINGERPRINT,
            },
            false,
            false,
        ),
    ] {
        let (mut fixture, mut planner) = planner_command_fixture();
        if remove_acquisition {
            fixture.db.rows.borrow_mut().last_mut().unwrap()["acquisition"] = Value::Null;
        }
        if change_roster {
            fixture.roster["units"][1]["profileVersion"] = json!("different-version");
        }
        assert!(planner_command(&fixture, &mut planner, mode, &selection, Some(&budget)).is_err());
        assert_eq!(planner.resolved, 0);
        assert_eq!(fixture.times_called("planner-usage-send"), 0);
        assert_eq!(fixture.db.latest()["status"], "stopped");
    }
    let (fixture, mut planner) = planner_command_fixture();
    let before = fixture.db.latest();
    for (mode, selection, budget) in [
        (Preview, captured_selection(), json!({"nothing":0})),
        (
            Preview,
            json!({"scopeRecordIds":["scope-synthetic-op01"]}),
            captured_budget(),
        ),
        (
            PreConfirm {
                compared_fingerprint: "not-a-hash",
            },
            captured_selection(),
            captured_budget(),
        ),
    ] {
        assert_eq!(
            planner_command(&fixture, &mut planner, mode, &selection, Some(&budget)),
            Err(CapturePlannerCommandError::Refused),
        );
        fixture.db.verify_calls(&[]);
        assert_eq!(fixture.db.latest(), before);
    }
}

#[test]
fn planner_command_keeps_a_swallowed_usage_failure_sticky_and_never_acknowledges_it() {
    use CapturePlannerCommandError::{Journal, UsageResponseRefused, UsageTransport};
    use CapturePlannerJournalError::Write;
    use CapturePlannerReadMode::Preview;
    use CapturePlannerStage::{Debit, Settle};
    use CapturePlannerUsageRequest::{PlanImport, Readiness};
    for (fault, sends, status, error) in [
        ("usage-503", 1, Value::Null, UsageResponseRefused),
        ("usage-redirected", 1, Value::Null, UsageResponseRefused),
        (
            "usage-transport",
            1,
            Value::Null,
            UsageTransport("synthetic-transport-failed"),
        ),
        (
            "planner-debit-commit",
            0,
            Value::Null,
            Journal(Debit, Write(CountCaptureJournalError::Commit("commit"))),
        ),
        (
            "planner-settle-commit",
            1,
            json!(200),
            Journal(Settle, Write(CountCaptureJournalError::Commit("commit"))),
        ),
    ] {
        let (mut fixture, mut planner) = planner_command_fixture();
        fixture.fault = Some(fault);
        planner.attempts = vec![
            (Readiness, UsageExpectation::Stop),
            (PlanImport(CountCaptureUnit::Cards), UsageExpectation::Stop),
        ];
        assert_eq!(
            planner_command(
                &fixture,
                &mut planner,
                Preview,
                &captured_selection(),
                Some(&captured_budget())
            ),
            Err(error)
        );
        assert_eq!(fixture.times_called("planner-usage-send"), sends);
        let row = fixture.db.latest();
        assert_eq!(
            row["sends"].as_array().unwrap().last().unwrap()["status"],
            status
        );
        assert_eq!(row["reads"], json!([]));
        assert_eq!(
            row["status"],
            if fault.ends_with("-commit") {
                "open"
            } else {
                "stopped"
            }
        );
    }
}

#[test]
fn planner_command_unreadable_2xx_is_settled_but_duplicate_usage_cannot_send() {
    use CapturePlannerReadMode::Preview;
    use CapturePlannerUsageRequest::{PlanImport, Readiness};
    let (mut fixture, mut planner) = planner_command_fixture();
    fixture.fault = Some("usage-unreadable");
    planner.attempts = vec![
        (Readiness, UsageExpectation::Unreadable),
        (
            PlanImport(CountCaptureUnit::Cards),
            UsageExpectation::Unreadable,
        ),
    ];
    planner_command(
        &fixture,
        &mut planner,
        Preview,
        &captured_selection(),
        Some(&captured_budget()),
    )
    .unwrap();
    assert_eq!(fixture.times_called("planner-usage-send"), 2);
    assert!(
        fixture.db.latest()["sends"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["requestId"] == REQUEST)
            .all(|send| send["status"] == 200)
    );

    let (fixture, mut planner) = planner_command_fixture();
    planner.attempts = vec![
        (Readiness, UsageExpectation::Body),
        (Readiness, UsageExpectation::Stop),
        (PlanImport(CountCaptureUnit::Cards), UsageExpectation::Stop),
    ];
    assert_eq!(
        planner_command(
            &fixture,
            &mut planner,
            Preview,
            &captured_selection(),
            Some(&captured_budget())
        ),
        Err(CapturePlannerCommandError::Journal(
            CapturePlannerStage::Debit,
            CapturePlannerJournalError::Write(REFUSED)
        ))
    );
    assert_eq!(fixture.times_called("planner-usage-send"), 1);
    assert_eq!(fixture.db.latest()["status"], "stopped");
}

#[test]
fn planner_command_requires_retention_and_finish_acknowledgement_before_returning() {
    use CapturePlannerCommandError::Journal;
    use CapturePlannerJournalError::Write;
    use CapturePlannerReadMode::Preview;
    use CapturePlannerStage::{Finish, Retain};
    for (fault, stage, commits) in [
        ("planner-retain-commit", Retain, 2),
        ("planner-finish-commit", Finish, 3),
    ] {
        let (mut fixture, mut planner) = planner_command_fixture();
        fixture.fault = Some(fault);
        assert_eq!(
            planner_command(
                &fixture,
                &mut planner,
                Preview,
                &captured_selection(),
                Some(&captured_budget())
            ),
            Err(Journal(
                stage,
                Write(CountCaptureJournalError::Commit("commit"))
            ))
        );
        assert_eq!(fixture.times_called("commit"), commits);
        assert_eq!(fixture.times_called("planner-usage-send"), 0);
        assert_eq!(fixture.db.latest()["reads"].as_array().unwrap().len(), 1);
    }
}

#[test]
fn structural_final_receipts_are_decoded_in_the_journal_not_in_storage() {
    let fixture: Value = from_str(include_str!("capture-receipt-cases.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let mut receipt = fixture[if case["stop"] == true { "stop" } else { "full" }].clone();
        for key in case["copy"].as_array().into_iter().flatten() {
            let key = key.as_str().unwrap();
            receipt["evidence"][key] = fixture["full"][key].clone();
        }
        for change in case["set"].as_array().into_iter().flatten() {
            let (parent, key) = change[0].as_str().unwrap().rsplit_once('/').unwrap();
            receipt
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert(key.to_owned(), change[1].clone());
        }
        for pointer in case["remove"].as_array().into_iter().flatten() {
            let (parent, key) = pointer.as_str().unwrap().rsplit_once('/').unwrap();
            receipt
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .remove(key)
                .unwrap();
        }
        let mut initial = row(CountCapturePhase::PreConfirm);
        initial["status"] = json!("frozen");
        initial["receipt"] = receipt.clone();
        let db = Database::new(initial);
        let result = db.apply(CountCapturePhase::PreConfirm, CountCaptureChange::Stop);
        if case["accepted"] == true {
            assert_eq!(
                result,
                Ok(CountCaptureJournalResult::Stopped),
                "{}",
                case["name"]
            );
            db.verify_calls(&["lock", "read", "commit"]);
            assert_eq!(db.latest()["receipt"], receipt, "{}", case["name"]);
        } else {
            assert_eq!(result, Err(REFUSED), "{}", case["name"]);
            db.verify_calls(&["lock", "read", "rollback"]);
        }
        assert_eq!(db.rows.borrow().len(), 1);
    }
}

#[test]
fn retain_one_full_or_stop_receipt_for_the_exact_frozen_state() {
    let matrix: Value = from_str(include_str!("capture-retention-cases.json")).unwrap();
    for case in matrix["cases"].as_array().unwrap() {
        let (before, receipt) = sealed_receipt(case["kind"].as_str().unwrap());
        let mut input = json!({"latest":before,"snapshot":before,"receipt":receipt});
        for change in case["set"].as_array().into_iter().flatten() {
            let (parent, key) = change[0].as_str().unwrap().rsplit_once('/').unwrap();
            input
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert(key.to_owned(), change[1].clone());
        }
        for pointer in case["remove"].as_array().into_iter().flatten() {
            let (parent, key) = pointer.as_str().unwrap().rsplit_once('/').unwrap();
            input
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .remove(key)
                .unwrap();
        }
        let db = Database::new(input["latest"].clone());
        let result = db.retain("staging", &input["snapshot"], &input["receipt"], None);
        if case["accepted"] == true {
            assert_eq!(result, Ok(input["receipt"].clone()), "{}", case["name"]);
            db.verify_calls(&["lock", "read", "append", "read", "commit"]);
            let mut expected = input["latest"].clone();
            expected["receipt"] = input["receipt"].clone();
            assert_eq!(db.latest(), expected, "{}", case["name"]);
            assert_eq!(
                db.retain("staging", &input["snapshot"], &input["receipt"], None),
                Err(REFUSED)
            );
            db.verify_calls(&["lock", "read", "rollback"]);
            assert_eq!(db.rows.borrow().len(), 2);
        } else {
            assert_eq!(result, Err(REFUSED), "{}", case["name"]);
            db.verify_calls(&["lock", "read", "rollback"]);
            assert_eq!(db.rows.borrow().len(), 1);
        }
    }
}

#[test]
fn failed_retention_read_back_rolls_back_and_commit_uncertainty_never_acks() {
    use CountCaptureJournalError::{Commit, Failed};
    use CountCaptureJournalFailure::Storage;
    let (sealed, receipt) = sealed_receipt("full");
    let db = Database::new(sealed.clone());
    assert_eq!(
        db.retain("production", &sealed, &receipt, None),
        Err(REFUSED)
    );
    db.verify_calls(&["rollback"]);
    assert_eq!(
        db.retain("staging", &sealed, &receipt, Some("append")),
        Err(Failed(Storage("append")))
    );
    db.verify_calls(&["lock", "read", "append", "rollback"]);
    assert_eq!(
        db.retain("staging", &sealed, &receipt, Some("read-back")),
        Err(Failed(Storage("read-back")))
    );
    db.verify_calls(&["lock", "read", "append", "read", "rollback"]);
    assert_eq!(
        db.retain("staging", &sealed, &receipt, Some("read-back-changed")),
        Err(REFUSED)
    );
    db.verify_calls(&["lock", "read", "append", "read", "rollback"]);
    assert_eq!(db.rows.borrow().len(), 1);
    assert_eq!(
        db.retain("staging", &sealed, &receipt, Some("commit")),
        Err(Commit("commit"))
    );
    db.verify_calls(&["lock", "read", "append", "read", "commit"]);
    assert_eq!(db.latest()["receipt"], receipt);
    assert_eq!(db.retain("staging", &sealed, &receipt, None), Err(REFUSED));
    db.verify_calls(&["lock", "read", "rollback"]);
    assert_eq!(db.rows.borrow().len(), 2);
}

fn sealed_receipt(kind: &str) -> (Value, Value) {
    let fixture: Value = from_str(include_str!("capture-receipt-cases.json")).unwrap();
    let journal: Value = from_str(include_str!("capture-journal-incumbent.json")).unwrap();
    let mut receipt = fixture[kind].clone();
    let frozen_at = &fixture["full"]["frozenAt"];
    if kind == "stop" {
        receipt["stoppedAt"] = frozen_at.clone();
        receipt["evidence"]["frozenAt"] = frozen_at.clone();
    }
    let mut sealed = journal["before"].clone();
    sealed["status"] = json!("frozen");
    sealed["frozenAt"] = frozen_at.clone();
    sealed["periodLedger"]["terminal"] =
        json!({"outcome":"refused","at":frozen_at,"unreflectedCredits":0});
    sealed["seal"] = json!({"from":"open","runnerRunId":receipt["attribution"]["runnerRunId"],
        "runnerRunAttempt":receipt["attribution"]["runnerRunAttempt"]});
    (sealed, receipt)
}

struct CompletionReads<'a> {
    db: &'a Database,
    fault: Option<&'static str>,
}

impl CaptureEvidenceReads for CompletionReads<'_> {
    type Error = &'static str;

    fn usage_snapshot(
        &mut self,
        _: CaptureUsageSnapshotQuery<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>> + Send {
        async { panic!("sealed fixture has no quote") }
    }

    fn usage_totals(
        &mut self,
        _: CaptureUsageTotalsQuery<'_>,
    ) -> impl Future<Output = Result<Option<CaptureUsageTotals>, Self::Error>> + Send {
        async { panic!("sealed fixture has no quote") }
    }

    fn acquisitions(
        &mut self,
        _: CaptureAcquisitionEvidenceQuery<'_>,
    ) -> impl Future<Output = Result<Vec<CaptureAcquisitionRow>, Self::Error>> + Send {
        async { panic!("sealed fixture has no quote") }
    }
}

impl CaptureCompletionReads for CompletionReads<'_> {
    fn sealed_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>> + Send {
        self.db.calls.borrow_mut().push("snapshot");
        if self.fault == Some("snapshot") {
            return ready(Err("snapshot"));
        }
        ready(Ok(
            (key.bindings() == [RUN]).then(|| to_raw_value(&self.db.latest()).unwrap())
        ))
    }

    fn completion_effects(
        &mut self,
    ) -> impl Future<Output = Result<Option<CaptureCompletionEffectsRow>, Self::Error>> + Send {
        self.db.calls.borrow_mut().push("effects");
        if self.fault == Some("effects") {
            return ready(Err("effects"));
        }
        let count = |field: &str| {
            self.db.latest()["baseline"]["effects"][field]
                .as_u64()
                .unwrap()
                .to_string()
        };
        ready(Ok(Some(CaptureCompletionEffectsRow {
            batches: count("batches"),
            reservations: count("reservations"),
            jobs: count("jobs"),
            enqueues: count("enqueues"),
            imports: if self.fault == Some("invalid-effects") {
                "2147483648".to_owned()
            } else {
                count("imports")
            },
        })))
    }
}

fn completion_case() -> (Value, Value) {
    let (mut sealed, receipt) = sealed_receipt("full");
    sealed["frozenAt"] = json!(AT);
    sealed["periodLedger"]["terminal"]["at"] = json!(AT);
    let body = json!({
        "runId": RUN,
        "dispatchId": sealed["host"]["dispatchId"],
        "runnerRunId": sealed["seal"]["runnerRunId"],
        "runnerRunAttempt": sealed["seal"]["runnerRunAttempt"],
        "collection": receipt["freezeCollection"],
    });
    (sealed, body)
}

fn complete_case(
    db: &Database,
    environment: &str,
    owner: &str,
    body: &Value,
    now: i64,
    fault: Option<&'static str>,
) -> Result<Value, CountCaptureCompletionError<&'static str>> {
    db.calls.borrow_mut().clear();
    let mut reads = CompletionReads { db, fault };
    let slot = CountAccountSlot::from_configuration(environment, "fixture");
    let body = to_raw_value(body).unwrap();
    let operation = complete_owned_count_capture(
        &mut reads,
        &slot,
        owner,
        &body,
        || now,
        || async {
            db.calls.borrow_mut().push("begin");
            if fault == Some("begin") {
                return Err("begin");
            }
            if fault == Some("seal-replaced") {
                db.rows.borrow_mut().last_mut().unwrap()["seal"]["runnerRunAttempt"] = json!(17);
            }
            Ok(Tx {
                db,
                pending: None,
                fault,
                clock: Cell::new((now, now)),
            })
        },
    );
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value.map(|raw| from_str(raw.get()).unwrap()),
        Poll::Pending => panic!("synchronous transaction fixture waited"),
    }
}

#[test]
fn completion_classifies_local_missing_evidence_and_returns_the_committed_readback_once() {
    let (sealed, body) = completion_case();
    for fault in [None, Some("effects"), Some("invalid-effects")] {
        let db = Database::new(sealed.clone());
        let result = complete_case(&db, "staging", OWNER, &body, AT_MS, fault).unwrap();
        assert_eq!(
            result["schemaVersion"],
            "scope-sync-count-lifecycle-stop/v1"
        );
        assert_eq!(result["reason"], "missing-observation");
        assert_eq!(result["classification"]["verdict"], "INCOMPLETE");
        assert_eq!(result["evidence"]["effects"].is_object(), fault.is_none());
        if fault.is_none() {
            assert_eq!(
                result["evidence"]["effects"]["baseline"],
                sealed["baseline"]["effects"]
            );
            assert_eq!(result["evidence"]["effects"]["final"]["at"], AT);
        }
        let mut expected = sealed.clone();
        expected["receipt"] = result;
        assert_eq!(*db.rows.borrow(), [sealed.clone(), expected]);
        db.verify_calls(&[
            "snapshot", "effects", "begin", "lock", "read", "append", "read", "commit",
        ]);
        assert_eq!(
            complete_case(&db, "staging", OWNER, &body, AT_MS, None),
            Err(CountCaptureCompletionError::Refused)
        );
        db.verify_calls(&["snapshot"]);
    }
}

#[test]
fn completion_does_not_read_evidence_or_begin_retention_for_an_unowned_or_refused_run() {
    use CountCaptureCompletionError::{Refused, Snapshot};
    let (sealed, body) = completion_case();
    let db = Database::new(sealed.clone());
    let attempt = |environment, owner, body, now, fault| {
        complete_case(&db, environment, owner, body, now, fault)
    };
    assert_eq!(
        attempt("production", OWNER, &body, AT_MS, None),
        Err(Refused)
    );
    db.verify_calls(&[]);
    let mut invalid = body.clone();
    invalid["runId"] = json!("not-a-uuid");
    assert_eq!(
        attempt("staging", OWNER, &invalid, AT_MS, None),
        Err(Refused)
    );
    db.verify_calls(&[]);
    assert_eq!(
        attempt("staging", FINGERPRINT, &body, AT_MS, None),
        Err(Refused)
    );
    db.verify_calls(&["snapshot"]);
    let mut different = body.clone();
    different["dispatchId"] = json!("another-dispatch");
    assert_eq!(
        attempt("staging", OWNER, &different, AT_MS, None),
        Err(Refused)
    );
    db.verify_calls(&["snapshot"]);
    assert_eq!(
        attempt("staging", OWNER, &body, AT_MS + 900_000, None),
        Err(Refused)
    );
    db.verify_calls(&["snapshot"]);
    assert_eq!(
        attempt("staging", OWNER, &body, AT_MS, Some("snapshot")),
        Err(Snapshot("snapshot"))
    );
    db.verify_calls(&["snapshot"]);
    assert_eq!(*db.rows.borrow(), [sealed]);
}

#[test]
fn completion_rechecks_the_seal_and_never_acknowledges_a_failed_readback_or_commit() {
    use CountCaptureCompletionError::{BeginRetention, Refused, Retain};
    let (sealed, body) = completion_case();
    let db = Database::new(sealed);
    let complete = |fault| complete_case(&db, "staging", OWNER, &body, AT_MS, fault);
    assert_eq!(complete(Some("begin")), Err(BeginRetention("begin")));
    db.verify_calls(&["snapshot", "effects", "begin"]);
    assert_eq!(complete(Some("seal-replaced")), Err(Retain(REFUSED)));
    db.verify_calls(&["snapshot", "effects", "begin", "lock", "read", "rollback"]);
    assert_eq!(db.rows.borrow().len(), 1);
    assert!(db.latest()["receipt"].is_null());

    let mut body = body;
    body["runnerRunAttempt"] = json!(17);
    let complete = |fault| complete_case(&db, "staging", OWNER, &body, AT_MS, fault);
    assert_eq!(
        complete(Some("read-back")),
        Err(Retain(CountCaptureJournalError::Failed(
            CountCaptureJournalFailure::Storage("read-back")
        )))
    );
    db.verify_calls(&[
        "snapshot", "effects", "begin", "lock", "read", "append", "read", "rollback",
    ]);
    assert_eq!(db.rows.borrow().len(), 1);
    assert_eq!(
        complete(Some("commit")),
        Err(Retain(CountCaptureJournalError::Commit("commit")))
    );
    db.verify_calls(&[
        "snapshot", "effects", "begin", "lock", "read", "append", "read", "commit",
    ]);
    assert!(db.latest()["receipt"].is_object());
    assert_eq!(complete(None), Err(Refused));
    db.verify_calls(&["snapshot"]);
    assert_eq!(db.rows.borrow().len(), 2);
}

#[test]
fn debit_response_and_finish_append_in_order_without_rewriting_retained_evidence() {
    let phase = CountCapturePhase::Bootstrap;
    let mut original = row(phase);
    original["periodLedger"]["decision"] = Value::Null; // the one pre-observation debit
    let db = Database::new(original.clone());
    assert_eq!(
        db.apply(phase, usage(CountCapturePurpose::Bootstrap, None)),
        Ok(CountCaptureJournalResult::Debited(1))
    );
    db.verify_calls(&["lock", "read", "append", "commit"]);
    let mut expected = original.clone();
    expected["sends"] = json!([{"sequence":1,"requestId":REQUEST,"phase":phase,
        "category":"usage","usage":{"purpose":"bootstrap"},"requestFingerprint":FINGERPRINT,
        "debitedAt":AT,"status":null,"respondedAt":null}]);
    assert_eq!(db.latest(), expected);
    assert_eq!(
        db.apply(
            phase,
            CountCaptureChange::Result {
                sequence: 1,
                status: 204
            }
        ),
        Ok(CountCaptureJournalResult::Recorded)
    );
    expected["sends"][0]["status"] = json!(204);
    expected["sends"][0]["respondedAt"] = json!(AT);
    assert_eq!(db.latest(), expected);
    assert_eq!(
        db.apply(phase, CountCaptureChange::Finish),
        Ok(CountCaptureJournalResult::Finished)
    );
    expected["request"] = Value::Null;
    expected["windows"][0]["endedAt"] = json!(AT);
    assert_eq!(db.latest(), expected);
    assert_eq!(db.rows.borrow()[0], original);
}

#[test]
fn unknown_commit_still_fences_a_later_attempt_and_stop_never_refunds() {
    let phase = CountCapturePhase::Bootstrap;
    let db = Database::new(row(phase));
    let send = || usage(CountCapturePurpose::Bootstrap, None);
    assert_eq!(
        db.change("staging", binding(phase), send(), Some("commit")),
        Err(CountCaptureJournalError::Commit("commit"))
    );
    db.verify_calls(&["lock", "read", "append", "commit"]);
    assert_eq!(db.latest()["sends"].as_array().unwrap().len(), 1);
    assert_eq!(db.apply(phase, send()), Err(REFUSED));
    db.verify_calls(&["lock", "read", "append", "commit"]);
    let stopped = db.latest();
    assert_eq!(stopped["status"], "stopped");
    assert_eq!(
        stopped["periodLedger"]["terminal"],
        json!({"outcome":"uncertain","at":AT,"unreflectedCredits":1})
    );
    assert_eq!(stopped["sends"], db.rows.borrow()[1]["sends"]);
    assert_eq!(
        db.apply(phase, CountCaptureChange::Stop),
        Ok(CountCaptureJournalResult::Stopped)
    );
    db.verify_calls(&["lock", "read", "commit"]);
    assert_eq!(db.rows.borrow().len(), 3);
}

#[test]
fn expiry_wrong_request_result_and_unresolved_finish_commit_a_fail_closed_stop() {
    let phase = CountCapturePhase::Bootstrap;
    let send = || usage(CountCapturePurpose::Bootstrap, None);
    let mut expired = row(phase);
    expired["expiresAt"] = json!(AT);
    for (initial, operation, wrong_request) in
        [(expired, send(), false), (row(phase), send(), true)]
    {
        let db = Database::new(initial);
        let mut binding = binding(phase);
        if wrong_request {
            binding.request_id = OTHER;
        }
        assert_eq!(db.change("staging", binding, operation, None), Err(REFUSED));
        assert_eq!(
            db.latest()["periodLedger"]["terminal"]["outcome"],
            "refused"
        );
        assert_eq!(db.latest()["sends"], json!([]));
    }
    for operation in [
        CountCaptureChange::Result {
            sequence: 1,
            status: 302,
        },
        CountCaptureChange::Result {
            sequence: 2,
            status: 200,
        },
        CountCaptureChange::Finish,
    ] {
        let db = Database::new(row(phase));
        assert_eq!(
            db.apply(phase, send()),
            Ok(CountCaptureJournalResult::Debited(1))
        );
        let unresolved = db.latest()["sends"].clone();
        assert_eq!(db.apply(phase, operation), Err(REFUSED));
        db.verify_calls(&["lock", "read", "append", "commit"]);
        assert_eq!(db.latest()["sends"], unresolved);
        assert_eq!(
            db.latest()["periodLedger"]["terminal"]["outcome"],
            "uncertain"
        );
    }
}

#[test]
fn only_fresh_period_and_exact_approved_unfilled_kind_allow_an_acquisition_send() {
    let phase = CountCapturePhase::Acquisition;
    let mut initial = row(phase);
    let query = json!({
        "kind":"cards","requestFingerprint":FINGERPRINT,"providerKey":"scrydex","environment":"staging",
        "accountRevision":"fixture","profileKey":"fixture","profileVersion":"1",
        "unitKey":"scrydex:one-piece:single-card:source-observation-import",
        "languageCode":"en","parentValue":"OP01","productDomain":"one-piece"
    });
    let authority = json!({"allowed":true,"headroom":9,"fingerprint":OWNER});
    initial["approvalAt"] = json!(AT);
    initial["finalNotice"] = json!({"recordedAt":AT, "fingerprint":FINGERPRINT, "readBackAt":AT,
        "body":{
            "quoteId":OTHER,"fingerprint":FINGERPRINT,"membershipFingerprint":OWNER,"authority":authority,
            "expiresAt":EXPIRES,"plannedCount":1,"serverCap":1,"perKindBound":1,"plannedKinds":["cards"],"reused":[],
            "usage":{"bootstrap":"skipped","creditState":"available","totalCredits":10,"remainingCredits":9,"usedCredits":1,
                "observedAt":AT,"ageMs":0,"providerUpdatedAt":null,"lagCategory":"unobserved","unreflectedCredits":0,
                "reservedCredits":0,"additionalUsageCredits":0,"persisted":false},
            "remainingPreview":4,"remainingPreConfirm":4,"remainingTotal":9,"host":initial["host"],
            "countDebits":"separate-from-batch-reservation"
        }
    });
    initial["quote"] = json!({"quoteId":OTHER,"fingerprint":FINGERPRINT,"membershipFingerprint":OWNER,
        "selection":null,"authority":authority,"cap":1,"plannedCredits":1,"expiresAt":EXPIRES,"state":"quoted",
        "targets":[{"scopeRecordId":initial["scopeRecordId"],"blocked":false,"source":null,"query":query}]
    });
    let db = Database::new(initial.clone());
    assert_eq!(
        db.apply(phase, cards()),
        Ok(CountCaptureJournalResult::Debited(1))
    );
    assert_eq!(
        db.apply(
            phase,
            CountCaptureChange::Result {
                sequence: 1,
                status: 200
            }
        ),
        Ok(CountCaptureJournalResult::Recorded)
    );
    assert_eq!(db.apply(phase, cards()), Err(REFUSED));
    assert_eq!(db.latest()["sends"].as_array().unwrap().len(), 1);

    for (path, value) in [
        ("/approvalAt", Value::Null),
        ("/finalNotice/readBackAt", Value::Null),
        ("/quote/cap", json!(0)),
        (
            "/quote/targets/0/source",
            json!({"query":query,"validationKind":"page-1-count","sourceId":OTHER,
            "totalCount":1,"pageSize":1,"observedAt":AT,"expiresAt":EXPIRES,"returnedPage":1,"returnedItemCount":1}),
        ),
        ("/quote/targets/0/query/kind", json!("sealed")),
        ("/quote/targets/0/query/requestFingerprint", json!(OWNER)),
        ("/periodLedger/decision/admitted", json!(false)),
        (
            "/periodLedger/decision/observedAt",
            json!("2024-02-28T23:40:00.122Z"),
        ),
        (
            "/periodLedger/decision/observedAt",
            json!("2024-02-28T23:55:00.124Z"),
        ),
        ("/periodLedger/decision/period/endsAt", json!(AT)),
        ("/periodLedger/decision/plannedCredits", json!(0)),
    ] {
        let mut bad = initial.clone();
        *bad.pointer_mut(path).unwrap() = value;
        let db = Database::new(bad);
        assert_eq!(db.apply(phase, cards()), Err(REFUSED), "{path}");
        db.verify_calls(&["lock", "read", "append", "commit"]);
        assert_eq!(db.latest()["sends"], json!([]));
    }
}

#[test]
fn phase_deduplication_and_transport_usage_scope_are_not_interchangeable() {
    let phase = CountCapturePhase::Preview;
    let db = Database::new(row(phase));
    let slots = [
        (CountCapturePurpose::Readiness, None),
        (CountCapturePurpose::PlanImport, Some(CountCaptureUnit::Set)),
        (
            CountCapturePurpose::PlanImport,
            Some(CountCaptureUnit::Cards),
        ),
        (
            CountCapturePurpose::PlanImport,
            Some(CountCaptureUnit::Sealed),
        ),
    ];
    for (index, (purpose, unit)) in slots.into_iter().enumerate() {
        let sequence = index as u8 + 1;
        assert_eq!(
            db.apply(phase, usage(purpose, unit)),
            Ok(CountCaptureJournalResult::Debited(sequence))
        );
        assert_eq!(
            db.apply(
                phase,
                CountCaptureChange::Result {
                    sequence,
                    status: 200
                }
            ),
            Ok(CountCaptureJournalResult::Recorded)
        );
    }
    assert_eq!(
        db.apply(phase, usage(CountCapturePurpose::Readiness, None)),
        Err(REFUSED)
    );
    assert_eq!(db.latest()["sends"].as_array().unwrap().len(), 4);
    for (purpose, unit) in [
        (CountCapturePurpose::Bootstrap, None),
        (CountCapturePurpose::Readiness, Some(CountCaptureUnit::Set)),
        (CountCapturePurpose::PlanImport, None),
    ] {
        let db = Database::new(row(phase));
        assert_eq!(db.apply(phase, usage(purpose, unit)), Err(REFUSED));
        assert_eq!(db.latest()["sends"], json!([]));
    }
    let db = Database::new(row(phase));
    for sequence in [1] {
        let send = || usage(CountCapturePurpose::Readiness, None);
        assert_eq!(
            db.apply(phase, send()),
            Ok(CountCaptureJournalResult::Debited(sequence))
        );
        assert_eq!(
            db.apply(
                phase,
                CountCaptureChange::Result {
                    sequence,
                    status: 200
                }
            ),
            Ok(CountCaptureJournalResult::Recorded)
        );
        assert_eq!(db.apply(phase, send()), Err(REFUSED));
    }
}

#[test]
fn wrong_owner_nonstaging_corrupt_state_and_storage_failure_never_append() {
    let phase = CountCapturePhase::Bootstrap;
    let send = || usage(CountCapturePurpose::Bootstrap, None);
    let db = Database::new(row(phase));
    assert_eq!(
        db.change("production", binding(phase), send(), None),
        Err(REFUSED)
    );
    db.verify_calls(&["rollback"]);
    let mut foreign = binding(phase);
    foreign.owner_hash = FINGERPRINT;
    assert_eq!(db.change("staging", foreign, send(), None), Err(REFUSED));
    db.verify_calls(&["lock", "read", "rollback"]);
    assert_eq!(
        db.change("staging", binding(phase), send(), Some("append")),
        Err(CountCaptureJournalError::Failed(
            CountCaptureJournalFailure::Storage("append")
        ))
    );
    db.verify_calls(&["lock", "read", "append", "rollback"]);
    assert_eq!(db.rows.borrow().len(), 1);
    let mut corrupt = row(phase);
    corrupt["schemaVersion"] = json!(2);
    let db = Database::new(corrupt);
    assert_eq!(db.apply(phase, send()), Err(REFUSED));
    db.verify_calls(&["lock", "read", "rollback"]);
    assert_eq!(db.rows.borrow().len(), 1);
}
