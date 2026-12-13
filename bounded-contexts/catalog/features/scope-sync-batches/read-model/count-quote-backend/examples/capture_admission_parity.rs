//! Provider-free differential exemplar for journal admission and baseline.
use std::{
    future::Future,
    io::{self, Read},
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    run_id: String,
    owner_hash: String,
    scope_record_id: String,
    environment: String,
    authority: Box<RawValue>,
    now_ms: i64,
    rows: Vec<Box<RawValue>>,
    #[serde(default)]
    fail_append: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BaselineCase {
    run_id: String,
    owner_hash: String,
    request_id: String,
    phase: CountCapturePhase,
    environment: String,
    now_ms: i64,
    row: Box<RawValue>,
    action: String,
    baseline: Option<Box<RawValue>>,
    #[serde(default)]
    hide_read_back: bool,
}

#[derive(Default)]
struct Journal {
    calls: Vec<&'static str>,
    appended: Vec<Value>,
}

struct Tx<'a> {
    receipt: &'a mut Journal,
    rows: Vec<Box<RawValue>>,
    now_ms: i64,
    pending: Vec<Value>,
    fail_append: Option<usize>,
    hide_read_back: bool,
}

impl CountCaptureAdmissionTransaction<&'static str> for Tx<'_> {
    async fn read_latest_capture_runs(&mut self) -> Result<Vec<Box<RawValue>>, &'static str> {
        assert_eq!(self.receipt.calls.last(), Some(&"lock"));
        self.receipt.calls.push("latest");
        Ok(std::mem::take(&mut self.rows))
    }
}

impl CountCaptureJournalTransaction<&'static str> for Tx<'_> {
    async fn lock_capture_journal(&mut self) -> Result<(), &'static str> {
        assert!(self.receipt.calls.is_empty());
        self.receipt.calls.push("lock");
        Ok(())
    }

    async fn read_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> Result<Option<Box<RawValue>>, &'static str> {
        assert!(matches!(
            self.receipt.calls.last(),
            Some(&("lock" | "append"))
        ));
        self.receipt.calls.push("read");
        if !self.hide_read_back {
            if let Some(pending) = self.pending.last() {
                assert_eq!(pending["runId"], key.bindings()[0]);
                return Ok(Some(serde_json::value::to_raw_value(pending).unwrap()));
            }
        }
        assert_eq!(self.rows.len(), 1);
        let row = &self.rows[0];
        let parsed: Value = serde_json::from_str(row.get()).unwrap();
        assert_eq!(parsed["runId"], key.bindings()[0]);
        Ok(Some(row.to_owned()))
    }

    async fn append_capture(&mut self, event: CountCaptureAppend<'_>) -> Result<(), &'static str> {
        assert!(matches!(
            self.receipt.calls.last(),
            Some(&("latest" | "append" | "read"))
        ));
        let [run, owner, payload] = event.bindings();
        self.receipt.calls.push("append");
        if self.fail_append == Some(self.pending.len() + 1) {
            return Err("synthetic-append-refusal");
        }
        let payload: Value = serde_json::from_str(payload).unwrap();
        assert_eq!(payload["runId"], run);
        assert_eq!(payload["ownerHash"], owner);
        self.pending.push(payload);
        Ok(())
    }

    fn now_unix_ms(&self) -> i64 {
        self.now_ms
    }

    async fn commit(self) -> Result<(), &'static str> {
        self.receipt.calls.push("commit");
        self.receipt.appended = self.pending;
        Ok(())
    }

    async fn rollback(self) -> Result<(), &'static str> {
        self.receipt.calls.push("rollback");
        Ok(())
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synthetic journal suspended"),
    }
}

fn main() -> io::Result<()> {
    const LIMIT: u64 = 512 * 1024;
    let mut bytes = Vec::new();
    io::stdin().take(LIMIT + 1).read_to_end(&mut bytes)?;
    let invalid = || io::Error::other("invalid Catalog admission parity fixture");
    if bytes.len() as u64 > LIMIT {
        return Err(invalid());
    }
    if std::env::args().nth(1).as_deref() == Some("--baseline") {
        return baseline(&bytes);
    }
    let case: Case = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let slot = CountAccountSlot::from_configuration(&case.environment, "fixture");
    let mut journal = Journal::default();
    let tx = Tx {
        receipt: &mut journal,
        rows: case.rows,
        now_ms: case.now_ms,
        pending: Vec::new(),
        fail_append: case.fail_append,
        hide_read_back: false,
    };
    let input = CountCaptureAdmission {
        run_id: &case.run_id,
        owner_hash: &case.owner_hash,
        scope_record_id: &case.scope_record_id,
        authority: &case.authority,
        authority_checked_at_ms: case.now_ms,
    };
    use CountCaptureJournalError::Failed;
    use CountCaptureJournalFailure::{Refused, Storage};
    let result = match ready(admit_count_capture(tx, &slot, &input)) {
        Ok(value) => json!({"kind":"admitted","value":value}),
        Err(Failed(Refused)) => json!({"kind":"refused"}),
        Err(Failed(Storage("synthetic-append-refusal"))) => json!({"kind":"storage"}),
        _ => return Err(invalid()),
    };
    println!(
        "{}",
        json!({"result":result,"appended":journal.appended,"calls":journal.calls})
    );
    Ok(())
}

fn baseline(bytes: &[u8]) -> io::Result<()> {
    use CountCaptureJournalError::Failed;
    use CountCaptureJournalFailure::Refused;
    let invalid = || io::Error::other("invalid Catalog baseline parity fixture");
    let case: BaselineCase = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    let slot = CountAccountSlot::from_configuration(&case.environment, "fixture");
    let mut journal = Journal::default();
    let tx = Tx {
        receipt: &mut journal,
        rows: vec![case.row],
        now_ms: case.now_ms,
        pending: Vec::new(),
        fail_append: None,
        hide_read_back: case.hide_read_back,
    };
    let binding = CountCaptureRequestBinding {
        run_id: &case.run_id,
        owner_hash: &case.owner_hash,
        request_id: &case.request_id,
        phase: case.phase,
    };
    let result = match case.action.as_str() {
        "begin" => ready(begin_count_capture_phase(tx, &slot, &binding)).map(|()| Value::Null),
        "record" => {
            let baseline = case.baseline.as_deref().ok_or_else(invalid)?;
            ready(change_count_capture(
                tx,
                &slot,
                &binding,
                CountCaptureChange::RecordBaseline(baseline),
            ))
            .map(|_| Value::Null)
        }
        "finish" => ready(change_count_capture(
            tx,
            &slot,
            &binding,
            CountCaptureChange::Finish,
        ))
        .map(|_| Value::Null),
        "notice" => ready(record_count_capture_initial_notice(
            tx,
            &slot,
            binding.run_id,
            binding.owner_hash,
        ))
        .map(|notice| serde_json::from_str(notice.get()).unwrap()),
        _ => return Err(invalid()),
    };
    let result = match result {
        Ok(value) => json!({"kind":"accepted","value":value}),
        Err(Failed(Refused)) => json!({"kind":"refused"}),
        _ => return Err(invalid()),
    };
    println!(
        "{}",
        json!({"result":result,"appended":journal.appended,"calls":journal.calls})
    );
    Ok(())
}
