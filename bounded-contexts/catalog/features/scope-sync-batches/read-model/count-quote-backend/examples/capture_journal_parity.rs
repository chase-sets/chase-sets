//! Disposable proof only. The parent owns a marked test database and executes
//! only exact, independently admitted statements. This process has no client.

use std::{
    cell::RefCell,
    future::{Future, ready as resolved},
    io::{self, BufRead, BufReader, Read, Write},
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

const LIMIT: u64 = 512 * 1024;

fn invalid() -> io::Error {
    io::Error::other("invalid Catalog capture parity frame")
}

fn receive<T: DeserializeOwned>(input: &mut impl BufRead) -> io::Result<T> {
    let mut bytes = Vec::new();
    input.take(LIMIT + 1).read_until(b'\n', &mut bytes)?;
    if bytes.len() as u64 > LIMIT || !bytes.ends_with(b"\n") {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

fn send(frame: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &frame).map_err(|_| invalid())?;
    writeln!(out)?;
    out.flush()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    run_id: String,
    owner_hash: String,
    request_id: String,
    phase: CountCapturePhase,
    now_ms: i64,
    action: Action,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Debit {
        fingerprint: String,
    },
    Result {
        sequence: u8,
        status: u16,
    },
    Finish,
    Stop,
    Seal {
        dispatch_id: String,
        runner_run_id: String,
        runner_run_attempt: u16,
    },
    Retain {
        snapshot: Value,
        receipt: Value,
    },
    Complete {
        body: Value,
    },
    Baseline,
    BaselineCommand {
        scope_record_id: String,
        authority: Value,
    },
    InitialNotice,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ReplyKind {
    Ack,
    Row,
    Error,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    kind: ReplyKind,
    #[serde(default, deserialize_with = "present_raw")]
    payload: Option<Box<RawValue>>,
}

fn present_raw<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Box<RawValue>>, D::Error> {
    // A row reply must carry a payload field, even for a missing row.
    Box::<RawValue>::deserialize(d).map(Some)
}

struct WireTransaction {
    input: BufReader<io::Stdin>,
    now_ms: i64,
}

impl WireTransaction {
    fn exchange(&mut self, frame: Value) -> io::Result<Reply> {
        send(frame)?;
        receive(&mut self.input)
    }

    fn ack(&mut self, frame: Value) -> io::Result<()> {
        match self.exchange(frame)? {
            Reply {
                kind: ReplyKind::Ack,
                payload: None,
            } => Ok(()),
            _ => Err(invalid()),
        }
    }

    fn row(&mut self, frame: Value) -> io::Result<Option<Box<RawValue>>> {
        match self.exchange(frame)? {
            Reply {
                kind: ReplyKind::Row,
                payload: Some(payload),
            } => Ok((payload.get() != "null").then_some(payload)),
            _ => Err(invalid()),
        }
    }
}

impl CountCaptureJournalTransaction<io::Error> for WireTransaction {
    async fn lock_capture_journal(&mut self) -> io::Result<()> {
        self.ack(json!({"kind":"lock","sql":CAPTURE_JOURNAL_LOCK_SQL,"params":[CAPTURE_JOURNAL_LOCK_KEY]}))
    }

    async fn read_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> io::Result<Option<Box<RawValue>>> {
        self.row(json!({"kind":"read","sql":CAPTURE_JOURNAL_LATEST_SQL,"params":key.bindings()}))
    }

    async fn append_capture(&mut self, event: CountCaptureAppend<'_>) -> io::Result<()> {
        self.ack(
            json!({"kind":"append","sql":CAPTURE_JOURNAL_APPEND_SQL,"params":event.bindings()}),
        )
    }

    fn now_unix_ms(&self) -> i64 {
        self.now_ms
    }

    async fn commit(mut self) -> io::Result<()> {
        self.ack(json!({"kind":"commit"}))
    }

    async fn rollback(mut self) -> io::Result<()> {
        self.ack(json!({"kind":"rollback"}))
    }
}

impl CountCaptureSealTransaction<io::Error> for WireTransaction {
    async fn read_latest_owned_capture(
        &mut self,
        key: CountCaptureOwnerKey<'_>,
    ) -> io::Result<Option<Box<RawValue>>> {
        self.row(
            json!({"kind":"read-owner","sql":CAPTURE_JOURNAL_OWNER_LATEST_SQL,"params":key.bindings()}),
        )
    }
}

// Reads get the same pipe as the lazy journal opener. No client or database
// context is available inside the process, even for the unlocked evidence reads.
struct WireCompletionReads<'a>(&'a RefCell<Option<WireTransaction>>);

impl WireCompletionReads<'_> {
    fn row(&self, frame: Value) -> io::Result<Option<Box<RawValue>>> {
        self.0.borrow_mut().as_mut().ok_or_else(invalid)?.row(frame)
    }

    fn parse<T: DeserializeOwned>(&self, frame: Value) -> io::Result<Option<T>> {
        self.row(frame)?
            .map(|row| serde_json::from_str(row.get()).map_err(|_| invalid()))
            .transpose()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EffectsRow {
    batches: String,
    reservations: String,
    jobs: String,
    enqueues: String,
    imports: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TotalsRow {
    debits: String,
    reserved: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AllocationWireRow {
    quote_id: Option<String>,
    payload: Box<RawValue>,
    converted: String,
    recorded_at: String,
    ended_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcquisitionRow {
    debit_id: String,
    recorded_at_ms: Option<i64>,
    count_kind: String,
    result: Option<Box<RawValue>>,
}

impl CaptureCompletionReads for WireCompletionReads<'_> {
    fn sealed_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> impl Future<Output = io::Result<Option<Box<RawValue>>>> + Send {
        resolved(self.row(
            json!({"kind":"snapshot","sql":CAPTURE_JOURNAL_LATEST_SQL,"params":key.bindings()}),
        ))
    }

    fn completion_effects(
        &mut self,
    ) -> impl Future<Output = io::Result<Option<CaptureCompletionEffectsRow>>> + Send {
        resolved(
            self.parse::<EffectsRow>(json!({
                "kind":"effects", "sql":CAPTURE_COMPLETION_EFFECTS_SQL, "params":[]
            }))
            .map(|row| {
                row.map(|r| CaptureCompletionEffectsRow {
                    batches: r.batches,
                    reservations: r.reservations,
                    jobs: r.jobs,
                    enqueues: r.enqueues,
                    imports: r.imports,
                })
            }),
        )
    }
}

impl CaptureEvidenceReads for WireCompletionReads<'_> {
    type Error = io::Error;

    fn usage_snapshot(
        &mut self,
        query: CaptureUsageSnapshotQuery<'_>,
    ) -> impl Future<Output = io::Result<Option<Box<RawValue>>>> + Send {
        resolved(self.row(
            json!({"kind":"usage","sql":CAPTURE_USAGE_SNAPSHOT_SQL,"params":[query.binding()]}),
        ))
    }

    fn usage_totals(
        &mut self,
        query: CaptureUsageTotalsQuery<'_>,
    ) -> impl Future<Output = io::Result<Option<CaptureUsageTotals>>> + Send {
        let (slot, since) = query.bindings();
        resolved(
            self.parse::<TotalsRow>(json!({
                "kind":"totals", "sql":CAPTURE_USAGE_TOTALS_SQL, "params":[slot,since]
            }))
            .map(|row| {
                row.map(|r| CaptureUsageTotals {
                    debits: r.debits,
                    reserved: r.reserved,
                })
            }),
        )
    }

    fn acquisitions(
        &mut self,
        query: CaptureAcquisitionEvidenceQuery<'_>,
    ) -> impl Future<Output = io::Result<Vec<CaptureAcquisitionRow>>> + Send {
        let rows = self.parse::<Vec<AcquisitionRow>>(json!({
            "kind":"acquisitions", "sql":CAPTURE_ACQUISITION_EVIDENCE_SQL, "params":query.bindings()
        }));
        resolved(
            rows.and_then(|value| value.ok_or_else(invalid))
                .map(|rows| {
                    rows.into_iter()
                        .map(|r| CaptureAcquisitionRow {
                            debit_id: r.debit_id,
                            recorded_at_ms: r.recorded_at_ms,
                            count_kind: r.count_kind,
                            result: r.result,
                        })
                        .collect()
                }),
        )
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageAuthorityWireRow {
    payload: Box<RawValue>,
    folded_through: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageHistoryWireRow {
    history_position: String,
    payload: Box<RawValue>,
    recorded_at: String,
}

impl UsageAuthorityReads<io::Error> for WireCompletionReads<'_> {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> io::Result<Option<UsageAuthorityRow>> {
        let row = self.parse::<UsageAuthorityWireRow>(json!({
            "kind":"baseline-usage","sql":USAGE_AUTHORITY_SQL,"params":query.bindings()
        }))?;
        Ok(row.map(|row| UsageAuthorityRow {
            payload: row.payload,
            folded_through: row.folded_through,
        }))
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> io::Result<Vec<UsageHistoryRow>> {
        let rows = self.parse::<Vec<UsageHistoryWireRow>>(json!({
            "kind":"baseline-usage-history","sql":USAGE_HISTORY_SQL,"params":query.bindings()
        }))?;
        Ok(rows
            .ok_or_else(invalid)?
            .into_iter()
            .map(|row| UsageHistoryRow {
                history_position: row.history_position,
                payload: row.payload,
                recorded_at: row.recorded_at,
            })
            .collect())
    }
}

impl CountUsageReads<io::Error> for WireCompletionReads<'_> {
    fn retained_usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> impl Future<Output = io::Result<Option<UsageTotals>>> + Send {
        let row = self.parse::<TotalsRow>(json!({
            "kind":"baseline-totals","sql":USAGE_TOTALS_SQL,"params":query.bindings()
        }));
        resolved(row.and_then(|row| {
            row.map(|row| {
                Ok(UsageTotals {
                    debits: row.debits.parse().map_err(|_| invalid())?,
                    reserved: row.reserved.parse().map_err(|_| invalid())?,
                })
            })
            .transpose()
        }))
    }

    fn retained_recent_allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> impl Future<Output = io::Result<Vec<AllocationRow>>> + Send {
        let rows = self.parse::<Vec<AllocationWireRow>>(json!({
            "kind":"baseline-allocations","sql":PREPARATION_ALLOCATIONS_SQL,"params":query.bindings()
        }));
        resolved(rows.and_then(|rows| {
            rows.ok_or_else(invalid)?
                .into_iter()
                .map(|row| {
                    Ok(AllocationRow {
                        quote_id: row.quote_id,
                        payload: row.payload,
                        converted: row.converted.parse().map_err(|_| invalid())?,
                        recorded_at: row.recorded_at,
                        ended_at: row.ended_at,
                    })
                })
                .collect()
        }))
    }
}

struct WireBaseline {
    wire: RefCell<Option<WireTransaction>>,
    now_ms: i64,
}

struct BaselineLease<'a> {
    parent: &'a WireBaseline,
    tx: WireTransaction,
}

impl CaptureBaselineReads for WireBaseline {
    type Error = io::Error;

    async fn read_scope(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> io::Result<Vec<CaptureBaselineScopeRow>> {
        WireCompletionReads(&self.wire)
            .parse(json!({
                "kind":"baseline-scope","sql":CAPTURE_BASELINE_SCOPE_SQL,"params":[scope.binding()]
            }))?
            .ok_or_else(invalid)
    }

    async fn read_accepted_mappings(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> io::Result<Vec<CaptureBaselineMappingRow>> {
        WireCompletionReads(&self.wire).parse(json!({
            "kind":"baseline-mappings","sql":CAPTURE_BASELINE_MAPPINGS_SQL,"params":[scope.binding()]
        }))?.ok_or_else(invalid)
    }

    async fn read_scrydex_profile_versions(&self) -> io::Result<Vec<CaptureBaselineProfileRow>> {
        WireCompletionReads(&self.wire)
            .parse::<Vec<StoredBaselineProfile>>(json!({
                "kind":"baseline-profiles","sql":CAPTURE_BASELINE_PROFILES_SQL,"params":["scrydex"]
            }))?
            .ok_or_else(invalid)?
            .into_iter()
            .map(|row| row.into_scrydex_version().ok_or_else(invalid))
            .collect()
    }

    async fn read_retained_count_authority(
        &self,
        slot: &CountAccountSlot,
    ) -> io::Result<Box<RawValue>> {
        let authority =
            read_retained_count_authority(&mut WireCompletionReads(&self.wire), slot, || {
                self.now_ms
            })
            .await
            .map_err(|_| invalid())?;
        to_raw_value(&authority).map_err(|_| invalid())
    }

    async fn read_effect_counts(&self) -> io::Result<CaptureBaselineEffectCounts> {
        let row: EffectsRow = WireCompletionReads(&self.wire)
            .parse(json!({
                "kind":"baseline-effects","sql":CAPTURE_BASELINE_EFFECTS_SQL,"params":[]
            }))?
            .ok_or_else(invalid)?;
        let number = |text: String| text.parse().map_err(|_| invalid());
        Ok(CaptureBaselineEffectCounts {
            batches: number(row.batches)?,
            reservations: number(row.reservations)?,
            jobs: number(row.jobs)?,
            enqueues: number(row.enqueues)?,
            imports: number(row.imports)?,
        })
    }

    fn now_unix_ms(&self) -> i64 {
        self.now_ms
    }
}

impl CaptureBaselineRuntime for WireBaseline {
    type Journal<'a> = BaselineLease<'a>;

    async fn journal_transaction(&self) -> io::Result<Self::Journal<'_>> {
        let mut tx = self.wire.borrow_mut().take().ok_or_else(invalid)?;
        tx.ack(json!({"kind":"baseline-begin"}))?;
        Ok(BaselineLease { parent: self, tx })
    }
}

impl CaptureBaselineCommandRuntime for WireBaseline {
    type Admission<'a> = BaselineLease<'a>;

    async fn admission_transaction(&self) -> io::Result<Self::Admission<'_>> {
        let mut tx = self.wire.borrow_mut().take().ok_or_else(invalid)?;
        tx.ack(json!({"kind":"admission-begin"}))?;
        Ok(BaselineLease { parent: self, tx })
    }

    async fn read_committed_baseline_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> io::Result<Option<Box<RawValue>>> {
        WireCompletionReads(&self.wire).row(json!({
            "kind":"baseline-readback","sql":CAPTURE_JOURNAL_LATEST_SQL,"params":key.bindings()
        }))
    }
}

impl CaptureNoticeRuntime for WireBaseline {
    type Error = io::Error;
    type Journal<'a> = BaselineLease<'a>;

    async fn read_owned_runs(
        &self,
        key: CountCaptureOwnerKey<'_>,
    ) -> io::Result<Vec<Box<RawValue>>> {
        let rows = WireCompletionReads(&self.wire)
            .row(json!({"kind":"notice-owner","sql":CAPTURE_JOURNAL_OWNED_RUNS_SQL,"params":key.bindings()}))?
            .ok_or_else(invalid)?;
        serde_json::from_str(rows.get()).map_err(|_| invalid())
    }

    fn now_unix_ms(&self) -> i64 {
        self.now_ms
    }

    async fn notice_transaction(&self) -> io::Result<Self::Journal<'_>> {
        let mut tx = self.wire.borrow_mut().take().ok_or_else(invalid)?;
        tx.ack(json!({"kind":"notice-begin"}))?;
        Ok(BaselineLease { parent: self, tx })
    }

    async fn read_committed_notice_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> io::Result<Option<Box<RawValue>>> {
        WireCompletionReads(&self.wire).row(json!({
            "kind":"notice-readback","sql":CAPTURE_JOURNAL_LATEST_SQL,"params":key.bindings()
        }))
    }
}

impl CountCaptureAdmissionTransaction<io::Error> for BaselineLease<'_> {
    async fn read_latest_capture_runs(&mut self) -> io::Result<Vec<Box<RawValue>>> {
        let rows = self
            .tx
            .row(
                json!({"kind":"admission-latest","sql":CAPTURE_JOURNAL_ALL_LATEST_SQL,"params":[]}),
            )?
            .ok_or_else(invalid)?;
        serde_json::from_str(rows.get()).map_err(|_| invalid())
    }
}

impl CountCaptureJournalTransaction<io::Error> for BaselineLease<'_> {
    async fn lock_capture_journal(&mut self) -> io::Result<()> {
        self.tx.lock_capture_journal().await
    }

    async fn read_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> io::Result<Option<Box<RawValue>>> {
        self.tx.read_capture(key).await
    }

    async fn append_capture(&mut self, event: CountCaptureAppend<'_>) -> io::Result<()> {
        self.tx.append_capture(event).await
    }

    fn now_unix_ms(&self) -> i64 {
        self.tx.now_ms
    }

    async fn commit(mut self) -> io::Result<()> {
        self.tx.ack(json!({"kind":"commit"}))?;
        self.parent.wire.replace(Some(self.tx));
        Ok(())
    }

    async fn rollback(mut self) -> io::Result<()> {
        self.tx.ack(json!({"kind":"rollback"}))?;
        self.parent.wire.replace(Some(self.tx));
        Ok(())
    }
}

fn ready<T>(future: impl Future<Output = T>) -> io::Result<T> {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => Ok(result),
        Poll::Pending => Err(invalid()),
    }
}

fn report<T>(
    result: Result<T, CountCaptureJournalError<io::Error>>,
    success: impl FnOnce(T) -> Value,
) -> io::Result<()> {
    use CountCaptureJournalError::{Commit, Failed, Rollback};
    use CountCaptureJournalFailure::{Refused, Storage};
    send(match result {
        Ok(value) => success(value),
        Err(Failed(Refused)) => json!({"kind":"done","result":"refused"}),
        Err(Failed(Storage(_))) => json!({"kind":"done","result":"storage"}),
        Err(Commit(_)) => json!({"kind":"done","result":"commit"}),
        Err(Rollback { .. }) => json!({"kind":"done","result":"rollback"}),
    })
}

fn main() -> io::Result<()> {
    let mut input = BufReader::new(io::stdin());
    let request: Request = receive(&mut input)?;
    let tx = WireTransaction {
        input,
        now_ms: request.now_ms,
    };
    let slot = CountAccountSlot::from_configuration("staging", "fixture");
    let binding = CountCaptureRequestBinding {
        run_id: &request.run_id,
        owner_hash: &request.owner_hash,
        request_id: &request.request_id,
        phase: request.phase,
    };
    let change = match &request.action {
        Action::InitialNotice => {
            if request.phase != CountCapturePhase::Baseline {
                return Err(invalid());
            }
            let runtime = WireBaseline {
                wire: RefCell::new(Some(tx)),
                now_ms: request.now_ms,
            };
            let response = ready(run_count_capture_initial_notice(
                &runtime,
                &slot,
                "fixture",
                &request.owner_hash,
            ))?
            .map_err(|_| invalid())?;
            return send(json!({"kind":"done","result":"initial-notice","response":response}));
        }
        Action::BaselineCommand {
            scope_record_id,
            authority,
        } => {
            if request.phase != CountCapturePhase::Baseline {
                return Err(invalid());
            }
            let authority = to_raw_value(authority).map_err(|_| invalid())?;
            let command = CountCaptureAdmission {
                run_id: &request.run_id,
                owner_hash: &request.owner_hash,
                scope_record_id,
                authority: &authority,
                authority_checked_at_ms: request.now_ms,
            };
            let response = ready(run_count_capture_baseline(
                &WireBaseline {
                    wire: RefCell::new(Some(tx)),
                    now_ms: request.now_ms,
                },
                &slot,
                "fixture",
                &command,
                &request.request_id,
            ))?
            .map_err(|_| invalid())?;
            return send(json!({"kind":"done","result":"baseline-command","response":response}));
        }
        Action::Baseline => {
            use CaptureBaselineRecovery::Stopped;
            use ExecuteCaptureBaselineError::{Begin, Finish, Read};
            if request.phase != CountCapturePhase::Baseline {
                return Err(invalid());
            }
            return match ready(execute_count_capture_baseline(
                &WireBaseline {
                    wire: RefCell::new(Some(tx)),
                    now_ms: request.now_ms,
                },
                &slot,
                "fixture",
                &request.run_id,
                &request.owner_hash,
                &request.request_id,
            ))? {
                Ok(baseline) => {
                    send(json!({"kind":"done","result":"baseline","baseline":baseline}))
                }
                Err(Read {
                    recovery: Stopped, ..
                }) => send(json!({"kind":"done","result":"refused"})),
                Err(Finish {
                    recovery: Stopped, ..
                }) => send(json!({"kind":"done","result":"storage"})),
                Err(Begin(error)) => report(Err::<(), _>(error), |_| unreachable!()),
                Err(_) => Err(invalid()),
            };
        }
        Action::Debit { fingerprint } => CountCaptureChange::Debit(CountCapturePossibleSend {
            category: CountCaptureCategory::Usage,
            usage: Some(CountCaptureSendUsage {
                purpose: CountCapturePurpose::Bootstrap,
                unit_key: None,
            }),
            request_fingerprint: fingerprint,
        }),
        Action::Result { sequence, status } => CountCaptureChange::Result {
            sequence: *sequence,
            status: *status,
        },
        Action::Finish => CountCaptureChange::Finish,
        Action::Stop => CountCaptureChange::Stop,
        Action::Seal {
            dispatch_id,
            runner_run_id,
            runner_run_attempt,
        } => {
            let seal = CountCaptureSealRequest {
                dispatch_id,
                runner_run_id,
                runner_run_attempt: *runner_run_attempt,
            };
            return report(
                ready(seal_count_capture(tx, &slot, &request.owner_hash, &seal))?,
                |_| json!({"kind":"done","result":"sealed"}),
            );
        }
        Action::Retain { snapshot, receipt } => {
            let snapshot = to_raw_value(snapshot).map_err(|_| invalid())?;
            let receipt = to_raw_value(receipt).map_err(|_| invalid())?;
            let sealed = CountCaptureSealedRun::from_snapshot(
                &snapshot,
                &request.run_id,
                &request.owner_hash,
            )
            .ok_or_else(invalid)?;
            return report(
                ready(retain_count_capture_receipt(tx, &slot, &sealed, &receipt))?,
                |_| json!({"kind":"done","result":"retained"}),
            );
        }
        Action::Complete { body } => {
            use CountCaptureCompletionError::{BeginRetention, Refused, Retain, Snapshot};
            let body = to_raw_value(body).map_err(|_| invalid())?;
            let wire = RefCell::new(Some(tx));
            let mut reads = WireCompletionReads(&wire);
            let result = ready(complete_owned_count_capture(
                &mut reads,
                &slot,
                &request.owner_hash,
                &body,
                || request.now_ms,
                || async {
                    let mut tx = wire.borrow_mut().take().ok_or_else(invalid)?;
                    tx.ack(json!({"kind":"begin-retention"}))?;
                    Ok(tx)
                },
            ))?;
            return match result {
                Ok(receipt) => send(json!({"kind":"done","result":"complete","receipt":receipt})),
                Err(Refused) => send(json!({"kind":"done","result":"refused"})),
                Err(Snapshot(_) | BeginRetention(_)) => {
                    send(json!({"kind":"done","result":"storage"}))
                }
                Err(Retain(error)) => report(Err::<(), _>(error), |_| unreachable!()),
            };
        }
    };
    use CountCaptureJournalResult::{Debited, Finished, Recorded, Stopped};
    report(
        ready(change_count_capture(tx, &slot, &binding, change))?,
        |value| match value {
            Debited(sequence) => json!({"kind":"done","result":"debited","sequence":sequence}),
            Recorded => json!({"kind":"done","result":"recorded"}),
            Finished => json!({"kind":"done","result":"finished"}),
            Stopped => json!({"kind":"done","result":"stopped"}),
        },
    )
}
