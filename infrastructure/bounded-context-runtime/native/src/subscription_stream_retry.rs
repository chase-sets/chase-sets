//! Port of the incumbent's operator retry of one blocked stream
//! (`retryBlockedStream`): mark it retrying, reapply the stream from its first
//! blocked version, then resolve it, or leave it blocked for the next retry.
use std::future::Future;
use std::num::NonZeroU16;

use crate::subscription_stream::SELECT_BLOCKED;
use crate::{
    ApplicationError, ApplicationFailureKind, ApplicationLease, AppliedSubscriptionEvent,
    ApplySubscriptionEventCause as Cause, ApplySubscriptionEventError,
    QuarantineSubscriptionEventError, QuarantinedSubscriptionEvent, RecordedApplicationFailure,
    SubscriptionEvent, SubscriptionHandlerFailure, SubscriptionHandlerFailureKind,
    SubscriptionPoison, SubscriptionPoisonTarget, SubscriptionStreamTarget,
    apply_subscription_event, quarantine_failed_subscription_event,
    record_subscription_application_failure,
};

// The incumbent's markProjectionBlockedStreamRetrying, markProjectionBlockedStreamBlocked
// and resolveProjectionBlockedStream, each bound to ($1 key, $2 stream).
pub(crate) const MARK_RETRYING: [&str; 2] = [
    r#"UPDATE event_projection_blocked_streams
     SET state = 'retrying',
         updated_at = now()
     WHERE projection_key = $1
       AND stream_id = $2
       AND state IN ('blocked', 'retrying')"#,
    r#"UPDATE event_projection_poison_events
     SET state = 'retrying',
         retry_count = retry_count + 1,
         last_seen_at = now()
     WHERE projection_key = $1
       AND stream_id = $2
       AND state IN ('blocked', 'retrying')"#,
];

pub(crate) const MARK_BLOCKED: [&str; 2] = [
    r#"UPDATE event_projection_blocked_streams
     SET state = 'blocked',
         updated_at = now()
     WHERE projection_key = $1
       AND stream_id = $2
       AND state = 'retrying'"#,
    r#"UPDATE event_projection_poison_events
     SET state = 'blocked',
         last_seen_at = now()
     WHERE projection_key = $1
       AND stream_id = $2
       AND state = 'retrying'"#,
];

pub(crate) const RESOLVE: [&str; 2] = [
    r#"UPDATE event_projection_blocked_streams
     SET state = 'resolved',
         updated_at = now()
     WHERE projection_key = $1
       AND stream_id = $2"#,
    r#"UPDATE event_projection_poison_events
     SET state = 'resolved',
         resolved_at = now(),
         last_seen_at = now()
     WHERE projection_key = $1
       AND stream_id = $2
       AND state IN ('blocked', 'retrying')"#,
];

/// Of (`$1` key, `$2` event ids), those the ledger records as applied. An
/// applied row is final, so a retry skips these without a transaction.
pub(crate) const SELECT_APPLIED: &str = r#"SELECT event_id
     FROM event_subscription_applications
     WHERE projection_key = $1
       AND event_id = ANY($2::text[])
       AND status = 'applied'"#;

pub trait SubscriptionStreamRetryTarget<T>:
    SubscriptionStreamTarget<T> + SubscriptionPoisonTarget<T>
{
    /// Runs `statement` (`SELECT_APPLIED`) outside any transaction and returns
    /// the event ids it reads.
    fn applied_events(
        &mut self,
        statement: &'static str,
        key: &str,
        event_ids: &[&str],
    ) -> impl Future<Output = Result<Vec<String>, Self::Error>>;

    /// Runs both statements, each bound to (`key`, `stream_id`), in one
    /// transaction of their own. Not inside an application transaction.
    fn write_stream_state(
        &mut self,
        statements: [&'static str; 2],
        key: &str,
        stream_id: &str,
    ) -> impl Future<Output = Result<(), Self::Error>>;
}

/// The subscription a retry applies for, under its group lease.
#[derive(Clone, Copy, Debug)]
pub struct BlockedStreamRetry<'a> {
    pub projection_key: &'a str,
    pub projection_name: &'a str,
    pub source_context_name: &'a str,
    pub target_context_name: &'a str,
    pub subscription_version: i32,
    pub lease: ApplicationLease<'a>,
    /// Stream events read per query.
    pub batch: NonZeroU16,
}

/// Why a retry left the stream blocked. The first two are the incumbent's
/// failures; the rest stop where the next retry continues.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StillBlocked {
    /// A transient failure, recorded, or an event that ran out of time, which is
    /// not; the stream is blocked again.
    Transient,
    /// A permanent failure: the event is quarantined and blocks the stream.
    Poison,
    /// The stream gained events past those this retry inspected.
    Deferred,
    /// A cascading event committed one budget of its cascade, not all of it.
    CascadeIncomplete,
    /// The retry's time ran out between events.
    Deadline,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BlockedStreamRetryState {
    Resolved,
    /// No blocked or retrying row: nothing was changed.
    AlreadyResolved,
    StillBlocked(StillBlocked),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BlockedStreamRetried {
    pub state: BlockedStreamRetryState,
    /// Stream events read, matched or not.
    pub inspected: u64,
    /// Matched events applied now or earlier.
    pub applied: u64,
}

#[derive(Debug, Eq, PartialEq)]
pub enum RetryBlockedStreamError<E> {
    InvalidRequest,
    LeaseLost,
    InvalidBlockedStream,
    /// The stream read returned an event outside the requested range.
    InvalidEvent,
    ReadBlockedStream(E),
    ReadApplied(E),
    WriteState(E),
    ReadStream(E),
    Application(ApplySubscriptionEventError<E>),
    RecordFailure(ApplySubscriptionEventError<E>),
    Quarantine(QuarantineSubscriptionEventError<E>),
}

fn held<E>(active: &mut impl FnMut() -> bool) -> Result<(), RetryBlockedStreamError<E>> {
    if active() {
        Ok(())
    } else {
        Err(RetryBlockedStreamError::LeaseLost)
    }
}

/// One operator retry of `stream_id`, as the incumbent's `retryBlockedStream`:
/// `read_stream(from_version, limit)` reads the stream in version order. Only a
/// handler's own failure is classified and recorded; any other failure ends the
/// retry with the row still `retrying`, which replay treats as blocked.
/// Events the ledger already records as applied are skipped without a
/// transaction. An event that runs out of time is not recorded either: the retry
/// ends as one between events does, or as transient if it applied nothing.
/// `within_deadline` is checked before each event once this retry
/// has attempted one, so every retry attempts at least one event the stream
/// still needs; running out leaves the stream blocked for the next retry.
#[allow(clippy::too_many_arguments)]
pub async fn retry_blocked_stream<'s, T, D>(
    db: &mut D,
    retry: BlockedStreamRetry<'_>,
    stream_id: &str,
    mut lease_active: impl FnMut() -> bool,
    mut read_stream: impl AsyncFnMut(i64, i64) -> Result<Vec<T>, D::Error>,
    should_apply: impl Fn(&T) -> bool,
    classify: impl Fn(&D::Error) -> SubscriptionHandlerFailure<'s>,
    mut within_deadline: impl FnMut() -> bool,
) -> Result<BlockedStreamRetried, RetryBlockedStreamError<D::Error>>
where
    T: SubscriptionEvent,
    D: SubscriptionStreamRetryTarget<T>,
{
    use BlockedStreamRetryState::{AlreadyResolved, Resolved, StillBlocked as Blocked};
    use RetryBlockedStreamError::*;
    let key = retry.projection_key;
    if key.is_empty()
        || stream_id.is_empty()
        || retry.lease.owner_id.is_empty()
        || retry.lease.fencing_token <= 0
    {
        return Err(InvalidRequest);
    }
    held(&mut lease_active)?;
    let blocked = db
        .read_blocked_stream(SELECT_BLOCKED, key, stream_id)
        .await
        .map_err(ReadBlockedStream)?;
    held(&mut lease_active)?;
    let Some(blocked) = blocked else {
        return Ok(BlockedStreamRetried {
            state: AlreadyResolved,
            inspected: 0,
            applied: 0,
        });
    };
    if !blocked.valid_for(key, stream_id) {
        return Err(InvalidBlockedStream);
    }
    db.write_stream_state(MARK_RETRYING, key, stream_id)
        .await
        .map_err(WriteState)?;
    held(&mut lease_active)?;

    let limit = retry.batch.get();
    let mut from = blocked.first_blocked_stream_version;
    let (mut inspected, mut applied) = (0u64, 0u64);
    let mut last_inspected = 0i64;
    let mut attempted = false;
    let mut progress = false;
    let stopped =
        'stream: loop {
            held(&mut lease_active)?;
            let events = read_stream(from, i64::from(limit))
                .await
                .map_err(ReadStream)?;
            held(&mut lease_active)?;
            if events.len() > usize::from(limit) {
                return Err(InvalidEvent);
            }
            let mut next = from;
            for event in &events {
                let identity = event.application_identity();
                if identity.stream_id != stream_id
                    || identity.stream_version < next
                    || !identity.valid_for_lease(key, retry.lease)
                {
                    return Err(InvalidEvent);
                }
                next = identity.stream_version.checked_add(1).ok_or(InvalidEvent)?;
            }
            let ids: Vec<&str> = events
                .iter()
                .filter(|event| should_apply(event))
                .map(|event| event.application_identity().id)
                .collect();
            let done = if ids.is_empty() {
                Vec::new()
            } else {
                db.applied_events(SELECT_APPLIED, key, &ids)
                    .await
                    .map_err(ReadApplied)?
            };
            held(&mut lease_active)?;
            for event in &events {
                let identity = event.application_identity();
                if attempted && !within_deadline() {
                    break 'stream Some(StillBlocked::Deadline);
                }
                from = identity.stream_version.checked_add(1).ok_or(InvalidEvent)?;
                inspected += 1;
                last_inspected = identity.global_position;
                if !should_apply(event) {
                    continue;
                }
                if done.iter().any(|id| id == identity.id) {
                    applied += 1;
                    continue;
                }
                attempted = true;
                let failure =
                    match apply_subscription_event(db, key, event, retry.lease, &mut lease_active)
                        .await
                    {
                        Ok(
                            AppliedSubscriptionEvent::AlreadyApplied
                            | AppliedSubscriptionEvent::Applied,
                        ) => {
                            applied += 1;
                            progress = true;
                            continue;
                        }
                        Ok(AppliedSubscriptionEvent::CascadeIncomplete { .. }) => {
                            break 'stream Some(StillBlocked::CascadeIncomplete);
                        }
                        Err(ApplySubscriptionEventError {
                            cause:
                                Cause::Begin(error)
                                | Cause::Ledger(ApplicationError::Query(error))
                                | Cause::Handler(error),
                            rollback_failure: None,
                        }) if classify(&error).kind
                            == SubscriptionHandlerFailureKind::OutOfTime =>
                        {
                            break 'stream Some(if progress {
                                StillBlocked::Deadline
                            } else {
                                StillBlocked::Transient
                            });
                        }
                        Err(ApplySubscriptionEventError {
                            cause: Cause::Handler(error),
                            rollback_failure: None,
                        }) => classify(&error),
                        Err(error) => return Err(Application(error)),
                    };
                held(&mut lease_active)?;
                if failure.kind == SubscriptionHandlerFailureKind::Permanent {
                    let poison = SubscriptionPoison {
                        projection_key: key,
                        projection_name: retry.projection_name,
                        target_context_name: retry.target_context_name,
                        source_context_name: retry.source_context_name,
                        subscription_version: retry.subscription_version,
                        message: failure.message,
                        stack: failure.stack,
                    };
                    match quarantine_failed_subscription_event(
                        db,
                        poison,
                        event,
                        retry.lease,
                        &mut lease_active,
                    )
                    .await
                    .map_err(Quarantine)?
                    {
                        QuarantinedSubscriptionEvent::AlreadyApplied => {
                            applied += 1;
                            continue;
                        }
                        // The quarantine blocked the stream again, as the incumbent's does.
                        QuarantinedSubscriptionEvent::Quarantined => {
                            return Ok(BlockedStreamRetried {
                                state: Blocked(StillBlocked::Poison),
                                inspected,
                                applied,
                            });
                        }
                    }
                }
                match record_subscription_application_failure(
                    db,
                    key,
                    event,
                    retry.lease,
                    ApplicationFailureKind::Transient,
                    failure.message,
                    &mut lease_active,
                )
                .await
                .map_err(RecordFailure)?
                {
                    RecordedApplicationFailure::AlreadyApplied => applied += 1,
                    RecordedApplicationFailure::Recorded => {
                        break 'stream Some(StillBlocked::Transient);
                    }
                }
            }
            if events.len() < usize::from(limit) {
                break None;
            }
        };
    held(&mut lease_active)?;
    let reason = match stopped {
        Some(reason) => Some(reason),
        None => {
            let current = db
                .read_blocked_stream(SELECT_BLOCKED, key, stream_id)
                .await
                .map_err(ReadBlockedStream)?;
            held(&mut lease_active)?;
            match current {
                Some(row) if !row.valid_for(key, stream_id) => return Err(InvalidBlockedStream),
                Some(row) if row.last_seen_global_position > last_inspected => {
                    Some(StillBlocked::Deferred)
                }
                _ => None,
            }
        }
    };
    let (statements, state) = match reason {
        Some(reason) => (MARK_BLOCKED, Blocked(reason)),
        None => (RESOLVE, Resolved),
    };
    db.write_stream_state(statements, key, stream_id)
        .await
        .map_err(WriteState)?;
    held(&mut lease_active)?;
    Ok(BlockedStreamRetried {
        state,
        inspected,
        applied,
    })
}

#[cfg(test)]
#[path = "subscription_stream_retry_tests.rs"]
mod tests;
