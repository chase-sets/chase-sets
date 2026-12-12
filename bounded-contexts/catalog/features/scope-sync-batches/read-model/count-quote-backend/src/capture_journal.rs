//! Provider-free transitions for the staging capture journal.
//!
//! This module owns the durable staging capture transitions. It does not run
//! the provider or install storage.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{
    from_str,
    value::{RawValue, to_raw_value},
};

use crate::{
    CountAccountSlot, ObservedCountAuthority,
    billing_period::fits_period,
    capture_schema::receipt::retention_boundary,
    count_fingerprint,
    fingerprint::Fields,
    preparation::{SAFE_INTEGER, bounded_integer},
    schema::{instant_millis, one_of, string, utc_millis_iso, valid_uuid},
};

pub const CAPTURE_JOURNAL_LOCK_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
pub const CAPTURE_JOURNAL_LOCK_KEY: &str = "catalog-count-capture";
pub const CAPTURE_JOURNAL_LATEST_SQL: &str = "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position DESC LIMIT 1";
pub const CAPTURE_JOURNAL_OWNER_LATEST_SQL: &str = "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE owner_hash=$1 ORDER BY position DESC LIMIT 1";
pub const CAPTURE_JOURNAL_ALL_LATEST_SQL: &str = "SELECT DISTINCT ON (run_id) payload FROM catalog_scope_sync_count_capture_history ORDER BY run_id, position DESC";
pub const CAPTURE_JOURNAL_OWNED_RUNS_SQL: &str = "SELECT DISTINCT ON (run_id) payload FROM catalog_scope_sync_count_capture_history WHERE owner_hash = $1 ORDER BY run_id, position DESC";
pub const CAPTURE_JOURNAL_APPEND_SQL: &str = "INSERT INTO catalog_scope_sync_count_capture_history (run_id, owner_hash, payload) VALUES ($1, $2, $3::jsonb)";

const MAX_SENDS: usize = 11;

pub(crate) fn bootstrap_planned_credits(preflight_sent: bool) -> u64 {
    (MAX_SENDS - CountCapturePhase::Bootstrap.cap() + usize::from(preflight_sent)) as u64
}
const FRESH_MS: i64 = 900_000;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CountCapturePhase {
    Baseline,
    Bootstrap,
    Quote,
    Acquisition,
    Preview,
    PreConfirm,
}

impl CountCapturePhase {
    pub(crate) fn cap(self) -> usize {
        match self {
            Self::Baseline | Self::Quote => 0,
            Self::Bootstrap => 1,
            Self::Acquisition => 2,
            Self::Preview | Self::PreConfirm => 4,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CountCaptureCategory {
    Usage,
    Cards,
    Sealed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash, Serialize)]
pub enum CountCaptureUnit {
    #[serde(rename = "scrydex:one-piece:set:reference-data")]
    Set,
    #[serde(rename = "scrydex:one-piece:single-card:source-observation-import")]
    Cards,
    #[serde(rename = "scrydex:one-piece:sealed-product:source-observation-import")]
    Sealed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CountCapturePurpose {
    Bootstrap,
    Readiness,
    PlanImport,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CountCaptureSendUsage {
    pub purpose: CountCapturePurpose,
    #[serde(
        default,
        deserialize_with = "optional_if_present",
        skip_serializing_if = "Option::is_none"
    )]
    pub unit_key: Option<CountCaptureUnit>,
}

pub struct CountCapturePossibleSend<'a> {
    pub category: CountCaptureCategory,
    pub usage: Option<CountCaptureSendUsage>,
    /// Fingerprint of the request already classified by the transport.
    pub request_fingerprint: &'a str,
}

/// Only the admitted capture lifecycle may supply this handle and owner.
pub struct CountCaptureRequestBinding<'a> {
    pub run_id: &'a str,
    pub owner_hash: &'a str,
    pub request_id: &'a str,
    pub phase: CountCapturePhase,
}

pub struct CountCaptureRunKey<'a>(pub(crate) &'a str);
impl CountCaptureRunKey<'_> {
    pub fn bindings(&self) -> [&str; 1] {
        [self.0]
    }
}

pub struct CountCaptureAppend<'a> {
    run_id: &'a str,
    owner_hash: &'a str,
    payload: &'a RawValue,
}
impl CountCaptureAppend<'_> {
    pub fn bindings(&self) -> [&str; 3] {
        [self.run_id, self.owner_hash, self.payload.get()]
    }
}

pub trait CountCaptureJournalTransaction<E>: Sized {
    fn lock_capture_journal(&mut self) -> impl Future<Output = Result<(), E>>;
    /// Supply the retained JSON from the exact run. The journal decodes it.
    fn read_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, E>>;
    fn append_capture(
        &mut self,
        event: CountCaptureAppend<'_>,
    ) -> impl Future<Output = Result<(), E>>;
    fn now_unix_ms(&self) -> i64;
    fn commit(self) -> impl Future<Output = Result<(), E>>;
    fn rollback(self) -> impl Future<Output = Result<(), E>>;
}

pub struct CountCaptureOwnerKey<'a>(pub(crate) &'a str);

impl CountCaptureOwnerKey<'_> {
    pub fn bindings(&self) -> [&str; 1] {
        [self.0]
    }
}

/// Only sealing selects by owner, not by a caller-selected run ID. This
/// capability does not authorize mutation of any other owner's history.
pub trait CountCaptureSealTransaction<E>: CountCaptureJournalTransaction<E> {
    fn read_latest_owned_capture(
        &mut self,
        owner: CountCaptureOwnerKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, E>>;
}

/// Admission alone checks the latest row of every run for the shared
/// single-run and single-dispatch invariants, while holding the journal lock.
pub trait CountCaptureAdmissionTransaction<E>: CountCaptureJournalTransaction<E> {
    fn read_latest_capture_runs(&mut self) -> impl Future<Output = Result<Vec<Box<RawValue>>, E>>;
}

pub struct CountCaptureAdmission<'a> {
    /// A fresh server-generated run ID, not a request field.
    pub run_id: &'a str,
    /// The host derives this from its admitted Catalog session.
    pub owner_hash: &'a str,
    pub scope_record_id: &'a str,
    /// Declared host observation; validation does not contact its sources.
    pub authority: &'a RawValue,
    pub authority_checked_at_ms: i64,
}

/// Admit a staging capture without spending: verify the declared authority,
/// refuse unreadable history alongside reused dispatches and active runs,
/// retire expired open runs, and append the new run in one transaction.
pub async fn admit_count_capture<E, T: CountCaptureAdmissionTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    input: &CountCaptureAdmission<'_>,
) -> Result<Box<RawValue>, CountCaptureJournalError<E>> {
    use CountCaptureJournalFailure::{Refused, Storage};
    let work = async {
        let scope = to_raw_value(input.scope_record_id).map_err(|_| Refused)?;
        if !slot.permits_preparation
            || !valid_uuid(input.run_id)
            || !is_hash(input.owner_hash)
            || !crate::capture_schema::id(&scope)
            || !crate::capture_schema::capture_authority(input.authority)
        {
            return Err(Refused);
        }
        let authority: serde_json::Value = from_str(input.authority.get()).map_err(|_| Refused)?;
        if utc_millis_iso(input.authority_checked_at_ms).is_none()
            || !crate::capture_classification::authority_bound(&authority, input.authority_checked_at_ms)
        {
            return Err(Refused);
        }
        let dispatch_id = authority["dispatchId"].as_str().ok_or(Refused)?;
        let budget = &authority["budget"];
        let net = ["remainingCredits", "unreflectedCredits", "reservedCredits"]
            .map(|key| budget[key].as_f64().map(|number| number as i64));
        let [Some(remaining), Some(unreflected), Some(reserved)] = net else {
            return Err(Refused);
        };
        let deployment = &authority["deployment"];
        let host = serde_json::json!({
            "fingerprint":count_fingerprint(input.authority).map_err(|_| Refused)?,
            "dispatchId":dispatch_id,"packetHash":authority["packetHash"],"runnerSha":authority["runnerSha"],
            "deployment":{"runId":deployment["runId"],"jobId":deployment["jobId"],"sha":deployment["sha"],"digest":deployment["digest"]},
            "netCredits":remaining - unreflected - reserved
        });

        tx.lock_capture_journal().await.map_err(Storage)?;
        let rows = tx.read_latest_capture_runs().await.map_err(Storage)?;
        let mut seen = std::collections::BTreeSet::new();
        let mut history = Vec::new();
        for row in &rows {
            let journal = Journal::from_fields(crate::capture_schema::envelope(row).ok_or(Refused)?)
                .ok_or(Refused)?;
            let run_id = string(journal.fields["runId"]).ok_or(Refused)?;
            let owner = string(journal.fields["ownerHash"]).ok_or(Refused)?;
            let old_host = object(journal.fields["host"]).ok_or(Refused)?;
            if run_id == input.run_id
                || !seen.insert(run_id.clone())
                || one_of(old_host["dispatchId"], &[dispatch_id])
            {
                return Err(Refused);
            }
            history.push((run_id, owner, journal));
        }
        let now = tx.now_unix_ms();
        if history.iter().any(|(_, _, row)| row.open && row.expires_at > now) {
            return Err(Refused);
        }
        let admitted_at = utc_millis_iso(now).ok_or(Refused)?;
        let expires_at = utc_millis_iso(now.checked_add(FRESH_MS).ok_or(Refused)?).ok_or(Refused)?;
        let admitted = to_raw_value(&serde_json::json!({
            "schemaVersion":1,"runId":input.run_id,"ownerHash":input.owner_hash,
            "admittedAt":admitted_at,"expiresAt":expires_at,"status":"open",
            "scopeRecordId":input.scope_record_id,"host":host,"authority":authority,
            "phases":[],"request":null,"sends":[],"baseline":null,"notice":null,"usage":null,
            "periodLedger":{"plannedCredits":MAX_SENDS,"decision":null,"terminal":null}
        })).map_err(|_| Refused)?;
        // Fill only the incumbent's retained defaults before append.
        let admitted = to_raw_value(&crate::capture_schema::envelope(&admitted).ok_or(Refused)?)
            .map_err(|_| Refused)?;
        for (run_id, owner_hash, row) in history.into_iter().filter(|(_, _, row)| row.open) {
            let stamp = utc_millis_iso(tx.now_unix_ms()).ok_or(Refused)?;
            let payload = row.stop(&stamp).ok_or(Refused)?;
            tx.append_capture(CountCaptureAppend { run_id: &run_id, owner_hash: &owner_hash, payload: &payload })
                .await.map_err(Storage)?;
        }
        tx.append_capture(CountCaptureAppend { run_id: input.run_id, owner_hash: input.owner_hash, payload: &admitted })
            .await.map_err(Storage)?;
        Ok(admitted)
    }.await;
    finish_transaction(tx, work).await
}

pub struct CountCaptureSealRequest<'a> {
    pub dispatch_id: &'a str,
    pub runner_run_id: &'a str,
    pub runner_run_attempt: u16,
}

pub enum CountCaptureChange<'a> {
    RecordBaseline(&'a RawValue),
    /// The owning period gate's decision, including a durable refusal.
    RecordBootstrapPeriod(&'a RawValue),
    /// Count write authority read after the period decision commits.
    RecordBootstrapUsage(&'a ObservedCountAuthority),
    ApproveAcquisition {
        quote_id: &'a str,
        fingerprint: &'a str,
    },
    Debit(CountCapturePossibleSend<'a>),
    Result {
        sequence: u8,
        status: u16,
    },
    RetainAcquisition(&'a RawValue),
    RetainPlannerRead(&'a RawValue),
    Finish,
    Stop,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountCaptureJournalResult {
    Debited(u8),
    Recorded,
    Finished,
    Stopped,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountCaptureJournalFailure<E> {
    Refused,
    Storage(E),
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountCaptureJournalError<E> {
    Failed(CountCaptureJournalFailure<E>),
    Commit(E),
    Rollback {
        cause: CountCaptureJournalFailure<E>,
        error: E,
    },
}

/// A debit ID is not dispatch authority until the transaction acknowledges
/// commit. When valid stored state refuses a change, commit its stopped row
/// first. An ambiguous commit must never be retried as if it did not happen.
pub async fn change_count_capture<E, T: CountCaptureJournalTransaction<E>>(
    tx: T,
    slot: &CountAccountSlot,
    binding: &CountCaptureRequestBinding<'_>,
    change: CountCaptureChange<'_>,
) -> Result<CountCaptureJournalResult, CountCaptureJournalError<E>> {
    let closed =
        matches!(change, CountCaptureChange::Stop).then_some(CountCaptureJournalResult::Stopped);
    mutate_owned_capture(
        tx,
        slot,
        binding.run_id,
        binding.owner_hash,
        Some(binding.request_id),
        closed,
        false,
        |journal, now, stamp| {
            if matches!(change, CountCaptureChange::Stop) {
                Some((journal.stop(stamp)?, CountCaptureJournalResult::Stopped))
            } else {
                journal.apply(binding, change, now, stamp)
            }
        },
    )
    .await
}

/// Bind a fresh server-generated request to the next phase, with no send
/// authority granted by this operation itself.
pub async fn begin_count_capture_phase<E, T: CountCaptureJournalTransaction<E>>(
    tx: T,
    slot: &CountAccountSlot,
    binding: &CountCaptureRequestBinding<'_>,
) -> Result<(), CountCaptureJournalError<E>> {
    mutate_owned_capture(
        tx,
        slot,
        binding.run_id,
        binding.owner_hash,
        Some(binding.request_id),
        None,
        false,
        |journal, now, stamp| Some((journal.begin(binding, now, stamp)?, ())),
    )
    .await
}

/// Obtain the scope from the same locked journal row that binds the request.
pub(crate) async fn begin_owned_capture_baseline<E, T: CountCaptureJournalTransaction<E>>(
    tx: T,
    slot: &CountAccountSlot,
    binding: &CountCaptureRequestBinding<'_>,
) -> Result<String, CountCaptureJournalError<E>> {
    mutate_owned_capture(
        tx,
        slot,
        binding.run_id,
        binding.owner_hash,
        Some(binding.request_id),
        None,
        false,
        |journal, now, stamp| {
            let scope = string(journal.fields["scopeRecordId"])?;
            Some((journal.begin(binding, now, stamp)?, scope))
        },
    )
    .await
}

/// Commit either the two incumbent history rows together, or a stop of this
/// exact still-open request. A stale recovery never stops another phase.
pub(crate) async fn finalize_owned_capture_baseline<E, T: CountCaptureJournalTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    binding: &CountCaptureRequestBinding<'_>,
    baseline: Option<&RawValue>,
) -> Result<(), CountCaptureJournalError<E>> {
    use CountCaptureJournalFailure::{Refused, Storage};
    let work = async {
        if !slot.permits_preparation
            || binding.phase != CountCapturePhase::Baseline
            || !valid_uuid(binding.request_id)
            || !valid_uuid(binding.run_id)
            || !is_hash(binding.owner_hash)
        {
            return Err(Refused);
        }
        tx.lock_capture_journal().await.map_err(Storage)?;
        let stored = tx
            .read_capture(CountCaptureRunKey(binding.run_id))
            .await
            .map_err(Storage)?
            .ok_or(Refused)?;
        let current =
            Journal::decode(&stored, binding.run_id, binding.owner_hash).ok_or(Refused)?;
        if !current.open
            || !current.request.as_ref().is_some_and(|request| {
                request.phase == binding.phase && request.request_id == binding.request_id
            })
        {
            return Err(Refused);
        }
        let now = tx.now_unix_ms();
        let stamp = utc_millis_iso(now).ok_or(Refused)?;
        let (last, first) = if let Some(payload) = baseline {
            let (recorded, _) = current
                .apply(
                    binding,
                    CountCaptureChange::RecordBaseline(payload),
                    now,
                    &stamp,
                )
                .ok_or(Refused)?;
            let next =
                Journal::decode(&recorded, binding.run_id, binding.owner_hash).ok_or(Refused)?;
            let (finished, _) = next
                .apply(binding, CountCaptureChange::Finish, now, &stamp)
                .ok_or(Refused)?;
            (finished, Some(recorded))
        } else {
            (current.stop(&stamp).ok_or(Refused)?, None)
        };
        for payload in first.iter().chain(std::iter::once(&last)) {
            tx.append_capture(CountCaptureAppend {
                run_id: binding.run_id,
                owner_hash: binding.owner_hash,
                payload,
            })
            .await
            .map_err(Storage)?;
        }
        Ok(())
    }
    .await;
    finish_transaction(tx, work).await
}

/// Record the initial notice from the owned run's retained baseline, never a
/// caller-supplied payload. Return only after checking the journal read-back
/// and receiving commit acknowledgement.
pub async fn record_count_capture_initial_notice<E, T: CountCaptureJournalTransaction<E>>(
    tx: T,
    slot: &CountAccountSlot,
    run_id: &str,
    owner_hash: &str,
) -> Result<Box<RawValue>, CountCaptureJournalError<E>> {
    mutate_owned_capture(
        tx,
        slot,
        run_id,
        owner_hash,
        None,
        None,
        true,
        |journal, now, stamp| journal.initial_notice(now, stamp),
    )
    .await
}

/// A retained quote read for an already authenticated owner. This verifies its
/// equality to the observed run; the host still owns roster and current ledger
/// reads. A raw request quote cannot substitute for the owned store read.
pub struct MatchedCaptureQuote {
    run_id: String,
    owner_hash: String,
    fingerprint: String,
}

impl MatchedCaptureQuote {
    pub fn from_owned_read(
        snapshot: &RawValue,
        run_id: &str,
        owner_hash: &str,
        retained: &RawValue,
        now_ms: i64,
    ) -> Option<Self> {
        let journal = Journal::decode(snapshot, run_id, owner_hash)?;
        if !journal.open || journal.expires_at <= now_ms {
            return None;
        }
        let expected = object(journal.fields["quote"])?;
        let mut quote = object(retained)?;
        if !crate::schema::quote(&quote) || instant_millis(&string(quote["expiresAt"])?)? < now_ms {
            return None;
        }
        let complete_with_no_spend = one_of(quote["state"], &["complete"])
            && bounded_integer(quote["plannedCredits"], 0, 0).is_some();
        if complete_with_no_spend {
            quote.insert("state".to_owned(), expected["state"]);
        }
        let fingerprint = count_fingerprint(&to_raw_value(&quote).ok()?).ok()?;
        (fingerprint == count_fingerprint(journal.fields["quote"]).ok()?).then(|| Self {
            run_id: run_id.to_owned(),
            owner_hash: owner_hash.to_owned(),
            fingerprint,
        })
    }
}

/// Record the one quote readback under the capture lock. The locked reload must
/// still hold the same quote and pass the run's stricter staging constraints.
pub async fn record_count_capture_quote_readback<E, T: CountCaptureJournalTransaction<E>>(
    tx: T,
    slot: &CountAccountSlot,
    observed: &MatchedCaptureQuote,
) -> Result<Box<RawValue>, CountCaptureJournalError<E>> {
    mutate_owned_capture(
        tx,
        slot,
        &observed.run_id,
        &observed.owner_hash,
        None,
        None,
        false,
        |journal, now, stamp| journal.quote_readback(&observed.fingerprint, now, stamp),
    )
    .await
}

pub(crate) async fn record_count_capture_final_notice<E, T: CountCaptureJournalTransaction<E>>(
    tx: T,
    slot: &CountAccountSlot,
    observed: &MatchedCaptureQuote,
) -> Result<Box<RawValue>, CountCaptureJournalError<E>> {
    mutate_owned_capture(
        tx,
        slot,
        &observed.run_id,
        &observed.owner_hash,
        None,
        None,
        false,
        |journal, now, stamp| journal.final_notice(&observed.fingerprint, now, stamp),
    )
    .await
}

pub(crate) fn committed_final_notice_matches(
    snapshot: &RawValue,
    run_id: &str,
    owner_hash: &str,
    recorded: &RawValue,
) -> bool {
    Journal::decode(snapshot, run_id, owner_hash).is_some_and(|journal| {
        journal.open && same_capture_json(journal.fields["finalNotice"], recorded)
    })
}

fn same_capture_json(left: &RawValue, right: &RawValue) -> bool {
    count_fingerprint(left)
        .is_ok_and(|left| count_fingerprint(right).is_ok_and(|right| left == right))
}

fn current_target_evidence(target: &Fields<'_>, now: i64) -> bool {
    (|| {
        let source = object(target.get("source")?)?;
        let observed = instant_millis(&string(source.get("observedAt")?)?)?;
        let expires = instant_millis(&string(source.get("expiresAt")?)?)?;
        Some(
            (0..=FRESH_MS).contains(&now.checked_sub(observed)?)
                && expires >= now
                && same_capture_json(source.get("query")?, target.get("query")?),
        )
    })() == Some(true)
}

pub(crate) async fn acknowledge_count_capture_final_notice<
    E,
    T: CountCaptureJournalTransaction<E>,
>(
    tx: T,
    slot: &CountAccountSlot,
    observed: &MatchedCaptureQuote,
    recorded: &RawValue,
) -> Result<Box<RawValue>, CountCaptureJournalError<E>> {
    mutate_owned_capture(
        tx,
        slot,
        &observed.run_id,
        &observed.owner_hash,
        None,
        None,
        false,
        |journal, now, stamp| journal.acknowledge_final_notice(recorded, now, stamp),
    )
    .await
}

pub(crate) async fn stop_owned_capture_local<E, T: CountCaptureJournalTransaction<E>>(
    tx: T,
    slot: &CountAccountSlot,
    run_id: &str,
    owner_hash: &str,
) -> Result<(), CountCaptureJournalError<E>> {
    mutate_owned_capture(
        tx,
        slot,
        run_id,
        owner_hash,
        None,
        Some(()),
        false,
        |journal, _, stamp| Some((journal.stop(stamp)?, ())),
    )
    .await
}

pub trait CaptureNoticeRuntime {
    type Error;
    type Journal<'a>: CountCaptureJournalTransaction<Self::Error>
    where
        Self: 'a;

    fn read_owned_runs(
        &self,
        key: CountCaptureOwnerKey<'_>,
    ) -> impl Future<Output = Result<Vec<Box<RawValue>>, Self::Error>>;

    fn now_unix_ms(&self) -> i64;

    fn notice_transaction(&self) -> impl Future<Output = Result<Self::Journal<'_>, Self::Error>>;

    fn read_committed_notice_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureNoticeCommandError<E> {
    Refused,
    ReadOwner(E),
    OpenJournal(E),
    Record(CountCaptureJournalError<E>),
    // Storage or validation failure here is after commit. Do not retry the write.
    ReadBack(E),
    UnusableReadBack,
}

/// The admitted staging Admin owner is the only identity input. Select its
/// one active run; the caller cannot supply a run ID or a notice.
pub async fn run_count_capture_initial_notice<R: CaptureNoticeRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    account_revision: &str,
    owner_hash: &str,
) -> Result<Box<RawValue>, CaptureNoticeCommandError<R::Error>> {
    use CaptureNoticeCommandError::*;
    if !crate::capture_baseline::configured_staging_slot(slot, account_revision)
        || !is_hash(owner_hash)
    {
        return Err(Refused);
    }
    let rows = runtime
        .read_owned_runs(CountCaptureOwnerKey(owner_hash))
        .await
        .map_err(ReadOwner)?;
    let (run_id, _) =
        select_active_owned_capture(&rows, owner_hash, runtime.now_unix_ms()).ok_or(Refused)?;
    let tx = runtime.notice_transaction().await.map_err(OpenJournal)?;
    let recorded = record_count_capture_initial_notice(tx, slot, &run_id, owner_hash)
        .await
        .map_err(Record)?;
    let row = runtime
        .read_committed_notice_run(CountCaptureRunKey(&run_id))
        .await
        .map_err(ReadBack)?
        .ok_or(UnusableReadBack)?;
    let readback = Journal::decode(&row, &run_id, owner_hash).ok_or(UnusableReadBack)?;
    let notice = *readback.fields.get("notice").ok_or(UnusableReadBack)?;
    if notice.get() == "null"
        || count_fingerprint(notice).map_err(|_| UnusableReadBack)?
            != count_fingerprint(&recorded).map_err(|_| UnusableReadBack)?
    {
        return Err(UnusableReadBack);
    }
    to_raw_value(&serde_json::json!({"notice": notice})).map_err(|_| UnusableReadBack)
}

pub(crate) fn select_active_owned_capture<'a>(
    rows: &'a [Box<RawValue>],
    owner_hash: &str,
    now: i64,
) -> Option<(String, &'a RawValue)> {
    let mut active = None;
    for row in rows {
        let fields = crate::capture_schema::envelope(row)?;
        if !one_of(fields["ownerHash"], &[owner_hash]) {
            return None;
        }
        let id = string(fields["runId"]).filter(|id| valid_uuid(id))?;
        let run = Journal::from_fields(fields)?;
        if run.open && run.expires_at > now && active.replace((id, row.as_ref())).is_some() {
            return None;
        }
    }
    active
}

#[expect(
    clippy::too_many_arguments,
    reason = "one private transaction path for owned transitions"
)]
async fn mutate_owned_capture<E, T: CountCaptureJournalTransaction<E>, R>(
    mut tx: T,
    slot: &CountAccountSlot,
    run_id: &str,
    owner_hash: &str,
    request_id: Option<&str>,
    closed: Option<R>,
    read_back: bool,
    apply: impl FnOnce(&Journal<'_>, i64, &str) -> Option<(Box<RawValue>, R)>,
) -> Result<R, CountCaptureJournalError<E>> {
    use CountCaptureJournalFailure::{Refused, Storage};
    let work = async {
        if !slot.permits_preparation
            || !valid_uuid(run_id)
            || request_id.is_some_and(|request_id| !valid_uuid(request_id))
            || !is_hash(owner_hash)
        {
            return Err(Refused);
        }
        tx.lock_capture_journal().await.map_err(Storage)?;
        let payload = tx
            .read_capture(CountCaptureRunKey(run_id))
            .await
            .map_err(Storage)?
            .ok_or(Refused)?;
        let journal = Journal::decode(&payload, run_id, owner_hash).ok_or(Refused)?;
        if !journal.open {
            return Ok(closed);
        }
        let at = tx.now_unix_ms();
        let stamp = utc_millis_iso(at).ok_or(Refused)?;
        let (next, accepted) = if let Some((next, accepted)) = apply(&journal, at, &stamp) {
            (next, Some(accepted))
        } else {
            (journal.stop(&stamp).ok_or(Refused)?, None)
        };
        tx.append_capture(CountCaptureAppend {
            run_id,
            owner_hash,
            payload: &next,
        })
        .await
        .map_err(Storage)?;
        if read_back && accepted.is_some() {
            let persisted = tx
                .read_capture(CountCaptureRunKey(run_id))
                .await
                .map_err(Storage)?
                .ok_or(Refused)?;
            if count_fingerprint(&persisted).map_err(|_| Refused)?
                != count_fingerprint(&next).map_err(|_| Refused)?
            {
                return Err(Refused);
            }
        }
        Ok(accepted)
    }
    .await;
    finish_transaction(tx, work)
        .await?
        .ok_or(CountCaptureJournalError::Failed(Refused))
}

async fn finish_transaction<E, T: CountCaptureJournalTransaction<E>, R>(
    tx: T,
    work: Result<R, CountCaptureJournalFailure<E>>,
) -> Result<R, CountCaptureJournalError<E>> {
    match work {
        Ok(value) => {
            tx.commit()
                .await
                .map_err(CountCaptureJournalError::Commit)?;
            Ok(value)
        }
        Err(cause) => match tx.rollback().await {
            Ok(()) => Err(CountCaptureJournalError::Failed(cause)),
            Err(error) => Err(CountCaptureJournalError::Rollback { cause, error }),
        },
    }
}

/// Freeze the owner's latest capture for its exact dispatch. Like the incumbent,
/// this can also freeze a stopped or expired capture to retain its evidence.
pub async fn seal_count_capture<E, T: CountCaptureSealTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    owner_hash: &str,
    request: &CountCaptureSealRequest<'_>,
) -> Result<Box<RawValue>, CountCaptureJournalError<E>> {
    use CountCaptureJournalFailure::{Refused, Storage};
    let work = async {
        if !slot.permits_preparation || !is_hash(owner_hash) {
            return Err(Refused);
        }
        tx.lock_capture_journal().await.map_err(Storage)?;
        let stored = tx
            .read_latest_owned_capture(CountCaptureOwnerKey(owner_hash))
            .await
            .map_err(Storage)?
            .ok_or(Refused)?;
        let fields = crate::capture_schema::envelope(&stored).ok_or(Refused)?;
        let host = object(fields["host"]).ok_or(Refused)?;
        if !one_of(fields["ownerHash"], &[owner_hash])
            || one_of(fields["status"], &["frozen"])
            || !one_of(host["dispatchId"], &[request.dispatch_id])
        {
            return Err(Refused);
        }
        let run_id = string(fields["runId"]).ok_or(Refused)?;
        let journal = Journal::from_fields(fields).ok_or(Refused)?;
        let next = journal
            .seal(request, || utc_millis_iso(tx.now_unix_ms()))
            .ok_or(Refused)?;
        tx.append_capture(CountCaptureAppend {
            run_id: &run_id,
            owner_hash,
            payload: &next,
        })
        .await
        .map_err(Storage)?;
        Ok(next)
    }
    .await;
    finish_transaction(tx, work).await
}

/// The exact frozen state observed by the owner before deriving a receipt.
/// The host supplies the admitted run and owner independently of the snapshot.
#[derive(PartialEq, Eq)]
pub struct CountCaptureSealedRun {
    run_id: String,
    owner_hash: String,
    frozen_at: String,
    seal_fingerprint: String,
    runner_run_id: String,
    runner_run_attempt: u64,
}

impl CountCaptureSealedRun {
    pub fn from_snapshot(snapshot: &RawValue, run_id: &str, owner_hash: &str) -> Option<Self> {
        let journal = Journal::decode(snapshot, run_id, owner_hash)?;
        Self::from_journal(&journal, run_id, owner_hash)
    }

    fn from_journal(journal: &Journal<'_>, run_id: &str, owner_hash: &str) -> Option<Self> {
        let fields = &journal.fields;
        if !one_of(fields["status"], &["frozen"]) {
            return None;
        }
        let seal = object(fields["seal"])?;
        Some(Self {
            run_id: run_id.to_owned(),
            owner_hash: owner_hash.to_owned(),
            frozen_at: string(fields["frozenAt"])?,
            seal_fingerprint: count_fingerprint(fields["seal"]).ok()?,
            runner_run_id: string(seal["runnerRunId"])?,
            runner_run_attempt: bounded_integer(seal["runnerRunAttempt"], 1, 1000)?,
        })
    }
}

/// Retain once, under the same advisory lock as sends and the incumbent writer.
/// The returned receipt is the actual read-back, never an acknowledgement of
/// an uncommitted or ambiguously committed append.
pub async fn retain_count_capture_receipt<E, T: CountCaptureJournalTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    sealed: &CountCaptureSealedRun,
    receipt: &RawValue,
) -> Result<Box<RawValue>, CountCaptureJournalError<E>> {
    use CountCaptureJournalFailure::{Refused, Storage};
    let work = async {
        if !slot.permits_preparation {
            return Err(Refused);
        }
        let (run_id, owner_hash) = (sealed.run_id.as_str(), sealed.owner_hash.as_str());
        tx.lock_capture_journal().await.map_err(Storage)?;
        let stored = tx
            .read_capture(CountCaptureRunKey(run_id))
            .await
            .map_err(Storage)?
            .ok_or(Refused)?;
        let mut current = Journal::decode(&stored, run_id, owner_hash).ok_or(Refused)?;
        let actual =
            CountCaptureSealedRun::from_journal(&current, run_id, owner_hash).ok_or(Refused)?;
        let boundary = retention_boundary(receipt).ok_or(Refused)?;
        if &actual != sealed
            || current.fields["receipt"].get() != "null"
            || boundary.frozen_at != actual.frozen_at
            || boundary.runner_run_id != actual.runner_run_id
            || boundary.runner_run_attempt != actual.runner_run_attempt
        {
            return Err(Refused);
        }
        let expected = count_fingerprint(receipt).map_err(|_| Refused)?;
        current.fields.insert("receipt".to_owned(), receipt);
        let next = to_raw_value(&current.fields).map_err(|_| Refused)?;
        tx.append_capture(CountCaptureAppend {
            run_id,
            owner_hash,
            payload: &next,
        })
        .await
        .map_err(Storage)?;
        let stored = tx
            .read_capture(CountCaptureRunKey(run_id))
            .await
            .map_err(Storage)?
            .ok_or(Refused)?;
        let current = Journal::decode(&stored, run_id, owner_hash).ok_or(Refused)?;
        let read_back = current.fields["receipt"];
        if CountCaptureSealedRun::from_journal(&current, run_id, owner_hash).as_ref()
            != Some(sealed)
            || count_fingerprint(read_back).ok().as_ref() != Some(&expected)
        {
            return Err(Refused);
        }
        Ok(read_back.to_owned())
    }
    .await;
    finish_transaction(tx, work).await
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    request_id: String,
    phase: CountCapturePhase,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Send {
    #[serde(deserialize_with = "send_sequence")]
    sequence: u8,
    request_id: String,
    phase: CountCapturePhase,
    category: CountCaptureCategory,
    #[serde(
        default,
        deserialize_with = "optional_if_present",
        skip_serializing_if = "Option::is_none"
    )]
    usage: Option<CountCaptureSendUsage>,
    request_fingerprint: String,
    debited_at: String,
    #[serde(deserialize_with = "send_status")]
    status: Option<u16>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    responded_at: Option<String>,
}

fn optional_if_present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn send_sequence<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u8, D::Error> {
    let raw = Box::<RawValue>::deserialize(d)?;
    bounded_integer(&raw, 1, MAX_SENDS as u64)
        .map(|n| n as u8)
        .ok_or_else(|| serde::de::Error::custom("invalid capture journal sequence"))
}

fn send_status<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u16>, D::Error> {
    let raw = Box::<RawValue>::deserialize(d)?;
    if raw.get() == "null" {
        return Ok(None);
    }
    bounded_integer(&raw, 200, 299)
        .map(|n| Some(n as u16))
        .ok_or_else(|| serde::de::Error::custom("invalid capture journal status"))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Window<'a> {
    phase: CountCapturePhase,
    #[serde(borrow)]
    started_at: &'a RawValue,
    #[serde(borrow)]
    ended_at: &'a RawValue,
}

struct Journal<'a> {
    fields: Fields<'a>,
    open: bool,
    expires_at: i64,
    request: Option<Request>,
    sends: Vec<Send>,
}

pub(crate) fn capture_baseline_readback<'a>(
    row: &'a RawValue,
    run_id: &str,
    owner_hash: &str,
) -> Option<(&'a RawValue, usize)> {
    let journal = Journal::decode(row, run_id, owner_hash)?;
    if journal
        .request
        .as_ref()
        .is_some_and(|request| request.phase == CountCapturePhase::Baseline)
    {
        return None;
    }
    Some((*journal.fields.get("baseline")?, journal.sends.len()))
}

impl<'a> Journal<'a> {
    fn decode(raw: &'a RawValue, run_id: &str, owner_hash: &str) -> Option<Self> {
        let fields = crate::capture_schema::envelope(raw)?;
        if !one_of(fields.get("runId")?, &[run_id])
            || !one_of(fields.get("ownerHash")?, &[owner_hash])
        {
            return None;
        }
        Self::from_fields(fields)
    }

    fn from_fields(fields: Fields<'a>) -> Option<Self> {
        let status = fields.get("status")?;
        let open = one_of(status, &["open"]);
        let phases: Vec<CountCapturePhase> = from_str(fields.get("phases")?.get()).ok()?;
        let request: Option<Request> = from_str(fields.get("request")?.get()).ok()?;
        let sends: Vec<Send> = from_str(fields.get("sends")?.get()).ok()?;
        if phases.windows(2).any(|pair| pair[0] >= pair[1])
            || request.as_ref().is_some_and(|request| {
                !valid_uuid(&request.request_id) || phases.last() != Some(&request.phase)
            })
            || sends.len() > MAX_SENDS
            || sends.iter().enumerate().any(|(index, send)| {
                usize::from(send.sequence) != index + 1
                    || !phases.contains(&send.phase)
                    || !valid_uuid(&send.request_id)
                    || !is_hash(&send.request_fingerprint)
                    || instant_millis(&send.debited_at).is_none()
                    || match (&send.status, &send.responded_at) {
                        (None, None) => false,
                        (Some(status), Some(at)) => {
                            !(200..=299).contains(status) || instant_millis(at).is_none()
                        }
                        _ => true,
                    }
            })
        {
            return None;
        }
        Some(Self {
            open,
            request,
            sends,
            expires_at: instant_millis(&string(fields.get("expiresAt")?)?)?,
            fields,
        })
    }

    fn apply(
        &self,
        binding: &CountCaptureRequestBinding<'_>,
        change: CountCaptureChange<'_>,
        now: i64,
        stamp: &str,
    ) -> Option<(Box<RawValue>, CountCaptureJournalResult)> {
        use CountCaptureJournalResult::{Debited, Finished, Recorded};
        let request = self.request.as_ref()?;
        if self.expires_at <= now
            || request.request_id != binding.request_id
            || request.phase != binding.phase
        {
            return None;
        }
        let at = to_raw_value(stamp).ok()?;
        let mut fields = self.fields.clone();
        let serialized_sends;
        let planner_reads;
        let windows;
        let bootstrap_period;
        let bootstrap_usage;
        let outcome = match change {
            CountCaptureChange::RecordBaseline(baseline) => {
                if binding.phase != CountCapturePhase::Baseline
                    || fields["baseline"].get() != "null"
                    || !crate::capture_schema::baseline(baseline)
                {
                    return None;
                }
                let selection = object(object(baseline)?["selection"])?;
                if string(selection["scopeRecordId"])? != string(fields["scopeRecordId"])? {
                    return None;
                }
                fields.insert("baseline".to_owned(), baseline);
                Recorded
            }
            CountCaptureChange::RecordBootstrapPeriod(decision) => {
                let planned = self.bootstrap_planned(binding)?;
                let ledger = object(fields["periodLedger"])?;
                if ledger["decision"].get() != "null"
                    || ledger["terminal"].get() != "null"
                    || !crate::capture_schema::period_decision(decision)
                {
                    return None;
                }
                let parts = object(decision)?;
                let host = object(fields["host"])?;
                if string(parts["runId"])? != string(host["dispatchId"])?
                    || bounded_integer(parts["plannedCredits"], planned, planned).is_none()
                {
                    return None;
                }
                if parts["admitted"].get() == "true" {
                    if parts["reason"].get() != "null"
                        || parts["observedAt"].get() == "null"
                        || parts["period"].get() == "null"
                        || !fits_period(
                            bounded_integer(parts["consumedCredits"], 0, SAFE_INTEGER),
                            bounded_integer(parts["unreflectedCredits"], 0, SAFE_INTEGER),
                            planned,
                        )
                    {
                        return None;
                    }
                } else if !one_of(parts["reason"], &["usage-period-cap"]) {
                    return None;
                }
                bootstrap_period = to_raw_value(&serde_json::json!({
                    "plannedCredits": planned, "decision": decision, "terminal": null
                }))
                .ok()?;
                fields.insert("periodLedger".to_owned(), &bootstrap_period);
                Recorded
            }
            CountCaptureChange::RecordBootstrapUsage(authority) => {
                let planned = self.bootstrap_planned(binding)?;
                let ledger = object(fields["periodLedger"])?;
                let decision = object(ledger["decision"])?;
                if fields["usage"].get() != "null"
                    || !self.current_period(now)
                    || bounded_integer(ledger["plannedCredits"], planned, planned).is_none()
                    || bounded_integer(decision["plannedCredits"], planned, planned).is_none()
                    || string(decision["runId"])? != string(object(fields["host"])?["dispatchId"])?
                    || !is_hash(&authority.fingerprint)
                    || !authority.allowed
                    || authority.headroom? < MAX_SENDS as u32
                {
                    return None;
                }
                bootstrap_usage = to_raw_value(&serde_json::json!({
                    "recordedAt": stamp,
                    "state": if self.sends.is_empty() { "skipped" } else { "persisted" },
                    "required": MAX_SENDS,
                    "authority": authority
                }))
                .ok()?;
                fields.insert("usage".to_owned(), &bootstrap_usage);
                Recorded
            }
            CountCaptureChange::ApproveAcquisition {
                quote_id,
                fingerprint,
            } => {
                if binding.phase != CountCapturePhase::Acquisition
                    || fields["approvalAt"].get() != "null"
                {
                    return None;
                }
                let quote = self.current_quote(now)?;
                let notice = object(fields["finalNotice"])?;
                if !one_of(quote["quoteId"], &[quote_id])
                    || !one_of(quote["fingerprint"], &[fingerprint])
                    || notice["readBackAt"].get() == "null"
                {
                    return None;
                }
                fields.insert("approvalAt".to_owned(), &at);
                Recorded
            }
            CountCaptureChange::Debit(send) => {
                let sequence = self.admit(binding, &send, now)?;
                let send = to_raw_value(&Send {
                    sequence,
                    request_id: binding.request_id.to_owned(),
                    phase: binding.phase,
                    category: send.category,
                    usage: send.usage,
                    request_fingerprint: send.request_fingerprint.to_owned(),
                    debited_at: stamp.to_owned(),
                    status: None,
                    responded_at: None,
                })
                .ok()?;
                let mut sends: Vec<&RawValue> = from_str(fields["sends"].get()).ok()?;
                sends.push(&send);
                serialized_sends = to_raw_value(&sends).ok()?;
                fields.insert("sends".to_owned(), &serialized_sends);
                Debited(sequence)
            }
            CountCaptureChange::Result { sequence, status } => {
                let index = usize::from(sequence.checked_sub(1)?);
                let send = self.sends.get(index)?;
                if send.request_id != binding.request_id
                    || send.status.is_some()
                    || !(200..=299).contains(&status)
                {
                    return None;
                }
                let original: Vec<&RawValue> = from_str(fields["sends"].get()).ok()?;
                let response = to_raw_value(&status).ok()?;
                let mut updated = object(original[index])?;
                updated.insert("status".to_owned(), &response);
                updated.insert("respondedAt".to_owned(), &at);
                let updated = to_raw_value(&updated).ok()?;
                let mut sends = original;
                sends[index] = &updated;
                serialized_sends = to_raw_value(&sends).ok()?;
                fields.insert("sends".to_owned(), &serialized_sends);
                Recorded
            }
            CountCaptureChange::RetainAcquisition(result) => {
                if binding.phase != CountCapturePhase::Acquisition {
                    return None;
                }
                self.completed_acquisition(binding.request_id, result, now)?;
                fields.insert("acquisition".to_owned(), result);
                Recorded
            }
            CountCaptureChange::RetainPlannerRead(result) => {
                planner_reads = self.append_planner_read(binding, result)?;
                fields.insert("reads".to_owned(), &planner_reads);
                Recorded
            }
            CountCaptureChange::Finish => {
                if self
                    .sends
                    .iter()
                    .any(|send| send.request_id == binding.request_id && send.status.is_none())
                {
                    return None;
                }
                let mut rows: Vec<Window<'_>> = match fields.get("windows") {
                    Some(windows) => from_str(windows.get()).ok()?,
                    None => vec![],
                };
                if let Some(window) = rows.last_mut() {
                    window.ended_at = &at;
                }
                windows = to_raw_value(&rows).ok()?;
                fields.insert("windows".to_owned(), &windows);
                fields.insert("request".to_owned(), null());
                Finished
            }
            CountCaptureChange::Stop => return None,
        };
        Some((to_raw_value(&fields).ok()?, outcome))
    }

    fn bootstrap_planned(&self, binding: &CountCaptureRequestBinding<'_>) -> Option<u64> {
        use CountCapturePhase::Bootstrap;
        if binding.phase != Bootstrap
            || self.sends.len() > Bootstrap.cap()
            || self.sends.iter().any(|send| {
                send.phase != Bootstrap
                    || send.request_id != binding.request_id
                    || send.status.is_none()
            })
        {
            return None;
        }
        Some(bootstrap_planned_credits(!self.sends.is_empty()))
    }

    fn begin(
        &self,
        binding: &CountCaptureRequestBinding<'_>,
        now: i64,
        stamp: &str,
    ) -> Option<Box<RawValue>> {
        use CountCapturePhase::{Baseline, Bootstrap};
        let phase = binding.phase;
        let mut phases: Vec<CountCapturePhase> = from_str(self.fields["phases"].get()).ok()?;
        if self.expires_at <= now
            || self.request.is_some()
            || phases.last().is_some_and(|last| phase <= *last)
            || (phase != Baseline && self.fields["notice"].get() == "null")
            || (phase > Bootstrap && self.fields["usage"].get() == "null")
        {
            return None;
        }
        phases.push(phase);
        let request =
            to_raw_value(&serde_json::json!({"requestId":binding.request_id,"phase":phase}))
                .ok()?;
        let window =
            to_raw_value(&serde_json::json!({"phase":phase,"startedAt":stamp,"endedAt":null}))
                .ok()?;
        let mut windows: Vec<&RawValue> = from_str(self.fields["windows"].get()).ok()?;
        windows.push(&window);
        let phases = to_raw_value(&phases).ok()?;
        let windows = to_raw_value(&windows).ok()?;
        let mut fields = self.fields.clone();
        fields.insert("request".to_owned(), &request);
        fields.insert("phases".to_owned(), &phases);
        fields.insert("windows".to_owned(), &windows);
        let next = to_raw_value(&fields).ok()?;
        crate::capture_schema::envelope(&next)?;
        Some(next)
    }

    fn initial_notice(&self, now: i64, stamp: &str) -> Option<(Box<RawValue>, Box<RawValue>)> {
        use CountCapturePhase::{Acquisition, Bootstrap, PreConfirm, Preview};
        let mut fields = self.fields.clone();
        let baseline = fields["baseline"];
        let phases: Vec<CountCapturePhase> = from_str(fields["phases"].get()).ok()?;
        if self.expires_at <= now
            || self.request.is_some()
            || fields["notice"].get() != "null"
            || phases.len() != 1
        {
            return None;
        }
        let body = to_raw_value(&serde_json::json!({
            "kind":"initial","environment":"staging","selection":object(baseline)?["selection"],"host":fields["host"],
            "caps":{"count":Acquisition.cap(),"usage":MAX_SENDS-Acquisition.cap(),"total":MAX_SENDS,
                "bootstrap":Bootstrap.cap(),"preview":Preview.cap(),"preConfirm":PreConfirm.cap(),"otherProviders":0},
            "overage":"refused","countDebits":"separate-from-batch-reservation",
            "baselineFingerprint":count_fingerprint(baseline).ok()?
        })).ok()?;
        let notice = to_raw_value(&serde_json::json!({
            "recordedAt":stamp,"fingerprint":count_fingerprint(&body).ok()?,"body":body
        }))
        .ok()?;
        fields.insert("notice".to_owned(), &notice);
        let next = to_raw_value(&fields).ok()?;
        crate::capture_schema::envelope(&next)?;
        Some((next, notice))
    }

    fn quote_readback(
        &self,
        expected: &str,
        now: i64,
        stamp: &str,
    ) -> Option<(Box<RawValue>, Box<RawValue>)> {
        if self.request.is_some()
            || self.fields["quoteReadBackAt"].get() != "null"
            || count_fingerprint(self.fields["quote"]).ok()?.as_str() != expected
        {
            return None;
        }
        self.current_quote(now)?;
        let at = to_raw_value(stamp).ok()?;
        let mut next = self.fields.clone();
        next.insert("quoteReadBackAt".to_owned(), &at);
        let next = to_raw_value(&next).ok()?;
        crate::capture_schema::envelope(&next)?;
        Some((next, self.fields["quote"].to_owned()))
    }

    fn current_quote(&self, now: i64) -> Option<Fields<'_>> {
        let raw = self.fields["quote"];
        if self.expires_at <= now {
            return None;
        }
        let quote = object(raw)?;
        let baseline = object(self.fields["baseline"])?;
        let capture_selection = object(baseline["selection"])?;
        let scope = string(self.fields["scopeRecordId"])?;
        let selection =
            to_raw_value(&serde_json::json!({"mode":"ids","scopeRecordIds":[scope]})).ok()?;
        if !one_of(quote["state"], &["quoted"])
            || instant_millis(&string(quote["expiresAt"])?)? < now
            || count_fingerprint(quote["selection"]).ok()? != count_fingerprint(&selection).ok()?
        {
            return None;
        }
        let targets: Vec<Fields<'_>> = from_str(quote["targets"].get()).ok()?;
        let [first, second] = targets.as_slice() else {
            return None;
        };
        if string(object(first["query"])?["kind"])? == string(object(second["query"])?["kind"])? {
            return None;
        }
        let missing = targets
            .iter()
            .filter(|target| target["source"].get() == "null")
            .count() as u64;
        let cap = CountCapturePhase::Acquisition.cap() as u64;
        let buffer =
            (CountCapturePhase::Preview.cap() + CountCapturePhase::PreConfirm.cap()) as u64;
        let authority = object(quote["authority"])?;
        if bounded_integer(quote["plannedCredits"], missing, missing).is_none()
            || bounded_integer(quote["cap"], missing, missing).is_none()
            || missing > cap
            || authority["allowed"].get() != "true"
            || bounded_integer(authority["headroom"], missing + buffer, i32::MAX as u64).is_none()
        {
            return None;
        }
        let units: Vec<Fields<'_>> = from_str(baseline["units"].get()).ok()?;
        let revision = string(capture_selection["accountRevision"])?;
        for target in &targets {
            let query = object(target["query"])?;
            let unit = match string(query["kind"])?.as_str() {
                "cards" => CountCaptureUnit::Cards,
                "sealed" => CountCaptureUnit::Sealed,
                _ => return None,
            };
            let key = string(&to_raw_value(&unit).ok()?)?;
            let unit = units.iter().find(|unit| one_of(unit["unitKey"], &[&key]))?;
            if !one_of(target["scopeRecordId"], &[&scope])
                || target["blocked"].get() != "false"
                || !one_of(query["accountRevision"], &[&revision])
                || !one_of(query["environment"], &["staging"])
                || !one_of(query["productDomain"], &["one-piece"])
                || !one_of(query["parentValue"], &["OP01"])
                || !one_of(query["languageCode"], &["en"])
                || !one_of(query["unitKey"], &[&key])
                || string(query["profileKey"])? != string(unit["profileKey"])?
                || string(query["profileVersion"])? != string(unit["profileVersion"])?
            {
                return None;
            }
            if target["source"].get() != "null" && !current_target_evidence(target, now) {
                return None;
            }
        }
        Some(quote)
    }

    fn final_notice(
        &self,
        expected: &str,
        now: i64,
        stamp: &str,
    ) -> Option<(Box<RawValue>, Box<RawValue>)> {
        use CountCapturePhase::{PreConfirm, Preview};
        if self.request.is_some()
            || self.fields["quoteReadBackAt"].get() == "null"
            || self.fields["finalNotice"].get() != "null"
            || count_fingerprint(self.fields["quote"]).ok()?.as_str() != expected
        {
            return None;
        }
        let quote = self.current_quote(now)?;
        let mut usage = object(self.fields["quoteUsage"])?;
        let observed = instant_millis(&string(usage["observedAt"])?)?;
        let age = to_raw_value(&now.checked_sub(observed)?).ok()?;
        usage.insert("ageMs".to_owned(), &age);
        let planned = bounded_integer(quote["plannedCredits"], 0, 2)?;
        let targets: Vec<&RawValue> = from_str(quote["targets"].get()).ok()?;
        let mut planned_kinds = Vec::new();
        let mut reused = Vec::new();
        for raw in targets {
            let target = object(raw)?;
            if target["source"].get() == "null" {
                planned_kinds.push(object(target["query"])?["kind"]);
            } else {
                reused.push(raw);
            }
        }
        let body = to_raw_value(&serde_json::json!({
            "quoteId":quote["quoteId"],"fingerprint":quote["fingerprint"],
            "membershipFingerprint":quote["membershipFingerprint"],"authority":quote["authority"],
            "expiresAt":quote["expiresAt"],"plannedCount":quote["plannedCredits"],"serverCap":quote["cap"],
            "perKindBound":1,"plannedKinds":planned_kinds,"reused":reused,"usage":usage,
            "remainingPreview":Preview.cap(),"remainingPreConfirm":PreConfirm.cap(),
            "remainingTotal":planned + (Preview.cap() + PreConfirm.cap()) as u64,
            "host":self.fields["host"],"countDebits":"separate-from-batch-reservation"
        })).ok()?;
        let notice = to_raw_value(&serde_json::json!({
            "recordedAt":stamp,"fingerprint":count_fingerprint(&body).ok()?,
            "readBackAt":null,"body":body
        }))
        .ok()?;
        let mut next = self.fields.clone();
        next.insert("finalNotice".to_owned(), &notice);
        let next = to_raw_value(&next).ok()?;
        crate::capture_schema::envelope(&next)?;
        Some((next, notice))
    }

    fn acknowledge_final_notice(
        &self,
        recorded: &RawValue,
        now: i64,
        stamp: &str,
    ) -> Option<(Box<RawValue>, Box<RawValue>)> {
        let retained = self.fields["finalNotice"];
        if self.expires_at <= now || !same_capture_json(retained, recorded) {
            return None;
        }
        let mut notice = object(retained)?;
        if notice["readBackAt"].get() != "null"
            || string(notice["fingerprint"])? != count_fingerprint(notice["body"]).ok()?
        {
            return None;
        }
        let at = to_raw_value(stamp).ok()?;
        notice.insert("readBackAt".to_owned(), &at);
        let notice = to_raw_value(&notice).ok()?;
        let mut next = self.fields.clone();
        next.insert("finalNotice".to_owned(), &notice);
        let next = to_raw_value(&next).ok()?;
        crate::capture_schema::envelope(&next)?;
        Some((next, notice))
    }

    fn append_planner_read(
        &self,
        binding: &CountCaptureRequestBinding<'_>,
        result: &RawValue,
    ) -> Option<Box<RawValue>> {
        use crate::capture_schema::planner;
        let phase = match binding.phase {
            CountCapturePhase::Preview => "preview",
            CountCapturePhase::PreConfirm => "pre-confirm",
            _ => return None,
        };
        if !planner::read(result) {
            return None;
        }
        let result_fields = object(result)?;
        let mut prior: Vec<&RawValue> = from_str(self.fields["reads"].get()).ok()?;
        let matches_history = match (binding.phase, prior.as_slice()) {
            (CountCapturePhase::Preview, []) => true,
            (CountCapturePhase::PreConfirm, [preview]) => {
                let preview = object(preview)?;
                one_of(preview["phase"], &["preview"])
                    && same_capture_json(
                        result_fields["comparedFingerprint"],
                        preview["planFingerprint"],
                    )
            }
            _ => false,
        };
        let plan = object(result_fields["plan"])?;
        let quote = object(self.fields["quote"])?;
        if !matches_history
            || !one_of(result_fields["requestId"], &[binding.request_id])
            || !one_of(result_fields["phase"], &[phase])
            || !same_capture_json(plan["selection"], quote["selection"])
            || !same_capture_json(plan["budget"], self.fields["budget"])
        {
            return None;
        }
        let baseline = object(self.fields["baseline"])?;
        planner::matches_baseline(&plan, &baseline, self.fields["scopeRecordId"])?;
        prior.push(result);
        to_raw_value(&prior).ok()
    }

    fn completed_acquisition(&self, request_id: &str, result: &RawValue, now: i64) -> Option<()> {
        let quote = object(self.fields["quote"])?;
        let result = object(result)?;
        let mut sends = 0;
        for send in self
            .sends
            .iter()
            .filter(|send| send.request_id == request_id)
        {
            send.status?;
            sends += 1;
        }
        if bounded_integer(quote["plannedCredits"], sends, sends).is_none()
            || !crate::schema::quote(&result)
            || !one_of(result["state"], &["complete"])
            || ["quoteId", "fingerprint", "membershipFingerprint"]
                .into_iter()
                .any(|key| string(result[key]) != string(quote[key]))
            || ["cap", "plannedCredits", "selection"]
                .into_iter()
                .any(|key| !same_capture_json(result[key], quote[key]))
        {
            return None;
        }
        let targets: Vec<Fields<'_>> = from_str(result["targets"].get()).ok()?;
        let original: Vec<Fields<'_>> = from_str(quote["targets"].get()).ok()?;
        let [first, second] = targets.as_slice() else {
            return None;
        };
        for (target, prior) in [(first, original.first()?), (second, original.get(1)?)] {
            if target["blocked"].get() != "false"
                || !same_capture_json(target["query"], prior["query"])
                || !current_target_evidence(target, now)
            {
                return None;
            }
        }
        Some(())
    }

    fn admit(
        &self,
        binding: &CountCaptureRequestBinding<'_>,
        send: &CountCapturePossibleSend<'_>,
        at: i64,
    ) -> Option<u8> {
        use CountCaptureCategory::Usage;
        use CountCapturePhase::{Acquisition, Bootstrap};
        use CountCapturePurpose::{Bootstrap as InitialUsage, PlanImport, Readiness};
        let phase = binding.phase;
        if !is_hash(send.request_fingerprint)
            || self.sends.iter().any(|send| send.status.is_none())
            || self.sends.len() >= MAX_SENDS
            || (phase != Bootstrap && !self.current_period(at))
        {
            return None;
        }
        let in_phase = || self.sends.iter().filter(|send| send.phase == phase);
        if in_phase().count() >= phase.cap() {
            return None;
        }
        if phase == Acquisition {
            if send.category == Usage
                || send.usage.is_some()
                || in_phase().any(|entry| entry.category == send.category)
                || !self.admitted_quote_target(send, in_phase().count())
            {
                return None;
            }
        } else {
            let usage = send.usage?;
            if send.category != Usage
                || !match (phase, usage.purpose, usage.unit_key) {
                    (Bootstrap, InitialUsage, None) => true,
                    (Bootstrap, _, _) => false,
                    (_, Readiness, None) | (_, PlanImport, Some(_)) => true,
                    _ => false,
                }
                || in_phase().any(|entry| entry.usage == Some(usage))
            {
                return None;
            }
        }
        Some(self.sends.len() as u8 + 1)
    }

    fn current_period(&self, at: i64) -> bool {
        (|| {
            let ledger = object(self.fields.get("periodLedger")?)?;
            let decision = object(ledger.get("decision")?)?;
            let period = object(decision.get("period")?)?;
            let observed = instant_millis(&string(decision.get("observedAt")?)?)?;
            let ends = instant_millis(&string(period.get("endsAt")?)?)?;
            let planned = bounded_integer(
                decision.get("plannedCredits")?,
                0,
                crate::preparation::SAFE_INTEGER,
            )?;
            Some(
                decision.get("admitted")?.get() == "true"
                    && ledger.get("terminal")?.get() == "null"
                    && (0..=FRESH_MS).contains(&at.checked_sub(observed)?)
                    && at < ends
                    && (self.sends.len() as u64) < planned,
            )
        })() == Some(true)
    }

    fn admitted_quote_target(&self, send: &CountCapturePossibleSend<'_>, in_phase: usize) -> bool {
        let Some(quote) = self
            .fields
            .get("quote")
            .filter(|quote| quote.get() != "null")
        else {
            // Earlier same-schema captures have no bound quote.
            return true;
        };
        (|| {
            let quote = object(quote)?;
            let notice = object(self.fields.get("finalNotice")?)?;
            if string(notice.get("readBackAt")?).is_none()
                || string(self.fields.get("approvalAt")?).is_none()
                || in_phase as u64 >= bounded_integer(quote.get("cap")?, 0, 10_000)?
            {
                return Some(false);
            }
            let targets: Vec<&RawValue> = from_str(quote.get("targets")?.get()).ok()?;
            Some(targets.into_iter().any(|target| {
                (|| {
                    let target = object(target)?;
                    let query = object(target.get("query")?)?;
                    let kind: CountCaptureCategory = from_str(query.get("kind")?.get()).ok()?;
                    Some(
                        target.get("source")?.get() == "null"
                            && kind == send.category
                            && one_of(
                                query.get("requestFingerprint")?,
                                &[send.request_fingerprint],
                            ),
                    )
                })() == Some(true)
            }))
        })() == Some(true)
    }

    fn terminal_period(
        &self,
        at: impl FnOnce() -> Option<String>,
        complete: bool,
    ) -> Option<Option<Box<RawValue>>> {
        if self.fields["periodLedger"].get() == "null" {
            return Some(None);
        }
        let mut ledger = object(self.fields["periodLedger"])?;
        if ledger["terminal"].get() != "null" {
            return Some(None);
        }
        let outcome = if complete {
            "complete"
        } else if self.sends.iter().any(|send| send.status.is_none()) {
            "uncertain"
        } else {
            "refused"
        };
        let terminal = to_raw_value(&serde_json::json!({
            "outcome": outcome,
            "at": at()?,
            "unreflectedCredits": self.sends.len()
        }))
        .ok()?;
        ledger.insert("terminal".to_owned(), &terminal);
        Some(Some(to_raw_value(&ledger).ok()?))
    }

    fn stop(&self, at: &str) -> Option<Box<RawValue>> {
        let mut fields = self.fields.clone();
        fields.insert("status".to_owned(), from_str("\"stopped\"").ok()?);
        let ledger = self.terminal_period(|| Some(at.to_owned()), false)?;
        if let Some(ledger) = &ledger {
            fields.insert("periodLedger".to_owned(), ledger);
        }
        to_raw_value(&fields).ok()
    }

    fn seal(
        &self,
        request: &CountCaptureSealRequest<'_>,
        clock: impl Fn() -> Option<String>,
    ) -> Option<Box<RawValue>> {
        let mut fields = self.fields.clone();
        let frozen_at = to_raw_value(&clock()?).ok()?;
        let seal = to_raw_value(&serde_json::json!({
            "from": self.fields["status"],
            "runnerRunId": request.runner_run_id,
            "runnerRunAttempt": request.runner_run_attempt,
        }))
        .ok()?;
        if !crate::capture_schema::seal(&seal) {
            return None;
        }
        let reads: Vec<&RawValue> = from_str(fields["reads"].get()).ok()?;
        let complete =
            self.open && reads.len() == 2 && self.sends.iter().all(|send| send.status == Some(200));
        let ledger = self.terminal_period(clock, complete)?;
        fields.insert("status".to_owned(), from_str("\"frozen\"").ok()?);
        fields.insert("frozenAt".to_owned(), &frozen_at);
        fields.insert("seal".to_owned(), &seal);
        if let Some(ledger) = &ledger {
            fields.insert("periodLedger".to_owned(), ledger);
        }
        to_raw_value(&fields).ok()
    }
}

fn object(raw: &RawValue) -> Option<Fields<'_>> {
    from_str(raw.get()).ok()
}
fn is_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn null() -> &'static RawValue {
    from_str("null").expect("fixed JSON null")
}
