//! Owned staging capture acquisition. No concrete host transport is installed.

use std::future::Future;

use serde_json::value::RawValue;

use crate::{
    CaptureBaselineReads, CaptureQuoteReadbackError, CaptureQuoteReadbackRuntime, CountAccountSlot,
    CountAcquireError, CountAcquisitionMode, CountAcquisitionPorts, CountAcquisitionRequest,
    CountAttemptFailure, CountCaptureCategory, CountCaptureChange, CountCaptureJournalError,
    CountCaptureJournalFailure, CountCaptureJournalResult, CountCapturePhase,
    CountCapturePossibleSend, CountCaptureRequestBinding, CountDebitBinding, CountPageResponse,
    CountQuoteContext, CountSelectionReads, QuoteOwner, ScrydexCountKind, ScrydexCountRequest,
    acquisition_attempt::CountAttemptTransport,
    acquisition_execution::acquire_count_quote_with_transport,
    begin_count_capture_phase,
    capture_journal::stop_owned_capture_local,
    capture_quote_command::{
        match_current_quote, read_active_owned_capture, require_unchanged_capture_roster,
    },
    change_count_capture,
};

pub struct CaptureAcquisitionInput<'a> {
    // Supplied by the admitted staging session, not the browser.
    pub owner_hash: &'a str,
    pub quote_owner: &'a QuoteOwner,
    // A fresh server-generated request ID, not a client idempotency key.
    pub request_id: &'a str,
    pub quote_id: &'a str,
    pub fingerprint: &'a str,
}

pub struct CapturedCountPage {
    pub status: u16,
    pub redirected: bool,
    /// The host can observe a status even if reading its body fails.
    pub page: Result<CountPageResponse, CountAttemptFailure>,
}

pub trait CaptureAcquisitionRuntime: CaptureQuoteReadbackRuntime + CountAcquisitionPorts {
    /// One classified page-one GET to the admitted target. Force manual
    /// redirect handling and no retries. Ordinary transport is not a fallback.
    fn send_captured_once(
        &mut self,
        capture: &CountCaptureRequestBinding<'_>,
        count: &CountDebitBinding<'_>,
        debit_id: &str,
        request: &ScrydexCountRequest,
    ) -> impl Future<Output = Result<CapturedCountPage, CountAttemptFailure>>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureAcquisitionStage {
    Begin,
    Approve,
    Debit,
    Settle,
    Retain,
    Finish,
    Stop,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureAcquisitionJournalError<E> {
    Open(E),
    Write(CountCaptureJournalError<E>),
    UnexpectedResult,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureAcquisitionCommandError<Journal, Ledger, Resolve> {
    Read(CaptureQuoteReadbackError<Journal>),
    Journal(
        CaptureAcquisitionStage,
        CaptureAcquisitionJournalError<Journal>,
    ),
    Engine(CountAcquireError<Ledger, Resolve>),
}

type JournalError<R> = CaptureAcquisitionJournalError<<R as CaptureBaselineReads>::Error>;
type CommandError<R> = CaptureAcquisitionCommandError<
    <R as CaptureBaselineReads>::Error,
    <R as CountQuoteContext>::LedgerError,
    <R as CountSelectionReads>::ResolveError,
>;

/// Drive an admitted request through completion even if its caller disconnects.
/// A success body is returned only after retention and phase finish commit.
pub async fn run_count_capture_acquisition<R: CaptureAcquisitionRuntime>(
    runtime: &mut R,
    slot: &CountAccountSlot,
    account_revision: &str,
    input: CaptureAcquisitionInput<'_>,
) -> Result<Box<RawValue>, CommandError<R>> {
    use CaptureAcquisitionCommandError::{Engine, Journal, Read};
    use CaptureAcquisitionJournalError::{Open, Write};
    use CaptureAcquisitionStage::{Approve, Begin, Finish, Retain, Stop};
    use CountCaptureJournalResult::{Finished, Recorded};

    let (run_id, snapshot) =
        read_active_owned_capture(runtime, slot, account_revision, input.owner_hash)
            .await
            .map_err(Read)?;
    let binding = CountCaptureRequestBinding {
        run_id: &run_id,
        owner_hash: input.owner_hash,
        request_id: input.request_id,
        phase: CountCapturePhase::Acquisition,
    };
    let tx = runtime
        .journal_transaction()
        .await
        .map_err(|e| Journal(Begin, Open(e)))?;
    begin_count_capture_phase(tx, slot, &binding)
        .await
        .map_err(|e| Journal(Begin, Write(e)))?;

    let outcome = async {
        require_unchanged_capture_roster(runtime, slot, account_revision, &snapshot)
            .await
            .map_err(Read)?;
        match_current_quote(
            runtime,
            slot,
            account_revision,
            input.owner_hash,
            input.quote_owner,
            &run_id,
            &snapshot,
        )
        .await
        .map_err(Read)?;
        change(
            runtime,
            slot,
            &binding,
            CountCaptureChange::ApproveAcquisition {
                quote_id: input.quote_id,
                fingerprint: input.fingerprint,
            },
            Recorded,
        )
        .await
        .map_err(|e| Journal(Approve, e))?;

        let mut transport = CaptureTransport {
            slot,
            binding: &binding,
            failure: None,
        };
        // The capture journal enforces the bootstrap's period on every
        // possible send. Never substitute the ordinary staging period gate.
        let result = acquire_count_quote_with_transport(
            CountAcquisitionRequest {
                owner: input.quote_owner,
                quote_id: input.quote_id,
                request_fingerprint: input.fingerprint,
                mode: CountAcquisitionMode::Ordinary,
                period: None,
            },
            runtime,
            &mut transport,
        )
        .await;
        if let Some((stage, error)) = transport.failure {
            return Err(Journal(stage, error));
        }
        let result = result.map_err(Engine)?;
        change(
            runtime,
            slot,
            &binding,
            CountCaptureChange::RetainAcquisition(&result.response),
            Recorded,
        )
        .await
        .map_err(|e| Journal(Retain, e))?;
        change(
            runtime,
            slot,
            &binding,
            CountCaptureChange::Finish,
            Finished,
        )
        .await
        .map_err(|e| Journal(Finish, e))?;
        Ok(RawValue::from_string(r#"{"retained":true}"#.to_owned()).expect("fixed JSON"))
    }
    .await;

    // Never follow an ambiguous write or a locked refusal with another
    // journal mutation. Refusal already stopped the run or proved it unusable.
    if matches!(
        &outcome,
        Err(Read(_)
            | Engine(_)
            | Journal(
                _,
                Open(_)
                    | Write(CountCaptureJournalError::Failed(
                        CountCaptureJournalFailure::Storage(_)
                    ))
            ))
    ) {
        let tx = runtime
            .journal_transaction()
            .await
            .map_err(|e| Journal(Stop, Open(e)))?;
        stop_owned_capture_local(tx, slot, &run_id, input.owner_hash)
            .await
            .map_err(|e| Journal(Stop, Write(e)))?;
    }
    outcome
}

struct CaptureTransport<'a, E> {
    slot: &'a CountAccountSlot,
    binding: &'a CountCaptureRequestBinding<'a>,
    failure: Option<(CaptureAcquisitionStage, CaptureAcquisitionJournalError<E>)>,
}

impl<R: CaptureAcquisitionRuntime> CountAttemptTransport<R>
    for CaptureTransport<'_, <R as CaptureBaselineReads>::Error>
{
    async fn send(
        &mut self,
        runtime: &mut R,
        debit: &CountDebitBinding<'_>,
        debit_id: &str,
        request: &ScrydexCountRequest,
    ) -> Result<CountPageResponse, CountAttemptFailure> {
        use CaptureAcquisitionJournalError::{Open, UnexpectedResult, Write};
        use CaptureAcquisitionStage::{Debit, Settle};
        use CountAttemptFailure::{Definitive, Uncertain};
        let category = match request.kind() {
            ScrydexCountKind::OnePieceCards => CountCaptureCategory::Cards,
            ScrydexCountKind::OnePieceSealed => CountCaptureCategory::Sealed,
            ScrydexCountKind::LorcanaCards => return Err(Definitive),
        };
        let fingerprint = request.fingerprint().map_err(|_| Definitive)?;
        let claim = async {
            let tx = runtime.journal_transaction().await.map_err(Open)?;
            match change_count_capture(
                tx,
                self.slot,
                self.binding,
                CountCaptureChange::Debit(CountCapturePossibleSend {
                    category,
                    usage: None,
                    request_fingerprint: &fingerprint,
                }),
            )
            .await
            .map_err(Write)?
            {
                CountCaptureJournalResult::Debited(sequence) => Ok(sequence),
                _ => Err(UnexpectedResult),
            }
        }
        .await;
        let sequence = match claim {
            Ok(sequence) => sequence,
            Err(error) => {
                self.failure = Some((Debit, error));
                return Err(Definitive); // The capture transport was never invoked.
            }
        };
        let response = runtime
            .send_captured_once(self.binding, debit, debit_id, request)
            .await?;
        if response.redirected || !(200..=299).contains(&response.status) {
            return Err(Definitive);
        }
        if let Err(error) = change(
            runtime,
            self.slot,
            self.binding,
            CountCaptureChange::Result {
                sequence,
                status: response.status,
            },
            CountCaptureJournalResult::Recorded,
        )
        .await
        {
            self.failure = Some((Settle, error));
            return Err(Uncertain);
        }
        response.page
    }
}

async fn change<R: CaptureAcquisitionRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    binding: &CountCaptureRequestBinding<'_>,
    change: CountCaptureChange<'_>,
    expected: CountCaptureJournalResult,
) -> Result<(), JournalError<R>> {
    use CaptureAcquisitionJournalError::{Open, UnexpectedResult, Write};
    let tx = runtime.journal_transaction().await.map_err(Open)?;
    match change_count_capture(tx, slot, binding, change)
        .await
        .map_err(Write)?
    {
        actual if actual == expected => Ok(()),
        _ => Err(UnexpectedResult),
    }
}
