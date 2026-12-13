//! The owned staging preview and pre-confirm commands. Neither exposes
//! confirmation, reservation, import, or enqueue authority to the planner.

use std::future::Future;

use serde_json::{
    json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CaptureBaselineReads, CapturePlannerObservation, CapturePlannerReadMode,
    CaptureQuoteReadbackError, CaptureQuoteReadbackRuntime, CountAccountSlot, CountCaptureCategory,
    CountCaptureChange, CountCaptureJournalError, CountCaptureJournalFailure,
    CountCaptureJournalResult, CountCapturePhase, CountCapturePossibleSend, CountCapturePurpose,
    CountCaptureRequestBinding, CountCaptureSendUsage, CountCaptureUnit, begin_count_capture_phase,
    capture_count_planner_read,
    capture_journal::stop_owned_capture_local,
    capture_quote_command::{read_active_owned_capture, require_unchanged_capture_roster},
    capture_schema::{budget, envelope, id, object},
    change_count_capture, count_fingerprint,
    schema::{hex64, one_of, shape},
};

pub struct CapturePlannerCommandInput<'a> {
    /// Owner from the admitted staging Admin session and a fresh server UUID.
    pub owner_hash: &'a str,
    pub request_id: &'a str,
    pub selection: &'a RawValue,
    /// The capture route accepts a partial budget, null, or no budget.
    pub budget: Option<&'a RawValue>,
    pub mode: CapturePlannerReadMode<'a>,
}

pub struct CapturePlannerResolveInput<'a> {
    pub binding: &'a CountCaptureRequestBinding<'a>,
    pub selection: &'a RawValue,
    pub budget: &'a RawValue,
}

/// These are the planner's two usages of the same fixed endpoint. There is no
/// caller-selected wire target, request body or arbitrary provider action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CapturePlannerUsageRequest {
    Readiness,
    PlanImport(CountCaptureUnit),
}

impl CapturePlannerUsageRequest {
    pub const METHOD: &str = "GET";
    pub const PATH: &str = "account/v1/usage";

    fn usage(self) -> CountCaptureSendUsage {
        let (purpose, unit_key) = match self {
            Self::Readiness => (CountCapturePurpose::Readiness, None),
            Self::PlanImport(unit) => (CountCapturePurpose::PlanImport, Some(unit)),
        };
        CountCaptureSendUsage { purpose, unit_key }
    }
}

pub struct CapturedPlannerUsageResponse {
    pub status: u16,
    pub redirected: bool,
    /// None if the body was unreadable after receiving the status.
    pub body: Option<Box<RawValue>>,
}

pub trait CapturePlannerRuntime: CaptureQuoteReadbackRuntime {
    /// The admitted account's fixed usage GET, no retries or redirected
    /// followups. The host does not receive any unsanitized caller target.
    fn send_captured_usage_once(
        &self,
        slot: &CountAccountSlot,
        binding: &CountCaptureRequestBinding<'_>,
        request: CapturePlannerUsageRequest,
    ) -> impl Future<Output = Result<CapturedPlannerUsageResponse, <Self as CaptureBaselineReads>::Error>>;
}

pub enum CapturePlannerUsageResult {
    Body(Box<RawValue>),
    /// A settled successful status; the planner may report unavailable usage.
    Unreadable,
    /// Sticky: no later calls can send, even if a planner handles the error.
    Stopped,
}

pub trait CapturePlannerUsage {
    fn read_usage(
        &mut self,
        request: CapturePlannerUsageRequest,
    ) -> impl Future<Output = CapturePlannerUsageResult>;
}

pub struct ResolvedCapturePlannerRead {
    pub preview: Box<RawValue>,
    pub plans: Vec<Box<RawValue>>,
    pub winners: Vec<Box<RawValue>>,
}

pub trait CapturePlanner {
    type Error;

    /// Resolve one plan under the host's admitted context. Return the
    /// winners it consumed during that resolution, never a later read. The
    /// bound usage port is the only provider capability for this invocation.
    fn resolve(
        &mut self,
        input: CapturePlannerResolveInput<'_>,
        usage: &mut impl CapturePlannerUsage,
    ) -> impl Future<Output = Result<ResolvedCapturePlannerRead, Self::Error>>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CapturePlannerStage {
    Begin,
    Debit,
    Settle,
    Retain,
    Finish,
    Stop,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CapturePlannerJournalError<E> {
    Open(E),
    Write(CountCaptureJournalError<E>),
    UnexpectedResult,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CapturePlannerCommandError<Storage, Plan> {
    Read(CaptureQuoteReadbackError<Storage>),
    Refused,
    Plan(Plan),
    UsageTransport(Storage),
    UsageResponseRefused,
    Journal(CapturePlannerStage, CapturePlannerJournalError<Storage>),
}

type CommandError<R, P> =
    CapturePlannerCommandError<<R as CaptureBaselineReads>::Error, <P as CapturePlanner>::Error>;

/// The host drives the whole admitted request even on caller disconnect.
/// Neither response is released until its evidence and phase finish commit.
pub async fn run_count_capture_planner<R: CapturePlannerRuntime, P: CapturePlanner>(
    runtime: &R,
    planner: &mut P,
    slot: &CountAccountSlot,
    account_revision: &str,
    input: CapturePlannerCommandInput<'_>,
) -> Result<Box<RawValue>, CommandError<R, P>> {
    use CapturePlannerCommandError::{Journal, Plan, Read, Refused};
    use CapturePlannerJournalError::{Open, UnexpectedResult, Write};
    use CapturePlannerStage::{Begin, Finish, Retain, Stop};
    use CountCaptureJournalResult::{Finished, Recorded};

    let scope_id = parse_capture_selection(input.selection).ok_or(Refused)?;
    let budget = normalize_capture_budget(input.budget).ok_or(Refused)?;
    if let CapturePlannerReadMode::PreConfirm {
        compared_fingerprint,
    } = input.mode
        && !to_raw_value(compared_fingerprint).is_ok_and(|raw| hex64(&raw))
    {
        return Err(Refused);
    }
    let (run_id, snapshot) =
        read_active_owned_capture(runtime, slot, account_revision, input.owner_hash)
            .await
            .map_err(Read)?;
    let phase = match input.mode {
        CapturePlannerReadMode::Preview => CountCapturePhase::Preview,
        CapturePlannerReadMode::PreConfirm { .. } => CountCapturePhase::PreConfirm,
    };
    let binding = CountCaptureRequestBinding {
        run_id: &run_id,
        owner_hash: input.owner_hash,
        request_id: input.request_id,
        phase,
    };
    let tx = runtime
        .journal_transaction()
        .await
        .map_err(|e| Journal(Begin, Open(e)))?;
    begin_count_capture_phase(tx, slot, &binding)
        .await
        .map_err(|e| Journal(Begin, Write(e)))?;

    let result = async {
        require_unchanged_capture_roster(runtime, slot, account_revision, &snapshot)
            .await
            .map_err(Read)?;
        check_retained_inputs(&snapshot, &input, scope_id, &budget).ok_or(Refused)?;
        let mut gate = UsageGate {
            runtime,
            slot,
            binding: &binding,
            failure: None,
        };
        let resolved = planner
            .resolve(
                CapturePlannerResolveInput {
                    binding: &binding,
                    selection: input.selection,
                    budget: &budget,
                },
                &mut gate,
            )
            .await;
        if let Some(error) = gate.failure {
            return Err(error);
        }
        let resolved = resolved.map_err(Plan)?;
        let plans = resolved.plans.iter().map(Box::as_ref).collect::<Vec<_>>();
        let winners = resolved.winners.iter().map(Box::as_ref).collect::<Vec<_>>();
        let captured = capture_count_planner_read(
            input.request_id,
            input.mode,
            CapturePlannerObservation {
                preview: &resolved.preview,
                plans: &plans,
                winners: &winners,
            },
        )
        .map_err(|_| Refused)?;
        for (stage, change, expected) in [
            (
                Retain,
                CountCaptureChange::RetainPlannerRead(&captured.evidence),
                Recorded,
            ),
            (Finish, CountCaptureChange::Finish, Finished),
        ] {
            let actual = journal(runtime, slot, &binding, change)
                .await
                .map_err(|e| Journal(stage, e))?;
            if actual != expected {
                return Err(Journal(stage, UnexpectedResult));
            }
        }
        Ok(captured.response)
    }
    .await;

    // A definite local failure can stop the owned run. A refusal under lock
    // or lost commit/rollback acknowledgment is not permission to try again.
    if matches!(&result, Err(error) if needs_stop(error)) {
        let tx = runtime
            .journal_transaction()
            .await
            .map_err(|e| Journal(Stop, Open(e)))?;
        stop_owned_capture_local(tx, slot, &run_id, input.owner_hash)
            .await
            .map_err(|e| Journal(Stop, Write(e)))?;
    }
    result
}

fn parse_capture_selection(raw: &RawValue) -> Option<&RawValue> {
    let selection = object(raw)?;
    let [scope_id]: [&RawValue; 1] =
        serde_json::from_str(selection.get("scopeRecordIds")?.get()).ok()?;
    (shape(&selection, &["mode", "scopeRecordIds"], &[])
        && one_of(selection["mode"], &["ids"])
        && id(scope_id))
    .then_some(scope_id)
}

fn check_retained_inputs(
    snapshot: &RawValue,
    input: &CapturePlannerCommandInput<'_>,
    scope_id: &RawValue,
    normalized_budget: &RawValue,
) -> Option<()> {
    let run = envelope(snapshot)?;
    let quote = object(run["quote"])?;
    if !same_json(scope_id, run["scopeRecordId"])
        || !same_json(input.selection, quote["selection"])
        || !same_json(normalized_budget, run["budget"])
    {
        return None;
    }
    match input.mode {
        CapturePlannerReadMode::Preview if run["acquisition"].get() != "null" => (),
        CapturePlannerReadMode::PreConfirm {
            compared_fingerprint,
        } => {
            let [preview]: [&RawValue; 1] = serde_json::from_str(run["reads"].get()).ok()?;
            let preview = object(preview)?;
            if !one_of(preview["phase"], &["preview"])
                || !one_of(preview["planFingerprint"], &[compared_fingerprint])
            {
                return None;
            }
        }
        _ => return None,
    }
    Some(())
}

fn normalize_capture_budget(partial: Option<&RawValue>) -> Option<Box<RawValue>> {
    let mut defaults = json!({
        "maxScopesPerTurn":1,"defaultProviderConcurrency":1,"providerConcurrency":{},
        "providerRequestLimits":{},"creditedProviderRequestLimits":{},"providerFailureThreshold":3,
    });
    let fields = defaults.as_object_mut()?;
    if let Some(raw) = partial.filter(|raw| raw.get() != "null") {
        for (key, value) in object(raw)? {
            *fields.get_mut(&key)? = serde_json::from_str(value.get()).ok()?;
        }
    }
    let normalized = to_raw_value(&defaults).ok()?;
    budget(&normalized).then_some(normalized)
}

fn same_json(a: &RawValue, b: &RawValue) -> bool {
    count_fingerprint(a).is_ok_and(|digest| count_fingerprint(b).is_ok_and(|other| digest == other))
}

fn needs_stop<E, P>(error: &CapturePlannerCommandError<E, P>) -> bool {
    use CapturePlannerCommandError::Journal;
    use CapturePlannerJournalError::{Open, Write};
    !matches!(error, Journal(_, error) if !matches!(error, Open(_) | Write(
        CountCaptureJournalError::Failed(CountCaptureJournalFailure::Storage(_))
    )))
}

struct UsageGate<'a, R: CapturePlannerRuntime, P> {
    runtime: &'a R,
    slot: &'a CountAccountSlot,
    binding: &'a CountCaptureRequestBinding<'a>,
    failure: Option<CapturePlannerCommandError<<R as CaptureBaselineReads>::Error, P>>,
}

impl<R: CapturePlannerRuntime, P> CapturePlannerUsage for UsageGate<'_, R, P> {
    async fn read_usage(
        &mut self,
        request: CapturePlannerUsageRequest,
    ) -> CapturePlannerUsageResult {
        use CapturePlannerCommandError::{Journal, Refused, UsageResponseRefused, UsageTransport};
        use CapturePlannerJournalError::UnexpectedResult;
        use CapturePlannerStage::{Debit, Settle};
        use CountCaptureJournalResult::{Debited, Recorded};
        if self.failure.is_some() {
            return CapturePlannerUsageResult::Stopped;
        }
        let result = async {
            let wire = to_raw_value(&json!({
                "method":CapturePlannerUsageRequest::METHOD,"path":CapturePlannerUsageRequest::PATH,
            }))
            .map_err(|_| Refused)?;
            let fingerprint = count_fingerprint(&wire).map_err(|_| Refused)?;
            let Debited(sequence) = journal(
                self.runtime,
                self.slot,
                self.binding,
                CountCaptureChange::Debit(CountCapturePossibleSend {
                    category: CountCaptureCategory::Usage,
                    usage: Some(request.usage()),
                    request_fingerprint: &fingerprint,
                }),
            )
            .await
            .map_err(|e| Journal(Debit, e))?
            else {
                return Err(Journal(Debit, UnexpectedResult));
            };
            let response = self
                .runtime
                .send_captured_usage_once(self.slot, self.binding, request)
                .await
                .map_err(UsageTransport)?;
            if response.redirected || !(200..=299).contains(&response.status) {
                return Err(UsageResponseRefused);
            }
            let actual = journal(
                self.runtime,
                self.slot,
                self.binding,
                CountCaptureChange::Result {
                    sequence,
                    status: response.status,
                },
            )
            .await
            .map_err(|e| Journal(Settle, e))?;
            if actual != Recorded {
                return Err(Journal(Settle, UnexpectedResult));
            }
            Ok(response.body)
        }
        .await;
        match result {
            Ok(Some(body)) => CapturePlannerUsageResult::Body(body),
            Ok(None) => CapturePlannerUsageResult::Unreadable,
            Err(error) => {
                self.failure = Some(error);
                CapturePlannerUsageResult::Stopped
            }
        }
    }
}

async fn journal<R: CapturePlannerRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    binding: &CountCaptureRequestBinding<'_>,
    change: CountCaptureChange<'_>,
) -> Result<CountCaptureJournalResult, CapturePlannerJournalError<<R as CaptureBaselineReads>::Error>>
{
    use CapturePlannerJournalError::{Open, Write};
    let tx = runtime.journal_transaction().await.map_err(Open)?;
    change_count_capture(tx, slot, binding, change)
        .await
        .map_err(Write)
}
