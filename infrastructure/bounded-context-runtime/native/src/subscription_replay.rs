use std::future::Future;
use std::num::{NonZeroU64, NonZeroUsize};

use chase_sets_event_core_postgres_read_model::{
    EventPage, EventPageInput, EventPageRefusal, EventPageStatement, GapSafeEventStoreHead,
    ReadEventStoreHeadError, read_gap_safe_event_store_head,
};

use crate::subscription_page_transaction::{
    PageOutcome, PageSpan, attempt_page, defer_known_if_blocked,
};
use crate::{
    ApplicationError, ApplicationFailureKind, ApplicationLease, AppliedSubscriptionEvent,
    ApplySubscriptionEventCause, ApplySubscriptionEventError, CheckpointOperation,
    CheckpointRecoveryReadError, CheckpointRecoveryRow, CheckpointWriteError, FencedCheckpoint,
    MatchedSubscriptionEvent, MatchedSubscriptionEventError, QuarantineSubscriptionEventError,
    RecordedApplicationFailure, SubscriptionErrorPolicy, SubscriptionEvent, SubscriptionPoison,
    SubscriptionPoisonTarget, SubscriptionStreamTarget, apply_matched_subscription_event,
    load_checkpoint_recovery_state, quarantine_failed_subscription_event,
    record_subscription_application_failure,
};

const IDLE_CHECKPOINT_MIN_GAP: i64 = 100;
const IDLE_CHECKPOINT_HEARTBEAT_MS: i64 = 60_000;
const APPLICATION_AGE_MS: &str = r#"SELECT EXTRACT(EPOCH FROM (now() - started_at)) * 1000 AS age_ms
     FROM event_subscription_applications
     WHERE projection_key = $1
       AND event_id = $2"#;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PreparedSubscriptionReplay<'a> {
    key: &'a str,
    stored_checkpoint: Option<i64>,
    source_head: GapSafeEventStoreHead,
}

impl<'a> PreparedSubscriptionReplay<'a> {
    pub fn after_global_position(self) -> i64 {
        self.stored_checkpoint.unwrap_or(0)
    }

    pub fn source_head(self) -> GapSafeEventStoreHead {
        self.source_head
    }

    /// Read an all-tenant worker subscription page. Both source operations
    /// must use the same event store. Keep the earlier head for status/idle
    /// checkpointing, but recapture the head for this page like readAll does.
    pub async fn read_page<T, E>(
        self,
        selection: SubscriptionPageSelection<'_>,
        mut lease_active: impl FnMut() -> bool,
        read_head: impl AsyncFnOnce(&'static str, i64, &'static str) -> Result<Option<String>, E>,
        read_events: impl AsyncFnOnce(EventPageStatement<'_>) -> Result<Vec<T>, E>,
    ) -> Result<SubscriptionReplayPage<'a, T>, ReadSubscriptionPageError<E>> {
        use ReadSubscriptionPageError::{
            Events, LeaseLost, Refused, SourceHead, SourceHeadRegressed,
        };
        if !lease_active() {
            return Err(LeaseLost);
        }
        let page = EventPage::new(EventPageInput {
            after: self.after_global_position(),
            through: None,
            tenant_id: None,
            event_types: selection.event_types,
            stream_prefixes: selection.stream_prefixes,
            limit: selection.limit,
        })
        .map_err(Refused)?;
        let head = read_gap_safe_event_store_head(read_head)
            .await
            .map_err(SourceHead)?;
        if !lease_active() {
            return Err(LeaseLost);
        }
        if head.global_position() < self.source_head.global_position() {
            return Err(SourceHeadRegressed);
        }
        let events = read_events(page.at(head).map_err(Refused)?)
            .await
            .map_err(Events)?;
        if !lease_active() {
            return Err(LeaseLost);
        }
        Ok(SubscriptionReplayPage {
            replay: self,
            page_head: head,
            limit: selection.limit,
            cut: false,
            events,
        })
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct SubscriptionReplayPage<'a, T> {
    replay: PreparedSubscriptionReplay<'a>,
    page_head: GapSafeEventStoreHead,
    limit: u16,
    cut: bool,
    events: Vec<T>,
}

impl<'a, T> SubscriptionReplayPage<'a, T> {
    /// The source holds more events up to its head than the reader took for this page, so
    /// a page below its limit does not mean that the subscription is caught up.
    pub fn cut_short(self) -> Self {
        Self { cut: true, ..self }
    }

    pub fn into_events(self) -> Vec<T> {
        self.events
    }

    pub fn into_idle(self) -> Result<IdleSubscriptionReplay<'a>, Self> {
        if self.events.is_empty() {
            Ok(IdleSubscriptionReplay(self.replay))
        } else {
            Err(self)
        }
    }
}

pub trait SubscriptionPageTarget<T>:
    SubscriptionStreamTarget<T> + SubscriptionPoisonTarget<T>
{
    /// Execute checkpoint operations on one target connection. BEGIN must
    /// set deadlines and cancellation must roll back or discard the session.
    fn write_checkpoint(
        &mut self,
        op: CheckpointOperation<'_>,
    ) -> impl Future<Output = Result<u64, Self::Error>>;

    fn read_application_age_ms(
        &mut self,
        statement: &'static str,
        key: &str,
        event_id: &str,
    ) -> impl Future<Output = Result<Option<f64>, Self::Error>>;

    /// Asked before every event but the first: whether another may start in the
    /// time left. A page that is refused one ends as if it had been read that far.
    /// `shared_page` is true when the event joins an open transaction.
    fn may_start(&mut self, shared_page: bool) -> bool {
        let _ = shared_page;
        true
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ApplySubscriptionPageSettings<'a> {
    pub lease: SubscriptionCheckpointLease<'a>,
    pub policy: SubscriptionErrorPolicy,
    pub checkpoint_stride: NonZeroUsize,
    pub settle_idle_checkpoints: bool,
    pub target_context: &'a str,
    pub batch_bounded_cascades: bool,
    pub budget_escalation_ms: NonZeroU64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SubscriptionHandlerFailureKind {
    Permanent,
    Transient,
    /// Transient, for an event that waits for another projection: another try in the same
    /// pass would find that no further.
    Waiting,
    TransactionBudgetExceeded,
    /// The pass ran out of time, which says nothing about the event: it is
    /// neither recorded nor aged, and a later pass applies it from the start.
    OutOfTime,
}

#[derive(Clone, Copy, Debug)]
pub struct SubscriptionHandlerFailure<'a> {
    pub kind: SubscriptionHandlerFailureKind,
    pub message: &'a str,
    pub stack: Option<&'a str>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct AppliedSubscriptionPage {
    pub processed: u64,
    pub checkpoint_before_pass: i64,
    pub last_global_position: i64,
    pub last_checkpointed_global_position: i64,
    pub cascade_in_progress: bool,
}

#[derive(Debug, Eq, PartialEq)]
pub enum ApplySubscriptionPageError<E> {
    PageTransaction(crate::PageTransactionError<E>),
    LeaseLost,
    InvalidPage,
    InvalidCheckpointIdentity,
    Event(MatchedSubscriptionEventError<E>),
    RecordFailure(ApplySubscriptionEventError<E>),
    ReadFailureAge(E),
    Quarantine(QuarantineSubscriptionEventError<E>),
    Checkpoint(CheckpointWriteError<E>),
    Tail(IdleCheckpointError<E>),
}

impl<T: SubscriptionEvent> SubscriptionReplayPage<'_, T> {
    /// Apply the incumbent's individual-event path. The selector must use
    /// the registered handler and subscription filters. The classifier
    /// interprets errors only after confirmed rollback: a handler's for what
    /// becomes of its event, and one of its transaction or ledger only for
    /// whether the pass ran out of time.
    pub async fn apply_individually<D: SubscriptionPageTarget<T>>(
        self,
        db: &mut D,
        settings: ApplySubscriptionPageSettings<'_>,
        clock: &mut IdleCheckpointClock,
        now_ms: impl FnMut() -> i64,
        mut lease_active: impl FnMut() -> bool,
        should_apply: impl FnMut(&T) -> bool,
        classify: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailure<'e>,
    ) -> Result<AppliedSubscriptionPage, ApplySubscriptionPageError<D::Error>> {
        self.validate(settings, lease_active())?;
        self.individual_rows(
            db,
            settings,
            clock,
            now_ms,
            lease_active,
            should_apply,
            classify,
            Reached::nothing_after(self.replay.after_global_position()),
            async |_, db, row, lease, active| {
                apply_matched_subscription_event(
                    db,
                    self.replay.key,
                    row,
                    settings.policy,
                    lease,
                    active,
                )
                .await
            },
        )
        .await
    }

    /// Opt-in for projections, not reactions. A page larger than the checkpoint
    /// stride still takes the ordinary individual path.
    pub async fn apply_batched<D: crate::SubscriptionBatchTarget<T>>(
        self,
        db: &mut D,
        settings: ApplySubscriptionPageSettings<'_>,
        clock: &mut IdleCheckpointClock,
        now_ms: impl FnMut() -> i64,
        mut lease_active: impl FnMut() -> bool,
        mut should_apply: impl FnMut(&T) -> bool,
        mut classify: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailure<'e>,
    ) -> Result<AppliedSubscriptionPage, ApplySubscriptionPageError<D::Error>> {
        if self.events.len() > settings.checkpoint_stride.get() {
            return self
                .apply_individually(
                    db,
                    settings,
                    clock,
                    now_ms,
                    lease_active,
                    should_apply,
                    classify,
                )
                .await;
        }
        self.validate(settings, lease_active())?;
        let key = self.replay.key;
        let start = self.replay.after_global_position();
        let mut known = match attempt_page(
            db,
            key,
            &self.events,
            settings,
            PageSpan::Whole,
            &mut lease_active,
            &mut should_apply,
            &mut classify,
        )
        .await?
        {
            PageOutcome::Committed { incomplete, done } => {
                let mut reached = Reached::nothing_after(start);
                match incomplete {
                    Some(refreshed) => reached.processed = refreshed.max(1),
                    None => reached.through(&self.events[..done]),
                }
                return self
                    .finish(
                        db,
                        settings,
                        clock,
                        now_ms,
                        lease_active,
                        reached,
                        incomplete.is_some(),
                        done < self.events.len(),
                    )
                    .await;
            }
            PageOutcome::Individual { known } => known,
        };
        self.individual_rows(
            db,
            settings,
            clock,
            now_ms,
            lease_active,
            should_apply,
            classify,
            Reached::nothing_after(start),
            async |index, db, row, lease, active| {
                apply_or_fail(
                    &mut known,
                    index,
                    db,
                    key,
                    row,
                    settings.policy,
                    lease,
                    active,
                )
                .await
            },
        )
        .await
    }

    /// For reactions whose handlers only read and append. A transaction applies events
    /// in order and ends right after the first that appended something, so it holds at
    /// most one such event, as its last, and any number of others. The checkpoint
    /// follows each transaction. Once an event fails, those before it are applied
    /// again without it, its failure is recorded as `apply_individually` does, and
    /// whatever the pass still applies after it has a transaction of its own.
    pub async fn apply_to_outputs<D: crate::SubscriptionBatchTarget<T>>(
        self,
        db: &mut D,
        settings: ApplySubscriptionPageSettings<'_>,
        clock: &mut IdleCheckpointClock,
        now_ms: impl FnMut() -> i64,
        mut lease_active: impl FnMut() -> bool,
        mut should_apply: impl FnMut(&T) -> bool,
        mut classify: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailure<'e>,
    ) -> Result<AppliedSubscriptionPage, ApplySubscriptionPageError<D::Error>> {
        self.validate(settings, lease_active())?;
        let key = self.replay.key;
        let mut reached = Reached::nothing_after(self.replay.after_global_position());
        // The event that failed, by its place in the page, and why.
        let mut known: Option<(usize, D::Error)> = None;
        loop {
            let from = reached.events;
            let until = known.as_ref().map_or(self.events.len(), |(at, _)| *at);
            if from == until {
                break;
            }
            if from > 0 && !db.may_start(false) {
                return self
                    .finish(
                        db,
                        settings,
                        clock,
                        now_ms,
                        lease_active,
                        reached,
                        false,
                        true,
                    )
                    .await;
            }
            let outcome = attempt_page(
                db,
                key,
                &self.events[from..until],
                settings,
                PageSpan::ToOutput,
                &mut lease_active,
                &mut should_apply,
                &mut classify,
            );
            match outcome.await? {
                PageOutcome::Committed {
                    incomplete: Some(refreshed),
                    ..
                } => {
                    reached.processed = reached.processed.saturating_add(refreshed.max(1));
                    return self
                        .finish(
                            db,
                            settings,
                            clock,
                            now_ms,
                            lease_active,
                            reached,
                            true,
                            false,
                        )
                        .await;
                }
                PageOutcome::Committed { done, .. } => {
                    reached.through(&self.events[from..from + done]);
                    self.save(db, settings, &mut lease_active, &mut reached)
                        .await?;
                }
                // Another event than the first time, or none that is to blame: the rest
                // of the page has a transaction for each event.
                PageOutcome::Individual { .. } if known.is_some() => {
                    known = None;
                    break;
                }
                PageOutcome::Individual {
                    known: Some((at, e)),
                } => known = Some((from + at, e)),
                PageOutcome::Individual { known: None } => break,
            }
        }
        if reached.events == self.events.len() {
            return self
                .finish(
                    db,
                    settings,
                    clock,
                    now_ms,
                    lease_active,
                    reached,
                    false,
                    false,
                )
                .await;
        }
        self.individual_rows(
            db,
            settings,
            clock,
            now_ms,
            lease_active,
            should_apply,
            classify,
            reached,
            async |index, db, row, lease, active| {
                apply_or_fail(
                    &mut known,
                    index,
                    db,
                    key,
                    row,
                    settings.policy,
                    lease,
                    active,
                )
                .await
            },
        )
        .await
    }

    /// Saves the checkpoint of what stands.
    async fn save<D: SubscriptionPageTarget<T>>(
        &self,
        db: &mut D,
        settings: ApplySubscriptionPageSettings<'_>,
        lease_active: &mut impl FnMut() -> bool,
        reached: &mut Reached,
    ) -> Result<(), ApplySubscriptionPageError<D::Error>> {
        use ApplySubscriptionPageError::{Checkpoint, InvalidCheckpointIdentity};
        settings
            .lease
            .writer(self.replay.key, reached.position)
            .ok_or(InvalidCheckpointIdentity)?
            .persist(lease_active, async |op| db.write_checkpoint(op).await)
            .await
            .map_err(Checkpoint)?;
        reached.checkpointed = reached.position;
        Ok(())
    }

    fn validate<E>(
        &self,
        settings: ApplySubscriptionPageSettings<'_>,
        active: bool,
    ) -> Result<(), ApplySubscriptionPageError<E>> {
        use ApplySubscriptionPageError::{InvalidCheckpointIdentity, InvalidPage, LeaseLost};
        let lease = settings.lease;
        let key = self.replay.key;
        let start = self.replay.after_global_position();
        if !active {
            return Err(LeaseLost);
        }
        if lease.writer(key, start).is_none() || settings.target_context.is_empty() {
            return Err(InvalidCheckpointIdentity);
        }
        let limit = usize::from(self.limit);
        if self.events.is_empty() || self.events.len() > limit {
            return Err(InvalidPage);
        }
        let mut preceding = start;
        for row in &self.events {
            let position = row.application_identity().global_position;
            if position <= preceding || position > self.page_head.global_position() {
                return Err(InvalidPage);
            }
            preceding = position;
        }
        Ok(())
    }

    async fn individual_rows<D: SubscriptionPageTarget<T>, A: FnMut() -> bool>(
        &self,
        db: &mut D,
        settings: ApplySubscriptionPageSettings<'_>,
        clock: &mut IdleCheckpointClock,
        now_ms: impl FnMut() -> i64,
        mut lease_active: A,
        mut should_apply: impl FnMut(&T) -> bool,
        mut classify: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailure<'e>,
        mut reached: Reached,
        mut apply: impl AsyncFnMut(
            usize,
            &mut D,
            &T,
            ApplicationLease<'_>,
            &mut A,
        ) -> Result<
            MatchedSubscriptionEvent,
            MatchedSubscriptionEventError<D::Error>,
        >,
    ) -> Result<AppliedSubscriptionPage, ApplySubscriptionPageError<D::Error>> {
        use ApplySubscriptionPageError::{Event, LeaseLost};
        let start = self.replay.after_global_position();
        let key = self.replay.key;
        let lease = settings.lease;
        let mut since_checkpoint = 0;
        let mut cascade_in_progress = false;
        let mut started = reached.events > 0;
        let mut cut = false;
        for (index, row) in self.events.iter().enumerate().skip(reached.events) {
            if !lease_active() {
                return Err(LeaseLost);
            }
            if should_apply(row) {
                if started && !db.may_start(false) {
                    cut = true;
                    break;
                }
                started = true;
                let result = apply(
                    index,
                    db,
                    row,
                    ApplicationLease {
                        owner_id: lease.owner,
                        fencing_token: lease.fencing_token,
                    },
                    &mut lease_active,
                )
                .await;
                match result {
                    Ok(MatchedSubscriptionEvent::Application(
                        AppliedSubscriptionEvent::CascadeIncomplete { refreshed },
                    )) => {
                        reached.processed = reached.processed.saturating_add(refreshed.max(1));
                        cascade_in_progress = true;
                        break;
                    }
                    Ok(_) => {}
                    // What the events before it did stands, as at the end of a page.
                    Err(error)
                        if reached.position != start && out_of_time(&error, &mut classify) =>
                    {
                        cut = true;
                        break;
                    }
                    Err(error) if out_of_time(&error, &mut classify) => return Err(Event(error)),
                    Err(error) => {
                        let MatchedSubscriptionEventError::Application(
                            ApplySubscriptionEventError {
                                cause: ApplySubscriptionEventCause::Handler(handler_error),
                                rollback_failure: None,
                            },
                        ) = &error
                        else {
                            return Err(Event(error));
                        };
                        let advance = settings
                            .resolve_handler_failure(
                                db,
                                key,
                                row,
                                classify(handler_error),
                                &mut lease_active,
                            )
                            .await?;
                        if !advance {
                            if reached.position != reached.checkpointed {
                                self.save(db, settings, &mut lease_active, &mut reached)
                                    .await?;
                            }
                            return Err(Event(error));
                        }
                    }
                }
            }
            reached.through(std::slice::from_ref(row));
            since_checkpoint += 1;
            if since_checkpoint == settings.checkpoint_stride.get() {
                self.save(db, settings, &mut lease_active, &mut reached)
                    .await?;
                since_checkpoint = 0;
            }
        }
        self.finish(
            db,
            settings,
            clock,
            now_ms,
            lease_active,
            reached,
            cascade_in_progress,
            cut,
        )
        .await
    }

    async fn finish<D: SubscriptionPageTarget<T>>(
        &self,
        db: &mut D,
        settings: ApplySubscriptionPageSettings<'_>,
        clock: &mut IdleCheckpointClock,
        now_ms: impl FnMut() -> i64,
        mut lease_active: impl FnMut() -> bool,
        mut reached: Reached,
        cascade_in_progress: bool,
        cut: bool,
    ) -> Result<AppliedSubscriptionPage, ApplySubscriptionPageError<D::Error>> {
        use ApplySubscriptionPageError::{LeaseLost, Tail};
        let lease = settings.lease;
        let start = self.replay.after_global_position();
        let page_is_short = !self.cut && self.events.len() < usize::from(self.limit);
        if !lease_active() {
            return Err(LeaseLost);
        }
        if reached.position != reached.checkpointed {
            self.save(db, settings, &mut lease_active, &mut reached)
                .await?;
        }
        if page_is_short
            && !cascade_in_progress
            && !cut
            && reached.position < self.replay.source_head.global_position()
        {
            let tail = IdleSubscriptionReplay(PreparedSubscriptionReplay {
                stored_checkpoint: Some(reached.position),
                ..self.replay
            });
            let settled = tail
                .settle(
                    lease,
                    clock,
                    now_ms,
                    settings.settle_idle_checkpoints,
                    &mut lease_active,
                    async |op| db.write_checkpoint(op).await,
                )
                .await
                .map_err(Tail)?;
            reached.position = settled.last_global_position;
            if settled.checkpoint_persisted {
                reached.checkpointed = reached.position;
            }
        }
        Ok(AppliedSubscriptionPage {
            processed: reached.processed,
            checkpoint_before_pass: start,
            last_global_position: reached.position,
            last_checkpointed_global_position: reached.checkpointed,
            cascade_in_progress,
        })
    }
}

/// How far into its page a pass has come.
#[derive(Clone, Copy)]
struct Reached {
    /// The events that stand.
    events: usize,
    position: i64,
    checkpointed: i64,
    /// What the pass reports: these events, and the rows of a cascade it cut.
    processed: u64,
}

impl Reached {
    fn nothing_after(position: i64) -> Self {
        Self {
            events: 0,
            position,
            checkpointed: position,
            processed: 0,
        }
    }

    /// These events, the next of the page, stand too.
    fn through<T: SubscriptionEvent>(&mut self, events: &[T]) {
        let Some(last) = events.last() else { return };
        self.events += events.len();
        self.position = last.application_identity().global_position;
        self.processed = self.processed.saturating_add(events.len() as u64);
    }
}

/// Applies an event alone, unless it is the one whose failure is `known`: that one ends
/// with it, or is deferred when its stream has been blocked meanwhile.
async fn apply_or_fail<T: SubscriptionEvent, D: crate::SubscriptionBatchTarget<T>>(
    known: &mut Option<(usize, D::Error)>,
    index: usize,
    db: &mut D,
    key: &str,
    row: &T,
    policy: SubscriptionErrorPolicy,
    lease: ApplicationLease<'_>,
    mut active: &mut impl FnMut() -> bool,
) -> Result<MatchedSubscriptionEvent, MatchedSubscriptionEventError<D::Error>> {
    let Some((_, error)) = known.take_if(|(at, _)| *at == index) else {
        return apply_matched_subscription_event(db, key, row, policy, lease, active).await;
    };
    if defer_known_if_blocked(db, key, row, &mut active).await? {
        return Ok(MatchedSubscriptionEvent::Deferred);
    }
    Err(MatchedSubscriptionEventError::Application(
        ApplySubscriptionEventError {
            cause: ApplySubscriptionEventCause::Handler(error),
            rollback_failure: None,
        },
    ))
}

/// Whether an event ended only because the pass ran out of time, with nothing of
/// it left behind.
fn out_of_time<E>(
    error: &MatchedSubscriptionEventError<E>,
    classify: &mut impl for<'e> FnMut(&'e E) -> SubscriptionHandlerFailure<'e>,
) -> bool {
    use ApplySubscriptionEventCause::{Begin, Handler, Ledger};
    use MatchedSubscriptionEventError::{Application, ReadBlockedStream, RecordDeferred};
    let cause = match error {
        ReadBlockedStream(cause) | RecordDeferred(cause) => cause,
        Application(ApplySubscriptionEventError {
            cause: Begin(cause) | Ledger(ApplicationError::Query(cause)) | Handler(cause),
            rollback_failure: None,
        }) => cause,
        _ => return false,
    };
    classify(cause).kind == SubscriptionHandlerFailureKind::OutOfTime
}

impl ApplySubscriptionPageSettings<'_> {
    /// True means the replay may count this event as handled.
    async fn resolve_handler_failure<T: SubscriptionEvent, D: SubscriptionPageTarget<T>>(
        self,
        db: &mut D,
        key: &str,
        row: &T,
        failure: SubscriptionHandlerFailure<'_>,
        mut active: impl FnMut() -> bool,
    ) -> Result<bool, ApplySubscriptionPageError<D::Error>> {
        use ApplySubscriptionPageError::{LeaseLost, Quarantine, ReadFailureAge, RecordFailure};
        let lease = ApplicationLease {
            owner_id: self.lease.owner,
            fencing_token: self.lease.fencing_token,
        };
        if self.policy == SubscriptionErrorPolicy::GlobalStrict
            || failure.kind != SubscriptionHandlerFailureKind::Permanent
        {
            let receipt = record_subscription_application_failure(
                db,
                key,
                row,
                lease,
                ApplicationFailureKind::Transient,
                failure.message,
                &mut active,
            )
            .await
            .map_err(RecordFailure)?;
            if !active() {
                return Err(LeaseLost);
            }
            if receipt == RecordedApplicationFailure::AlreadyApplied {
                return Ok(true);
            }
            if failure.kind != SubscriptionHandlerFailureKind::TransactionBudgetExceeded
                || (self.checkpoint_stride.get() != 1 && !self.batch_bounded_cascades)
            {
                return Ok(false);
            }
            let age = db
                .read_application_age_ms(APPLICATION_AGE_MS, key, row.application_identity().id)
                .await
                .map_err(ReadFailureAge)?;
            if !active() {
                return Err(LeaseLost);
            }
            if !age
                .is_some_and(|age| age.is_finite() && age >= self.budget_escalation_ms.get() as f64)
            {
                return Ok(false);
            }
        }
        quarantine_failed_subscription_event(
            db,
            SubscriptionPoison {
                projection_key: key,
                projection_name: self.lease.projection,
                source_context_name: self.lease.source_context,
                target_context_name: self.target_context,
                subscription_version: self.lease.subscription_version,
                message: failure.message,
                stack: failure.stack,
            },
            row,
            lease,
            active,
        )
        .await
        .map_err(Quarantine)?;
        Ok(true)
    }
}

#[derive(Debug)]
pub struct IdleSubscriptionReplay<'a>(PreparedSubscriptionReplay<'a>);

#[derive(Clone, Copy, Debug)]
pub struct SubscriptionCheckpointLease<'a> {
    pub projection: &'a str,
    pub source_context: &'a str,
    pub subscription_version: i32,
    pub owner: &'a str,
    pub fencing_token: i64,
}

impl<'a> SubscriptionCheckpointLease<'a> {
    fn writer(self, key: &str, position: i64) -> Option<FencedCheckpoint<'a>> {
        FencedCheckpoint::new(
            self.projection,
            self.source_context,
            self.subscription_version,
            position,
            self.owner,
            self.fencing_token,
        )
        .filter(|checkpoint| checkpoint.key() == key)
    }
}

/// Keep one clock per subscription runner; advance it only after commit.
#[derive(Debug, Default)]
pub struct IdleCheckpointClock {
    last_saved_at_ms: i64,
}

#[derive(Debug, Eq, PartialEq)]
pub struct IdleCheckpointResult {
    pub last_global_position: i64,
    pub checkpoint_persisted: bool,
}

#[derive(Debug, Eq, PartialEq)]
pub enum IdleCheckpointError<E> {
    LeaseLost,
    InvalidCheckpointIdentity,
    Write(CheckpointWriteError<E>),
}

impl IdleSubscriptionReplay<'_> {
    pub async fn settle<E>(
        self,
        lease: SubscriptionCheckpointLease<'_>,
        clock: &mut IdleCheckpointClock,
        mut now_ms: impl FnMut() -> i64,
        force: bool,
        mut lease_active: impl FnMut() -> bool,
        execute: impl AsyncFnMut(CheckpointOperation<'_>) -> Result<u64, E>,
    ) -> Result<IdleCheckpointResult, IdleCheckpointError<E>> {
        if !lease_active() {
            return Err(IdleCheckpointError::LeaseLost);
        }

        let replay = self.0;
        let position = replay
            .after_global_position()
            .max(replay.source_head.global_position());
        let checkpoint = lease
            .writer(replay.key, position)
            .ok_or(IdleCheckpointError::InvalidCheckpointIdentity)?;
        let persist = replay.stored_checkpoint.is_none_or(|stored| {
            let gap = position - stored;
            gap > 0
                && (force
                    || gap >= IDLE_CHECKPOINT_MIN_GAP
                    || now_ms().saturating_sub(clock.last_saved_at_ms)
                        >= IDLE_CHECKPOINT_HEARTBEAT_MS)
        });
        if persist {
            checkpoint
                .persist(lease_active, execute)
                .await
                .map_err(IdleCheckpointError::Write)?;
            clock.last_saved_at_ms = now_ms();
        }
        Ok(IdleCheckpointResult {
            last_global_position: position,
            checkpoint_persisted: persist,
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct SubscriptionPageSelection<'a> {
    pub event_types: &'a [&'a str],
    pub stream_prefixes: &'a [&'a str],
    pub limit: u16,
}

#[derive(Debug, Eq, PartialEq)]
pub enum ReadSubscriptionPageError<E> {
    LeaseLost,
    Refused(EventPageRefusal),
    SourceHead(ReadEventStoreHeadError<E>),
    SourceHeadRegressed,
    Events(E),
}

#[derive(Debug, Eq, PartialEq)]
pub enum PrepareSubscriptionReplayError<E> {
    LeaseLost,
    RecoveryRequired,
    Checkpoint(CheckpointRecoveryReadError<E>),
    SourceHead(ReadEventStoreHeadError<E>),
}

/// Admit a leased replay only after the target's recovery marker has been
/// checked. The two executors belong to the target and source respectively.
pub async fn prepare_subscription_replay<E>(
    checkpoint_key: &str,
    mut lease_active: impl FnMut() -> bool,
    read_target: impl AsyncFnOnce(&'static str, &str) -> Result<Option<CheckpointRecoveryRow>, E>,
    read_source: impl AsyncFnOnce(&'static str, i64, &'static str) -> Result<Option<String>, E>,
) -> Result<PreparedSubscriptionReplay<'_>, PrepareSubscriptionReplayError<E>> {
    use PrepareSubscriptionReplayError::{Checkpoint, LeaseLost, RecoveryRequired, SourceHead};

    if !lease_active() {
        return Err(LeaseLost);
    }
    let state = load_checkpoint_recovery_state(checkpoint_key, read_target)
        .await
        .map_err(Checkpoint)?;
    if state.recovery_required {
        return Err(RecoveryRequired);
    }
    if !lease_active() {
        return Err(LeaseLost);
    }
    let source_head = read_gap_safe_event_store_head(read_source)
        .await
        .map_err(SourceHead)?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    Ok(PreparedSubscriptionReplay {
        key: checkpoint_key,
        stored_checkpoint: state.checkpoint,
        source_head,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ApplicationCompletion, ApplicationEvent, ApplicationOperation, ApplicationReply,
        BlockedStreamRow, SubscriptionApplicationTransaction, SubscriptionHandlerProgress,
    };
    use crate::{SubscriptionFailureMarker, SubscriptionHandlerFailureEvidence};
    use std::cell::Cell;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    const LEASE: SubscriptionCheckpointLease<'static> = SubscriptionCheckpointLease {
        projection: "items",
        source_context: "catalog",
        subscription_version: 3,
        owner: "worker",
        fencing_token: 7,
    };

    struct Row {
        id: &'static str,
        position: i64,
    }
    impl SubscriptionEvent for Row {
        fn application_identity(&self) -> ApplicationEvent<'_> {
            ApplicationEvent {
                id: self.id,
                stream_id: "catalog.items-1",
                stream_version: 1,
                global_position: self.position,
                event_type: "Changed",
            }
        }
    }

    #[derive(Default)]
    struct PageTarget {
        applied: Vec<i64>,
        checkpoint_writes: Vec<i64>,
        incomplete_at: Option<i64>,
        fail_at: Option<i64>,
        failure_writes: Vec<&'static str>,
        age: Option<f64>,
        blocked: bool,
        fail_block: bool,
        fail_rollback: bool,
        deferred: Vec<i64>,
    }

    impl SubscriptionApplicationTransaction<Row> for PageTarget {
        type Error = &'static str;
        async fn begin(&mut self) -> Result<(), Self::Error> {
            Ok(())
        }
        async fn commit(&mut self) -> Result<(), Self::Error> {
            Ok(())
        }
        async fn rollback(&mut self) -> Result<(), Self::Error> {
            if self.fail_rollback {
                Err("rollback")
            } else {
                Ok(())
            }
        }
        async fn ledger(
            &mut self,
            op: ApplicationOperation<'_>,
        ) -> Result<ApplicationReply, Self::Error> {
            match op {
                ApplicationOperation::Insert { key, lease, .. } => {
                    assert_eq!(key, "items:catalog:v3");
                    assert_eq!((lease.owner_id, lease.fencing_token), ("worker", 7));
                    Ok(ApplicationReply::Status(Some("started".into())))
                }
                ApplicationOperation::Complete {
                    completion: ApplicationCompletion::Failed { kind, message },
                    ..
                } => {
                    assert_eq!(message, "handler");
                    self.failure_writes.push(match kind {
                        ApplicationFailureKind::Poison => "receipt-poison",
                        ApplicationFailureKind::Transient => "receipt-transient",
                    });
                    Ok(ApplicationReply::Affected(1))
                }
                ApplicationOperation::Complete { .. }
                | ApplicationOperation::ClearCascade { .. } => Ok(ApplicationReply::Affected(1)),
                _ => panic!("unexpected ledger step"),
            }
        }
        async fn apply(&mut self, row: &Row) -> Result<SubscriptionHandlerProgress, Self::Error> {
            if Some(row.position) == self.fail_at {
                return Err("handler");
            }
            self.applied.push(row.position);
            if Some(row.position) == self.incomplete_at {
                return Ok(SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 4 });
            }
            Ok(SubscriptionHandlerProgress::Complete {
                output_global_positions: None,
            })
        }
    }

    impl SubscriptionStreamTarget<Row> for PageTarget {
        async fn read_blocked_stream(
            &mut self,
            _: &'static str,
            key: &str,
            stream_id: &str,
        ) -> Result<Option<BlockedStreamRow>, Self::Error> {
            Ok(self.blocked.then(|| BlockedStreamRow {
                projection_key: key.into(),
                stream_id: stream_id.into(),
                first_blocked_global_position: 5,
                first_blocked_stream_version: 1,
                last_seen_global_position: 5,
                deferred_event_count: 0,
                state: "blocked".into(),
            }))
        }
        async fn record_deferred(
            &mut self,
            _: &'static str,
            _: &str,
            _: &str,
            position: i64,
            _: i64,
        ) -> Result<(), Self::Error> {
            assert!(self.blocked);
            self.deferred.push(position);
            Ok(())
        }
    }

    impl SubscriptionPoisonTarget<Row> for PageTarget {
        async fn upsert_poison_event(
            &mut self,
            _: &'static str,
            poison: SubscriptionPoison<'_>,
            event: ApplicationEvent<'_>,
        ) -> Result<(), Self::Error> {
            assert_eq!(
                (poison.target_context_name, poison.source_context_name),
                ("discovery", "catalog")
            );
            assert_eq!(poison.projection_name, "items");
            assert_eq!(poison.subscription_version, 3);
            assert_eq!(poison.message, "handler");
            assert_eq!(event.global_position, 5);
            self.failure_writes.push("poison");
            Ok(())
        }

        async fn upsert_poison_blocked_stream(
            &mut self,
            _: &'static str,
            key: &str,
            stream: &str,
            position: i64,
            version: i64,
        ) -> Result<(), Self::Error> {
            assert_eq!(
                (key, stream, position, version),
                ("items:catalog:v3", "catalog.items-1", 5, 1)
            );
            if self.fail_block {
                return Err("block");
            }
            self.failure_writes.push("block");
            self.blocked = true;
            Ok(())
        }
    }

    impl SubscriptionPageTarget<Row> for PageTarget {
        async fn write_checkpoint(
            &mut self,
            op: CheckpointOperation<'_>,
        ) -> Result<u64, Self::Error> {
            if let CheckpointOperation::Save(bindings) = op {
                assert_eq!(bindings.key, "items:catalog:v3");
                assert_eq!((bindings.owner, bindings.fencing_token), ("worker", 7));
                self.checkpoint_writes.push(bindings.global_position);
            }
            Ok(1)
        }

        async fn read_application_age_ms(
            &mut self,
            statement: &'static str,
            key: &str,
            event_id: &str,
        ) -> Result<Option<f64>, Self::Error> {
            assert!(statement.contains("now() - started_at"));
            assert_eq!((key, event_id), ("items:catalog:v3", "evt-5"));
            self.failure_writes.push("age");
            Ok(self.age)
        }
    }

    async fn nonempty_page(positions: &[i64], limit: u16) -> SubscriptionReplayPage<'static, Row> {
        prepare_subscription_replay(
            "items:catalog:v3",
            || true,
            async |_, _| {
                Ok::<_, ()>(Some(CheckpointRecoveryRow {
                    last_global_position: 1,
                    recovery_global_position: Some(1),
                }))
            },
            async |_, _, _| Ok(Some("20".into())),
        )
        .await
        .unwrap()
        .read_page(
            SubscriptionPageSelection {
                event_types: &["Changed"],
                stream_prefixes: &[],
                limit,
            },
            || true,
            async |_, _, _| Ok::<_, ()>(Some("30".into())),
            async |_| {
                Ok(positions
                    .iter()
                    .map(|&position| Row {
                        id: match position {
                            2 => "evt-2",
                            5 => "evt-5",
                            10 => "evt-10",
                            _ => "event",
                        },
                        position,
                    })
                    .collect())
            },
        )
        .await
        .unwrap()
    }

    fn poll_complete<T>(future: impl Future<Output = T>) -> T {
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("in-memory recorder unexpectedly yielded");
        };
        result
    }

    fn replay_settings(stride: usize) -> ApplySubscriptionPageSettings<'static> {
        ApplySubscriptionPageSettings {
            lease: LEASE,
            policy: SubscriptionErrorPolicy::GlobalStrict,
            checkpoint_stride: NonZeroUsize::new(stride).unwrap(),
            settle_idle_checkpoints: true,
            target_context: "discovery",
            batch_bounded_cascades: false,
            budget_escalation_ms: NonZeroU64::new(1_000).unwrap(),
        }
    }

    fn permanent<'a>(error: &'a &'static str) -> SubscriptionHandlerFailure<'a> {
        SubscriptionHandlerFailureEvidence {
            code: Some("23505"),
            ..SubscriptionHandlerFailureEvidence::new(error)
        }
        .classify()
    }

    fn budget<'a>(error: &'a &'static str) -> SubscriptionHandlerFailure<'a> {
        SubscriptionHandlerFailureEvidence {
            marker: SubscriptionFailureMarker::TransactionBudgetExceeded,
            ..SubscriptionHandlerFailureEvidence::new(error)
        }
        .classify()
    }

    #[test]
    fn a_short_ordered_page_flushes_progress_and_only_settles_the_original_horizon() {
        poll_complete(async {
            let mut db = PageTarget::default();
            let result = nonempty_page(&[2, 5, 10], 4)
                .await
                .apply_individually(
                    &mut db,
                    replay_settings(2),
                    &mut IdleCheckpointClock::default(),
                    || 200,
                    || true,
                    |row| row.position != 5,
                    permanent,
                )
                .await
                .unwrap();
            assert_eq!(db.applied, [2, 10]);
            assert_eq!(db.checkpoint_writes, [5, 10, 20]);
            assert_eq!(
                result,
                AppliedSubscriptionPage {
                    processed: 3,
                    checkpoint_before_pass: 1,
                    last_global_position: 20,
                    last_checkpointed_global_position: 20,
                    cascade_in_progress: false,
                }
            );
        });
    }

    #[test]
    fn partial_cascade_and_failed_events_cannot_move_checkpoint_over_the_event() {
        poll_complete(async {
            let settings = replay_settings(9);
            let mut clock = IdleCheckpointClock::default();
            let mut db = PageTarget {
                incomplete_at: Some(5),
                ..Default::default()
            };
            let outcome = nonempty_page(&[2, 5, 10], 4)
                .await
                .apply_individually(
                    &mut db,
                    settings,
                    &mut clock,
                    || 200,
                    || true,
                    |_| true,
                    permanent,
                )
                .await
                .unwrap();
            assert_eq!(db.applied, [2, 5]);
            assert_eq!(db.checkpoint_writes, [2]);
            assert_eq!(
                outcome,
                AppliedSubscriptionPage {
                    processed: 5,
                    checkpoint_before_pass: 1,
                    last_global_position: 2,
                    last_checkpointed_global_position: 2,
                    cascade_in_progress: true,
                }
            );

            let mut db = PageTarget {
                fail_at: Some(5),
                ..Default::default()
            };
            let failure = nonempty_page(&[2, 5, 10], 4)
                .await
                .apply_individually(
                    &mut db,
                    settings,
                    &mut clock,
                    || 200,
                    || true,
                    |_| true,
                    permanent,
                )
                .await;
            assert!(matches!(
                failure,
                Err(ApplySubscriptionPageError::Event(
                    MatchedSubscriptionEventError::Application(_)
                ))
            ));
            assert_eq!(db.applied, [2]);
            assert_eq!(db.checkpoint_writes, [2]);
            assert_eq!(db.failure_writes, ["receipt-transient"]);
        });
    }

    #[test]
    fn poison_defers_the_rest_of_its_stream_only_after_quarantine_is_acknowledged() {
        poll_complete(async {
            let settings = ApplySubscriptionPageSettings {
                policy: SubscriptionErrorPolicy::StrictPerStream,
                ..replay_settings(9)
            };
            for (fail_block, fail_rollback) in [(false, false), (true, false), (false, true)] {
                let mut db = PageTarget {
                    fail_at: Some(5),
                    fail_block,
                    fail_rollback,
                    ..Default::default()
                };
                let result = nonempty_page(&[2, 5, 10], 3)
                    .await
                    .apply_individually(
                        &mut db,
                        settings,
                        &mut IdleCheckpointClock::default(),
                        || 200,
                        || true,
                        |_| true,
                        permanent,
                    )
                    .await;
                assert_eq!(db.applied, [2]);
                if fail_rollback {
                    assert!(matches!(
                        result,
                        Err(ApplySubscriptionPageError::Event(
                            MatchedSubscriptionEventError::Application(
                                ApplySubscriptionEventError {
                                    rollback_failure: Some("rollback"),
                                    ..
                                }
                            )
                        ))
                    ));
                    assert!(db.failure_writes.is_empty());
                } else if fail_block {
                    assert_eq!(
                        result,
                        Err(ApplySubscriptionPageError::Quarantine(
                            QuarantineSubscriptionEventError::UpsertBlockedStream("block")
                        ))
                    );
                    assert_eq!(db.failure_writes, ["receipt-poison", "poison"]);
                } else {
                    assert_eq!(result.unwrap().last_checkpointed_global_position, 10);
                    assert_eq!(db.failure_writes, ["receipt-poison", "poison", "block"]);
                    assert_eq!(db.deferred, [10]);
                    assert_eq!(db.checkpoint_writes, [10]);
                    continue;
                }
                assert!(db.deferred.is_empty() && db.checkpoint_writes.is_empty());
            }
        });
    }

    #[test]
    fn only_an_aged_transaction_budget_overrun_in_an_eligible_batch_escalates() {
        poll_complete(async {
            let cases = [
                (1, false, Some(999.9), true, true, false),
                (1, false, Some(f64::INFINITY), true, true, false),
                (1, false, None, true, true, false),
                (9, false, Some(1_000.0), true, false, false),
                (9, true, Some(1_000.0), true, true, true),
                (1, false, Some(1_000.0), true, true, true),
                (1, false, Some(2_000.0), false, false, false),
            ];
            for (stride, bounded, age, has_budget_marker, read_age, escalate) in cases {
                let settings = ApplySubscriptionPageSettings {
                    batch_bounded_cascades: bounded,
                    ..replay_settings(stride)
                };
                let mut db = PageTarget {
                    fail_at: Some(5),
                    age,
                    ..Default::default()
                };
                let result = nonempty_page(&[2, 5, 10], 3)
                    .await
                    .apply_individually(
                        &mut db,
                        settings,
                        &mut IdleCheckpointClock::default(),
                        || 200,
                        || true,
                        |_| true,
                        |error| {
                            if has_budget_marker {
                                budget(error)
                            } else {
                                SubscriptionHandlerFailureEvidence {
                                    code: Some("57014"),
                                    ..SubscriptionHandlerFailureEvidence::new(error)
                                }
                                .classify()
                            }
                        },
                    )
                    .await;
                if escalate {
                    assert_eq!(result.unwrap().last_checkpointed_global_position, 10);
                    assert_eq!(db.applied, [2, 10]);
                    assert_eq!(
                        db.failure_writes,
                        [
                            "receipt-transient",
                            "age",
                            "receipt-poison",
                            "poison",
                            "block"
                        ]
                    );
                } else {
                    assert!(matches!(result, Err(ApplySubscriptionPageError::Event(_))));
                    assert_eq!(db.applied, [2]);
                    assert_eq!(db.checkpoint_writes, [2]);
                    assert_eq!(db.failure_writes.first(), Some(&"receipt-transient"));
                    assert_eq!(db.failure_writes.get(1), read_age.then_some(&"age"));
                    assert_eq!(db.failure_writes.len(), 1 + usize::from(read_age));
                }
            }
        });
    }

    #[test]
    fn invalid_page_is_rejected_before_handler_or_checkpoint_and_full_page_never_settles_tail() {
        poll_complete(async {
            let settings = replay_settings(9);
            let mut clock = IdleCheckpointClock::default();
            for positions in [&[2, 1][..], &[2, 2], &[2, 31], &[2, 3, 4]] {
                let mut db = PageTarget::default();
                let refused = nonempty_page(positions, 2)
                    .await
                    .apply_individually(
                        &mut db,
                        settings,
                        &mut clock,
                        || 200,
                        || true,
                        |_| true,
                        permanent,
                    )
                    .await;
                assert_eq!(refused, Err(ApplySubscriptionPageError::InvalidPage));
                assert!(db.applied.is_empty() && db.checkpoint_writes.is_empty());
            }
            let mut db = PageTarget::default();
            let result = nonempty_page(&[2, 5], 2)
                .await
                .apply_individually(
                    &mut db,
                    settings,
                    &mut clock,
                    || 200,
                    || true,
                    |_| true,
                    permanent,
                )
                .await
                .unwrap();
            assert_eq!(result.last_global_position, 5);
            assert_eq!(db.checkpoint_writes, [5]);
        });
    }

    async fn empty_pass(
        stored: Option<i64>,
        initial_head: i64,
        page_head: i64,
    ) -> IdleSubscriptionReplay<'static> {
        prepare_subscription_replay(
            "items:catalog:v3",
            || true,
            async |_, _| {
                Ok::<_, ()>(stored.map(|position| CheckpointRecoveryRow {
                    last_global_position: position,
                    recovery_global_position: Some(position),
                }))
            },
            async |_, _, _| Ok(Some(initial_head.to_string())),
        )
        .await
        .unwrap()
        .read_page::<(), ()>(
            SubscriptionPageSelection {
                event_types: &["ItemPublished"],
                stream_prefixes: &["catalog.items-"],
                limit: 100,
            },
            || true,
            async |_, _, _| Ok(Some(page_head.to_string())),
            async |_| Ok(vec![]),
        )
        .await
        .unwrap()
        .into_idle()
        .unwrap()
    }

    #[test]
    fn empty_page_settles_only_the_initial_horizon_under_the_matching_fence() {
        let future = async {
            let mut clock = IdleCheckpointClock::default();
            let cases = [
                (None, 0, false, 0, true),
                (Some(0), 0, true, 0, false),
                (Some(21), 10, true, 21, false),
                (Some(10), 109, false, 109, false),
                (Some(10), 110, false, 110, true),
                (Some(110), 111, true, 111, true),
            ];
            for (stored, initial_head, force, expected_position, expected_write) in cases {
                let idle = empty_pass(stored, initial_head, 220).await;
                let mut steps = Vec::new();
                let result = idle
                    .settle(
                        LEASE,
                        &mut clock,
                        || 23,
                        force,
                        || true,
                        async |operation| {
                            steps.push(match operation {
                                CheckpointOperation::Begin => "begin",
                                CheckpointOperation::Lock(key) => {
                                    assert_eq!(key, "items:catalog:v3");
                                    "lock"
                                }
                                CheckpointOperation::Save(bindings) => {
                                    assert_eq!(bindings.key, "items:catalog:v3");
                                    assert_eq!(bindings.global_position, expected_position);
                                    assert_eq!(
                                        (bindings.owner, bindings.fencing_token),
                                        ("worker", 7)
                                    );
                                    "save"
                                }
                                CheckpointOperation::Commit => "commit",
                                _ => panic!("unexpected write step"),
                            });
                            Ok::<_, ()>(1)
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    result,
                    IdleCheckpointResult {
                        last_global_position: expected_position,
                        checkpoint_persisted: expected_write,
                    }
                );
                if expected_write {
                    assert_eq!(steps, ["begin", "lock", "save", "commit"]);
                } else {
                    assert!(steps.is_empty());
                }
            }
        };
        assert_eq!(
            pin!(future).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(())
        );
    }

    #[test]
    fn idle_clock_is_not_advanced_by_refusal_or_failed_commit() {
        let future = async {
            let mut clock = IdleCheckpointClock {
                last_saved_at_ms: 100,
            };
            let wrong = SubscriptionCheckpointLease {
                projection: "another",
                ..LEASE
            };
            let refused = empty_pass(None, 10, 10)
                .await
                .settle::<()>(
                    wrong,
                    &mut clock,
                    || 1_000,
                    true,
                    || true,
                    async |_| panic!("cannot write a different checkpoint from this replay"),
                )
                .await;
            assert_eq!(refused, Err(IdleCheckpointError::InvalidCheckpointIdentity));
            let throttled = empty_pass(Some(10), 11, 11)
                .await
                .settle::<()>(
                    LEASE,
                    &mut clock,
                    || 60_099,
                    false,
                    || true,
                    async |_| panic!("small gap before heartbeat must not write"),
                )
                .await
                .unwrap();
            assert!(!throttled.checkpoint_persisted);
            let failed = empty_pass(Some(10), 11, 11)
                .await
                .settle(
                    LEASE,
                    &mut clock,
                    || 60_100,
                    false,
                    || true,
                    async |operation| {
                        if matches!(operation, CheckpointOperation::Commit) {
                            Err("commit")
                        } else {
                            Ok(1)
                        }
                    },
                )
                .await;
            assert!(matches!(
                failed,
                Err(IdleCheckpointError::Write(CheckpointWriteError {
                    cause: crate::CheckpointWriteCause::CommitUnconfirmed("commit"),
                    rollback_failure: None,
                }))
            ));
            assert_eq!(clock.last_saved_at_ms, 100);
            let next = empty_pass(Some(10), 11, 11)
                .await
                .settle(
                    LEASE,
                    &mut clock,
                    || 60_100,
                    false,
                    || true,
                    async |_| Ok::<_, ()>(1),
                )
                .await
                .unwrap();
            assert!(next.checkpoint_persisted);
            assert_eq!(clock.last_saved_at_ms, 60_100);
        };
        assert_eq!(
            pin!(future).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(())
        );
    }

    #[test]
    fn reads_target_first_and_returns_the_unclamped_source_head() {
        let target_read = Cell::new(false);
        let future = prepare_subscription_replay(
            "items:catalog:v3",
            || true,
            async |_, key| {
                assert_eq!(key, "items:catalog:v3");
                target_read.set(true);
                Ok::<_, ()>(Some(CheckpointRecoveryRow {
                    last_global_position: 13,
                    recovery_global_position: Some(13),
                }))
            },
            async |_, _, _| {
                assert!(target_read.get());
                Ok(Some("9".into()))
            },
        );
        let Poll::Ready(Ok(prepared)) = pin!(future).poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("expected prepared replay");
        };
        assert_eq!(prepared.after_global_position(), 13);
        assert_eq!(prepared.source_head.global_position(), 9);
    }

    #[test]
    fn never_touches_the_source_until_recovery_and_lease_are_valid() {
        for (current, marker, expected) in [
            (
                true,
                Some(12),
                PrepareSubscriptionReplayError::RecoveryRequired,
            ),
            (false, Some(13), PrepareSubscriptionReplayError::LeaseLost),
        ] {
            let active = Cell::new(true);
            let future = prepare_subscription_replay(
                "items:catalog:v3",
                || active.get(),
                async |_, _| {
                    active.set(current);
                    Ok::<_, ()>(Some(CheckpointRecoveryRow {
                        last_global_position: 13,
                        recovery_global_position: marker,
                    }))
                },
                async |_, _, _| panic!("source read without an admissible checkpoint and lease"),
            );
            assert_eq!(
                pin!(future).poll(&mut Context::from_waker(Waker::noop())),
                Poll::Ready(Err(expected))
            );
        }
    }

    #[test]
    fn lease_lost_during_source_fence_cannot_admit_replay() {
        let active = Cell::new(true);
        let future = prepare_subscription_replay(
            "items:catalog:v3",
            || active.get(),
            async |_, _| Ok::<_, ()>(None),
            async |_, _, _| {
                active.set(false);
                Ok(None)
            },
        );
        assert_eq!(
            pin!(future).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Err(PrepareSubscriptionReplayError::LeaseLost))
        );
    }

    #[test]
    fn page_uses_a_fresh_fence_and_refuses_to_query_after_lease_loss() {
        use chase_sets_event_core_postgres_read_model::EventPageParam::Position;

        let active = Cell::new(true);
        let future = async {
            let prepared = prepare_subscription_replay(
                "items:catalog:v3",
                || active.get(),
                async |_, _| Ok::<_, ()>(None),
                async |_, _, _| Ok(Some("9".into())),
            )
            .await
            .unwrap();
            let selection = SubscriptionPageSelection {
                event_types: &["Registered"],
                stream_prefixes: &["catalog.items-"],
                limit: 100,
            };
            let rows = prepared
                .read_page(
                    selection,
                    || active.get(),
                    async |_, _, _| Ok::<_, ()>(Some("12".into())),
                    async |query| {
                        assert_eq!(query.params()[..2], [Position(0), Position(12)]);
                        Ok(vec![11])
                    },
                )
                .await
                .unwrap();
            let still_needs_application = rows.into_idle().unwrap_err();
            assert_eq!(still_needs_application.into_events(), [11]);
            assert_eq!(prepared.source_head.global_position(), 9);

            let regressed = prepared
                .read_page::<(), ()>(
                    selection,
                    || active.get(),
                    async |_, _, _| Ok(Some("8".into())),
                    async |_| panic!("a lower fence cannot certify the initial idle horizon"),
                )
                .await;
            assert_eq!(
                regressed,
                Err(ReadSubscriptionPageError::SourceHeadRegressed)
            );

            let refused = prepared
                .read_page::<(), ()>(
                    selection,
                    || active.get(),
                    async |_, _, _| {
                        active.set(false);
                        Ok(Some("12".into()))
                    },
                    async |_| panic!("page query began after lease loss"),
                )
                .await;
            assert_eq!(refused, Err(ReadSubscriptionPageError::LeaseLost));
        };
        assert_eq!(
            pin!(future).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(())
        );
    }
}
