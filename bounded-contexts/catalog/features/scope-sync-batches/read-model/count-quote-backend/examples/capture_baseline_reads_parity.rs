use std::{
    cell::{Cell, RefCell},
    future::Future,
    io::{Read, stdin},
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::{
    CaptureBaselineCommandError, CaptureBaselineCommandRuntime, CaptureBaselineEffectCounts,
    CaptureBaselineMappingRow, CaptureBaselineProfileRow, CaptureBaselineReadError,
    CaptureBaselineReads, CaptureBaselineRecovery, CaptureBaselineRuntime, CaptureBaselineScope,
    CaptureBaselineScopeRow, CaptureNoticeCommandError, CaptureNoticeRuntime, CountAccountSlot,
    CountCaptureAdmission, CountCaptureAdmissionTransaction, CountCaptureAppend,
    CountCaptureJournalError, CountCaptureJournalTransaction, CountCaptureOwnerKey,
    CountCaptureRunKey, ExecuteCaptureBaselineError, execute_count_capture_baseline,
    read_count_capture_baseline, run_count_capture_baseline, run_count_capture_initial_notice,
};
use serde::Deserialize;
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    environment: String,
    scope_record_id: String,
    account_revision: String,
    slot_revision: String,
    now_ms: i64,
    #[serde(default)]
    fixed_clock: bool,
    records: Value,
    mappings: Value,
    profiles: Value,
    authority: Value,
    effects: Value,
    fail_read: Option<String>,
    #[serde(default)]
    row: Option<Value>,
    #[serde(default)]
    request_id: String,
    #[serde(default)]
    fault: String,
    #[serde(default)]
    owned_runs: Option<Vec<Value>>,
    #[serde(skip)]
    calls: RefCell<Vec<String>>,
    #[serde(skip)]
    clock_reads: Cell<i64>,
    #[serde(skip)]
    journal: RefCell<Memory>,
}

#[derive(Default)]
struct Memory {
    current: Option<Value>,
    writes: Vec<Value>,
    transaction_sizes: Vec<usize>,
    transactions: usize,
    rolled_back: usize,
    locked: bool,
}

struct Transaction<'a> {
    fixture: &'a Fixture,
    number: usize,
    pending: Vec<Value>,
}

impl Fixture {
    fn call(&self, effect: &str) -> Result<(), &'static str> {
        self.calls.borrow_mut().push(effect.to_owned());
        assert!(
            !self.journal.borrow().locked,
            "source read held the journal lock"
        );
        if self.fault == "newer-request" && effect == "effects" {
            let mut journal = self.journal.borrow_mut();
            journal.current.as_mut().unwrap()["request"]["requestId"] =
                json!("00000000-0000-4000-8000-000000000099");
        }
        if self.fail_read.as_deref() == Some(effect) {
            Err("fixture storage refusal")
        } else {
            Ok(())
        }
    }

    fn read<T: serde::de::DeserializeOwned>(
        &self,
        effect: &str,
        rows: &Value,
    ) -> Result<T, &'static str> {
        self.call(effect)?;
        serde_json::from_value(rows.clone()).map_err(|_| "fixture decode refused")
    }
}

impl CountCaptureJournalTransaction<&'static str> for Transaction<'_> {
    async fn lock_capture_journal(&mut self) -> Result<(), &'static str> {
        let mut journal = self.fixture.journal.borrow_mut();
        assert!(!journal.locked);
        journal.locked = true;
        Ok(())
    }

    async fn read_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> Result<Option<Box<RawValue>>, &'static str> {
        let journal = self.fixture.journal.borrow();
        assert!(journal.locked);
        Ok(self.pending.last().or(journal.current.as_ref()).map(|row| {
            assert_eq!(row["runId"], key.bindings()[0]);
            to_raw_value(row).unwrap()
        }))
    }

    async fn append_capture(&mut self, event: CountCaptureAppend<'_>) -> Result<(), &'static str> {
        assert!(self.fixture.journal.borrow().locked);
        if self.number == 2 && self.pending.len() == 1 && self.fixture.fault == "second-append" {
            return Err("synthetic second append failure");
        }
        let [id, owner, raw] = event.bindings();
        let event: Value = serde_json::from_str(raw).unwrap();
        assert_eq!(event["runId"], id);
        assert_eq!(event["ownerHash"], owner);
        self.pending.push(event);
        Ok(())
    }

    fn now_unix_ms(&self) -> i64 {
        self.fixture.now_ms
            + if self.fixture.fixed_clock {
                0
            } else {
                (self.fixture.clock_reads.get() - 1).max(0)
            }
    }

    async fn commit(self) -> Result<(), &'static str> {
        let mut journal = self.fixture.journal.borrow_mut();
        assert!(journal.locked);
        journal.locked = false;
        journal.transaction_sizes.push(self.pending.len());
        journal.current = self.pending.last().cloned().or(journal.current.take());
        journal.writes.extend(self.pending);
        if (self.number == 1
            && matches!(
                self.fixture.fault.as_str(),
                "begin-ack" | "admission-ack" | "notice-ack"
            ))
            || (self.number == 2 && self.fixture.fault == "finish-ack")
        {
            return Err("synthetic lost acknowledgement after commit");
        }
        Ok(())
    }

    async fn rollback(self) -> Result<(), &'static str> {
        let mut journal = self.fixture.journal.borrow_mut();
        journal.locked = false;
        journal.rolled_back += 1;
        Ok(())
    }
}

impl CaptureBaselineRuntime for Fixture {
    type Journal<'a> = Transaction<'a>;

    async fn journal_transaction(&self) -> Result<Self::Journal<'_>, Self::Error> {
        let mut journal = self.journal.borrow_mut();
        assert!(!journal.locked);
        journal.transactions += 1;
        Ok(Transaction {
            fixture: self,
            number: journal.transactions,
            pending: Vec::new(),
        })
    }
}

impl CountCaptureAdmissionTransaction<&'static str> for Transaction<'_> {
    async fn read_latest_capture_runs(&mut self) -> Result<Vec<Box<RawValue>>, &'static str> {
        let memory = self.fixture.journal.borrow();
        assert!(memory.locked);
        assert_eq!(self.number, 1);
        memory
            .current
            .iter()
            .map(to_raw_value)
            .collect::<Result<_, _>>()
            .map_err(|_| "fixture decode refused")
    }
}

impl CaptureBaselineCommandRuntime for Fixture {
    type Admission<'a> = Transaction<'a>;

    async fn admission_transaction(&self) -> Result<Self::Admission<'_>, Self::Error> {
        self.journal_transaction().await
    }

    async fn read_committed_baseline_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> Result<Option<Box<RawValue>>, Self::Error> {
        self.call("command-readback")?;
        let journal = self.journal.borrow();
        let mut row = journal.current.clone().expect("fixture baseline committed");
        assert_eq!(row["runId"], key.bindings()[0]);
        assert!(row["request"].is_null());
        match self.fault.as_str() {
            "missing-readback" => return Ok(None),
            "foreign-readback" => row["ownerHash"] = json!("f".repeat(64)),
            "stale-readback" => row["baseline"] = Value::Null,
            "unfinished-readback" => row = journal.writes[2].clone(),
            "malformed-readback" => row["sends"] = json!([{}]),
            _ => {}
        }
        to_raw_value(&row)
            .map(Some)
            .map_err(|_| "fixture decode refused")
    }
}

impl CaptureNoticeRuntime for Fixture {
    type Error = &'static str;
    type Journal<'a> = Transaction<'a>;

    async fn read_owned_runs(
        &self,
        key: CountCaptureOwnerKey<'_>,
    ) -> Result<Vec<Box<RawValue>>, Self::Error> {
        self.call("notice-owner-lookup")?;
        let journal = self.journal.borrow();
        let row = journal.current.as_ref().expect("missing notice seed");
        assert_eq!(key.bindings(), [row["ownerHash"].as_str().unwrap()]);
        self.owned_runs
            .as_deref()
            .unwrap_or(std::slice::from_ref(row))
            .iter()
            .map(to_raw_value)
            .collect::<Result<_, _>>()
            .map_err(|_| "fixture decode refused")
    }

    fn now_unix_ms(&self) -> i64 {
        self.now_ms
    }

    async fn notice_transaction(&self) -> Result<Self::Journal<'_>, Self::Error> {
        self.call("notice-transaction")?;
        self.journal_transaction().await
    }

    async fn read_committed_notice_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> Result<Option<Box<RawValue>>, Self::Error> {
        self.call("notice-readback")?;
        let journal = self.journal.borrow();
        let mut row = journal.current.clone().expect("missing committed notice");
        assert_eq!(key.bindings(), [row["runId"].as_str().unwrap()]);
        assert_eq!(journal.transaction_sizes, [1]);
        match self.fault.as_str() {
            "missing-readback" => return Ok(None),
            "foreign-readback" => row["ownerHash"] = json!("f".repeat(64)),
            "stale-readback" => row["notice"] = Value::Null,
            "changed-readback" => row["notice"]["body"]["caps"]["total"] = json!(1),
            _ => {}
        }
        to_raw_value(&row)
            .map(Some)
            .map_err(|_| "fixture decode refused")
    }
}

impl CaptureBaselineReads for Fixture {
    type Error = &'static str;

    async fn read_scope(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> Result<Vec<CaptureBaselineScopeRow>, Self::Error> {
        assert_eq!(scope.binding(), self.scope_record_id);
        self.read("scope", &self.records)
    }

    async fn read_accepted_mappings(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> Result<Vec<CaptureBaselineMappingRow>, Self::Error> {
        assert_eq!(scope.binding(), self.scope_record_id);
        self.read("mappings", &self.mappings)
    }

    async fn read_scrydex_profile_versions(
        &self,
    ) -> Result<Vec<CaptureBaselineProfileRow>, Self::Error> {
        self.read("profiles", &self.profiles)
    }

    async fn read_retained_count_authority(
        &self,
        slot: &CountAccountSlot,
    ) -> Result<Box<RawValue>, Self::Error> {
        assert_eq!(
            slot.binding(),
            CountAccountSlot::from_configuration(&self.environment, &self.slot_revision).binding()
        );
        self.call("authority")?;
        to_raw_value(&self.authority).map_err(|_| "fixture decode refused")
    }

    async fn read_effect_counts(&self) -> Result<CaptureBaselineEffectCounts, Self::Error> {
        self.read("effects", &self.effects)
    }

    fn now_unix_ms(&self) -> i64 {
        self.call("clock").expect("fixture clock does not fail");
        let reads = self.clock_reads.get();
        self.clock_reads.set(reads + 1);
        self.now_ms + if self.fixed_clock { 0 } else { reads }
    }
}

fn ready<F: Future>(f: F) -> F::Output {
    match std::pin::pin!(f)
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(out) => out,
        Poll::Pending => panic!("local fixture unexpectedly suspended"),
    }
}

fn compose(mut fixture: Fixture, slot: &CountAccountSlot) -> Value {
    let fallback = json!({});
    let row = fixture.row.as_ref().unwrap_or(&fallback);
    fixture.journal.get_mut().current.clone_from(&fixture.row);
    // Inherited read checks know the owned scope from the test store, not the
    // deliberately bogus obsolete scope hint in the input.
    fixture.scope_record_id = row["scopeRecordId"].as_str().unwrap_or_default().to_owned();
    let result = ready(execute_count_capture_baseline(
        &fixture,
        slot,
        &fixture.account_revision,
        row["runId"].as_str().unwrap_or_default(),
        row["ownerHash"].as_str().unwrap_or_default(),
        &fixture.request_id,
    ));
    let recovery_label = |recovery| match recovery {
        CaptureBaselineRecovery::Stopped => "stopped",
        CaptureBaselineRecovery::StopFailed(CountCaptureJournalError::Failed(_)) => {
            "no-longer-owned"
        }
        CaptureBaselineRecovery::NeedsReconciliation => "needs-reconciliation",
        _ => "unexpected",
    };
    let (result, recovery) = match result {
        Ok(baseline) => (json!({"kind":"accepted","baseline":baseline}), None),
        Err(ExecuteCaptureBaselineError::InvalidConfiguration) => (json!({"kind":"refused"}), None),
        Err(ExecuteCaptureBaselineError::Read { recovery, .. }) => {
            (json!({"kind":"refused"}), Some(recovery_label(recovery)))
        }
        Err(ExecuteCaptureBaselineError::Begin(CountCaptureJournalError::Commit(_))) => {
            (json!({"kind":"begin-ambiguous"}), None)
        }
        Err(ExecuteCaptureBaselineError::Finish { recovery, .. }) => (
            json!({"kind":"finish-failed"}),
            Some(recovery_label(recovery)),
        ),
        Err(error) => panic!("unexpected composition error: {error:?}"),
    };
    let journal = fixture.journal.into_inner();
    assert!(!journal.locked);
    json!({
        "result": result, "calls": fixture.calls.into_inner(), "writes": journal.writes,
        "transactionSizes": journal.transaction_sizes, "rolledBack": journal.rolled_back,
        "recovery": recovery,
    })
}

fn command(mut fixture: Fixture, slot: &CountAccountSlot) -> Value {
    fixture.fixed_clock = true;
    // The comparison fixture supplies the incumbent-generated identities and
    // authority, not its persisted state. Native admission must write it.
    let issued = fixture.row.take().expect("missing host fixture input");
    let authority = to_raw_value(&issued["authority"]).unwrap();
    let admission = CountCaptureAdmission {
        run_id: issued["runId"].as_str().unwrap(),
        owner_hash: issued["ownerHash"].as_str().unwrap(),
        scope_record_id: issued["scopeRecordId"].as_str().unwrap(),
        authority: &authority,
        authority_checked_at_ms: fixture.now_ms,
    };
    fixture.scope_record_id = admission.scope_record_id.to_owned();
    let result = match ready(run_count_capture_baseline(
        &fixture,
        slot,
        &fixture.account_revision,
        &admission,
        &fixture.request_id,
    )) {
        Ok(response) => json!({"kind":"accepted","response":response}),
        Err(CaptureBaselineCommandError::InvalidConfiguration) => {
            json!({"kind":"invalid-configuration"})
        }
        Err(CaptureBaselineCommandError::Admission(CountCaptureJournalError::Commit(_))) => {
            json!({"kind":"admission-commit-unknown"})
        }
        Err(CaptureBaselineCommandError::Admission(CountCaptureJournalError::Failed(_))) => {
            json!({"kind":"admission-refused"})
        }
        Err(CaptureBaselineCommandError::Baseline(ExecuteCaptureBaselineError::Read {
            recovery: CaptureBaselineRecovery::Stopped,
            ..
        })) => json!({"kind":"baseline-refused-stopped"}),
        Err(CaptureBaselineCommandError::ReadBack(_)) => json!({"kind":"readback-storage"}),
        Err(CaptureBaselineCommandError::UnusableReadBack) => json!({"kind":"readback-unusable"}),
        Err(error) => panic!("unexpected command error: {error:?}"),
    };
    let journal = fixture.journal.into_inner();
    assert!(!journal.locked);
    json!({
        "result":result,"writes":journal.writes,"transactionSizes":journal.transaction_sizes,
        "rolledBack":journal.rolled_back,"calls":fixture.calls.into_inner(),
    })
}

fn notice(mut fixture: Fixture, slot: &CountAccountSlot) -> Value {
    fixture.fixed_clock = true;
    let seed = fixture.row.take().expect("missing notice seed");
    let owner = seed["ownerHash"].as_str().unwrap().to_owned();
    fixture.journal.get_mut().current = Some(seed);
    let result = match ready(run_count_capture_initial_notice(
        &fixture,
        slot,
        &fixture.account_revision,
        &owner,
    )) {
        Ok(response) => json!({"kind":"accepted","response":response}),
        Err(CaptureNoticeCommandError::Refused) => json!({"kind":"refused"}),
        Err(CaptureNoticeCommandError::ReadOwner(_)) => json!({"kind":"owner-read-storage"}),
        Err(CaptureNoticeCommandError::OpenJournal(_)) => json!({"kind":"open-storage"}),
        Err(CaptureNoticeCommandError::Record(CountCaptureJournalError::Commit(_))) => {
            json!({"kind":"commit-unknown"})
        }
        Err(CaptureNoticeCommandError::Record(CountCaptureJournalError::Failed(_))) => {
            json!({"kind":"record-refused"})
        }
        Err(CaptureNoticeCommandError::ReadBack(_)) => json!({"kind":"readback-storage"}),
        Err(CaptureNoticeCommandError::UnusableReadBack) => json!({"kind":"readback-unusable"}),
        Err(error) => panic!("unexpected notice command error: {error:?}"),
    };
    let journal = fixture.journal.into_inner();
    assert!(!journal.locked);
    json!({
        "result":result,"writes":journal.writes,"transactionSizes":journal.transaction_sizes,
        "rolledBack":journal.rolled_back,"calls":fixture.calls.into_inner(),
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    stdin().take(128 * 1024).read_to_string(&mut input)?;
    let f: Fixture = serde_json::from_str(&input)?;
    let slot = CountAccountSlot::from_configuration(&f.environment, &f.slot_revision);
    if std::env::args().nth(1).as_deref() == Some("--compose") {
        println!("{}", compose(f, &slot));
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--command") {
        println!("{}", command(f, &slot));
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--notice") {
        println!("{}", notice(f, &slot));
        return Ok(());
    }
    let result = match ready(read_count_capture_baseline(
        &f,
        &slot,
        &f.scope_record_id,
        &f.account_revision,
    )) {
        Ok(baseline) => json!({"kind": "accepted", "baseline": baseline}),
        Err(CaptureBaselineReadError::Refused) => json!({"kind": "refused"}),
        Err(CaptureBaselineReadError::Storage(_)) => json!({"kind": "storage"}),
    };
    println!(
        "{}",
        json!({"result": result, "calls": f.calls.into_inner()})
    );
    Ok(())
}
