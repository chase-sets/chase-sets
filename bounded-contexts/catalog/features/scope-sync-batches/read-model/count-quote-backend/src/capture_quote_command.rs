//! Zero-send quote readback and final notice for an authenticated staging capture session.

use std::future::Future;

use serde_json::{
    json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CaptureBaselineReadError, CaptureBaselineReads, CaptureBaselineRuntime, CountAccountSlot,
    CountCaptureJournalError, CountCaptureJournalFailure, CountCaptureOwnerKey, CountCapturePhase,
    CountCaptureRunKey, MatchedCaptureQuote, QuoteId, QuoteOwner, ReadRetainedQuoteError,
    RetainedQuoteReads,
    capture_baseline::{configured_staging_slot, read_capture_roster},
    capture_journal::{
        acknowledge_count_capture_final_notice, committed_final_notice_matches,
        record_count_capture_final_notice, select_active_owned_capture, stop_owned_capture_local,
    },
    capture_schema::{envelope, object},
    count_fingerprint,
    preparation::bounded_integer,
    read_retained_quote, record_count_capture_quote_readback,
    schema::string,
};

pub trait CaptureQuoteReadbackRuntime:
    CaptureBaselineRuntime + RetainedQuoteReads<Error = <Self as CaptureBaselineReads>::Error>
{
    fn read_owned_capture_runs(
        &self,
        key: CountCaptureOwnerKey<'_>,
    ) -> impl Future<Output = Result<Vec<Box<RawValue>>, <Self as CaptureBaselineReads>::Error>>;
}

pub trait CaptureFinalNoticeRuntime: CaptureQuoteReadbackRuntime {
    fn read_committed_final_notice_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, <Self as CaptureBaselineReads>::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureQuoteReadbackError<E> {
    Refused,
    OwnerRead(E),
    RosterRead(CaptureBaselineReadError<E>),
    AuthorityRead(E),
    QuoteRead(ReadRetainedQuoteError<E>),
    OpenJournal(E),
    Record(CountCaptureJournalError<E>),
    ReadCommittedNotice(E),
    UnusableCommittedNotice,
    OpenNoticeReadback(E),
    NoticeReadback(CountCaptureJournalError<E>),
    StopOpen(E),
    Stop(CountCaptureJournalError<E>),
}

/// The authenticated staging Admin host supplies both identities from the
/// same admitted session and event-store context. Neither can come from the
/// HTTP request body. The host does not supply a quote, run ID, or roster.
pub async fn run_count_capture_quote_readback<R: CaptureQuoteReadbackRuntime>(
    runtime: &mut R,
    slot: &CountAccountSlot,
    account_revision: &str,
    owner_hash: &str,
    quote_owner: &QuoteOwner,
) -> Result<Box<RawValue>, CaptureQuoteReadbackError<<R as CaptureBaselineReads>::Error>> {
    use CaptureQuoteReadbackError::*;
    let (run_id, snapshot) =
        read_active_owned_capture(runtime, slot, account_revision, owner_hash).await?;
    let result = async {
        let matched = match_current_quote(
            runtime,
            slot,
            account_revision,
            owner_hash,
            quote_owner,
            &run_id,
            &snapshot,
        )
        .await?;
        let tx = runtime.journal_transaction().await.map_err(OpenJournal)?;
        let recorded = record_count_capture_quote_readback(tx, slot, &matched)
            .await
            .map_err(Record)?;
        to_raw_value(&json!({"quote": recorded})).map_err(|_| Refused)
    }
    .await;
    stop_definite_failure(runtime, slot, &run_id, owner_hash, result).await
}

/// Retain the final pre-spend notice and acknowledge only its exact committed
/// readback. A lost commit acknowledgement is not permission to try again.
pub async fn run_count_capture_final_notice<R: CaptureFinalNoticeRuntime>(
    runtime: &mut R,
    slot: &CountAccountSlot,
    account_revision: &str,
    owner_hash: &str,
    quote_owner: &QuoteOwner,
) -> Result<Box<RawValue>, CaptureQuoteReadbackError<<R as CaptureBaselineReads>::Error>> {
    use CaptureQuoteReadbackError::*;
    let (run_id, snapshot) =
        read_active_owned_capture(runtime, slot, account_revision, owner_hash).await?;
    let result = async {
        let matched = match_current_quote(
            runtime,
            slot,
            account_revision,
            owner_hash,
            quote_owner,
            &run_id,
            &snapshot,
        )
        .await?;
        let tx = runtime.journal_transaction().await.map_err(OpenJournal)?;
        let recorded = record_count_capture_final_notice(tx, slot, &matched)
            .await
            .map_err(Record)?;
        let committed = runtime
            .read_committed_final_notice_run(CountCaptureRunKey(&run_id))
            .await
            .map_err(ReadCommittedNotice)?
            .ok_or(UnusableCommittedNotice)?;
        if !committed_final_notice_matches(&committed, &run_id, owner_hash, &recorded) {
            return Err(UnusableCommittedNotice);
        }
        let tx = runtime
            .journal_transaction()
            .await
            .map_err(OpenNoticeReadback)?;
        let notice = acknowledge_count_capture_final_notice(tx, slot, &matched, &recorded)
            .await
            .map_err(NoticeReadback)?;
        to_raw_value(&json!({"notice":notice})).map_err(|_| Refused)
    }
    .await;
    stop_definite_failure(runtime, slot, &run_id, owner_hash, result).await
}

pub(crate) async fn read_active_owned_capture<R: CaptureQuoteReadbackRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    account_revision: &str,
    owner_hash: &str,
) -> Result<(String, Box<RawValue>), CaptureQuoteReadbackError<<R as CaptureBaselineReads>::Error>>
{
    use CaptureQuoteReadbackError::*;
    if !configured_staging_slot(slot, account_revision)
        || !to_raw_value(owner_hash).is_ok_and(|value| crate::schema::hex64(&value))
    {
        return Err(Refused);
    }
    let rows = runtime
        .read_owned_capture_runs(CountCaptureOwnerKey(owner_hash))
        .await
        .map_err(OwnerRead)?;
    let (run_id, snapshot) =
        select_active_owned_capture(&rows, owner_hash, runtime.now_unix_ms()).ok_or(Refused)?;
    Ok((run_id, snapshot.to_owned()))
}

async fn stop_definite_failure<R: CaptureQuoteReadbackRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    run_id: &str,
    owner_hash: &str,
    result: Result<Box<RawValue>, CaptureQuoteReadbackError<<R as CaptureBaselineReads>::Error>>,
) -> Result<Box<RawValue>, CaptureQuoteReadbackError<<R as CaptureBaselineReads>::Error>> {
    use CaptureQuoteReadbackError::*;
    // The transition already refused under lock (including a foreign reload),
    // or its outcome is ambiguous. Never replay that write.
    if matches!(
        &result, Err(Record(error) | NoticeReadback(error))
        if !matches!(error, CountCaptureJournalError::Failed(CountCaptureJournalFailure::Storage(_)))
    ) {
        return result;
    }
    let Err(cause) = result else { return result };
    // A definite local failure stops the selected run after rechecking
    // ownership under lock, without attempting either write again.
    let tx = runtime.journal_transaction().await.map_err(StopOpen)?;
    stop_owned_capture_local(tx, slot, run_id, owner_hash)
        .await
        .map_err(Stop)?;
    Err(cause)
}

pub(crate) async fn require_unchanged_capture_roster<R: CaptureQuoteReadbackRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    account_revision: &str,
    snapshot: &RawValue,
) -> Result<(), CaptureQuoteReadbackError<<R as CaptureBaselineReads>::Error>> {
    use CaptureQuoteReadbackError::*;
    let run = envelope(snapshot).ok_or(Refused)?;
    let scope = string(run["scopeRecordId"]).ok_or(Refused)?;
    let roster = read_capture_roster(runtime, slot, &scope, account_revision)
        .await
        .map_err(RosterRead)?;
    let baseline = object(run["baseline"]).ok_or(Refused)?;
    let old_roster =
        to_raw_value(&json!({"selection":baseline["selection"],"units":baseline["units"]}))
            .map_err(|_| Refused)?;
    let new_roster = to_raw_value(&roster).map_err(|_| Refused)?;
    if count_fingerprint(&old_roster).map_err(|_| Refused)?
        != count_fingerprint(&new_roster).map_err(|_| Refused)?
    {
        return Err(Refused);
    }
    Ok(())
}

pub(crate) async fn match_current_quote<R: CaptureQuoteReadbackRuntime>(
    runtime: &mut R,
    slot: &CountAccountSlot,
    account_revision: &str,
    owner_hash: &str,
    quote_owner: &QuoteOwner,
    run_id: &str,
    snapshot: &RawValue,
) -> Result<MatchedCaptureQuote, CaptureQuoteReadbackError<<R as CaptureBaselineReads>::Error>> {
    use CaptureQuoteReadbackError::*;
    let run = envelope(snapshot).ok_or(Refused)?;
    let quote = object(run["quote"]).ok_or(Refused)?;
    require_unchanged_capture_roster(runtime, slot, account_revision, snapshot).await?;
    let retained_authority = runtime
        .read_retained_count_authority(slot)
        .await
        .map_err(AuthorityRead)?;
    let current = object(&retained_authority).ok_or(Refused)?;
    let quoted = object(quote["authority"]).ok_or(Refused)?;
    let credits = bounded_integer(quote["plannedCredits"], 0, 10_000).ok_or(Refused)?;
    let later = (CountCapturePhase::Preview.cap() + CountCapturePhase::PreConfirm.cap()) as u64;
    if current.get("allowed").ok_or(Refused)?.get() != "true"
        || string(current.get("fingerprint").ok_or(Refused)?).ok_or(Refused)?
            != string(quoted["fingerprint"]).ok_or(Refused)?
        || bounded_integer(
            current.get("headroom").ok_or(Refused)?,
            credits + later,
            i32::MAX as u64,
        )
        .is_none()
    {
        return Err(Refused);
    }
    let id = string(quote["quoteId"]).ok_or(Refused)?;
    let id = QuoteId::parse(&id).ok_or(Refused)?;
    let retained = read_retained_quote(runtime, slot, quote_owner, id)
        .await
        .map_err(QuoteRead)?;
    MatchedCaptureQuote::from_owned_read(
        snapshot,
        run_id,
        owner_hash,
        &retained,
        runtime.now_unix_ms(),
    )
    .ok_or(Refused)
}
