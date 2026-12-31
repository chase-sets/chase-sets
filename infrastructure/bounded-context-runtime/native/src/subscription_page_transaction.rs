use std::{collections::HashSet, future::Future};

use crate::{
    ApplicationClaim, ApplicationError, ApplicationEvent, ApplicationLease, ApplicationOperation,
    ApplicationReply, ApplySubscriptionPageError, ApplySubscriptionPageSettings,
    MatchedSubscriptionEventError, SubscriptionErrorPolicy, SubscriptionEvent,
    SubscriptionHandlerFailure, SubscriptionHandlerFailureKind, SubscriptionHandlerProgress,
    SubscriptionPageTarget, claim_subscription_application, subscription_stream::DEFER,
};

/// Same statement as the incumbent `loadProjectionBlockedStreamsForBatch`.
/// `$2` is a deduplicated `text[]` of stream IDs.
pub(crate) const SELECT_BLOCKED_STREAMS: &str = r#"SELECT stream_id
FROM event_projection_blocked_streams
WHERE projection_key = $1
  AND stream_id = ANY($2::text[])
  AND state IN ('blocked', 'retrying')"#;

/// Page-specific operations use the same target session as begin, ledger and
/// commit. The blocked-stream snapshot includes both blocked and retrying rows.
/// During individual fallback the stream operations are independently durable.
/// The runtime owns both stream statements; targets execute them as given
/// (`defer` binds `$1` key, `$2` stream, `$3` position, `$4` version).
pub trait SubscriptionBatchTarget<T>: SubscriptionPageTarget<T> {
    fn blocked_streams(
        &mut self,
        statement: &'static str,
        key: &str,
        streams: &[&str],
    ) -> impl Future<Output = Result<HashSet<String>, Self::Error>>;
    fn defer(
        &mut self,
        statement: &'static str,
        key: &str,
        event: ApplicationEvent<'_>,
    ) -> impl Future<Output = Result<(), Self::Error>>;
    /// `next` is on `event`'s stream, and the open transaction applies it right
    /// after `event`, or commits neither. So `event`'s handler, which
    /// `apply_in_page` runs next, may leave to it what it would do again.
    fn leave_to_next(&mut self, event: &T, next: &T) {
        let _ = (event, next);
    }
    /// Whether the last handler left something to its stream's next event. The
    /// page then starts that event whatever `may_start` says.
    fn owes_next(&self) -> bool {
        false
    }
    /// Run only the handler. With a cascade controller, also report whether
    /// it visited a site. Cleanup/ledger errors are not handler failures.
    /// `shared_page` is true when other events share the transaction, so an
    /// incomplete cascade rolls the whole page back for the individual path.
    fn apply_in_page(
        &mut self,
        row: &T,
        bounded_cascade: bool,
        shared_page: bool,
    ) -> impl Future<Output = Result<(SubscriptionHandlerProgress, bool), Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum PageTransactionError<E> {
    LeaseLost,
    InvalidEvent,
    Begin(E),
    Streams(E),
    Defer(E),
    Ledger(ApplicationError<E>),
    Handler {
        index: usize,
        error: E,
    },
    CascadeNeedsOwnTransaction,
    /// The event that the one before it left its work to does not run in this
    /// page, because it was already applied.
    LeftUndone,
    CommitUnconfirmed(E),
    Rollback {
        cause: Box<Self>,
        error: E,
    },
}

/// How many events one transaction holds.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PageSpan {
    /// All of them.
    Whole,
    /// Those up to the first whose handler appended something.
    ToOutput,
}

pub(crate) enum PageOutcome<E> {
    /// `done` counts the page's events up to the one its time refused, or through the
    /// one that ended its span.
    Committed {
        incomplete: Option<u64>,
        done: usize,
    },
    Individual {
        known: Option<(usize, E)>,
    },
}

/// The retained permanent failure does not bypass stream ordering: an
/// earlier individual fallback may have just quarantined the same stream.
pub(crate) async fn defer_known_if_blocked<T: SubscriptionEvent, D: SubscriptionBatchTarget<T>>(
    db: &mut D,
    key: &str,
    row: &T,
    active: &mut impl FnMut() -> bool,
) -> Result<bool, MatchedSubscriptionEventError<D::Error>> {
    use MatchedSubscriptionEventError::{LeaseLost, ReadBlockedStream, RecordDeferred};
    let event = row.application_identity();
    let blocked = db
        .blocked_streams(SELECT_BLOCKED_STREAMS, key, &[event.stream_id])
        .await
        .map_err(ReadBlockedStream)?;
    if !active() {
        return Err(LeaseLost);
    }
    if !blocked.contains(event.stream_id) {
        return Ok(false);
    }
    db.defer(DEFER, key, event).await.map_err(RecordDeferred)?;
    if !active() {
        return Err(LeaseLost);
    }
    Ok(true)
}

pub(crate) async fn attempt_page<T: SubscriptionEvent, D: SubscriptionBatchTarget<T>>(
    db: &mut D,
    key: &str,
    events: &[T],
    settings: ApplySubscriptionPageSettings<'_>,
    span: PageSpan,
    active: &mut impl FnMut() -> bool,
    matches: &mut impl FnMut(&T) -> bool,
    classify: &mut impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailure<'e>,
) -> Result<PageOutcome<D::Error>, ApplySubscriptionPageError<D::Error>> {
    use PageTransactionError::*;
    let lease = ApplicationLease {
        owner_id: settings.lease.owner,
        fencing_token: settings.lease.fencing_token,
    };
    let single = events.len() == 1;
    let bounded = single || settings.batch_bounded_cascades;
    let check = |active: &mut dyn FnMut() -> bool| if active() { Ok(()) } else { Err(LeaseLost) };
    check(active).map_err(ApplySubscriptionPageError::PageTransaction)?;
    let mut started = 0usize;
    let result = async {
        db.begin().await.map_err(Begin)?;
        check(active)?;
        let rows: Vec<_> = events
            .iter()
            .enumerate()
            .filter(|(_, r)| matches(r))
            .collect();
        let mut ids = HashSet::new();
        for (_, row) in &rows {
            let event = row.application_identity();
            if !event.valid_for_lease(key, lease) || !ids.insert(event.id) {
                return Err(InvalidEvent);
            }
        }
        let blocked =
            if settings.policy == SubscriptionErrorPolicy::StrictPerStream && !rows.is_empty() {
                let mut seen = HashSet::new();
                let streams: Vec<_> = rows
                    .iter()
                    .map(|(_, r)| r.application_identity().stream_id)
                    .filter(|stream| seen.insert(*stream))
                    .collect();
                db.blocked_streams(SELECT_BLOCKED_STREAMS, key, &streams)
                    .await
                    .map_err(Streams)?
            } else {
                HashSet::new()
            };
        let mut complete = Vec::new();
        let mut incomplete = None;
        let mut done = events.len();
        let mut rows = rows.into_iter().peekable();
        while let Some((index, row)) = rows.next() {
            check(active)?;
            // Nothing is claimed or deferred for an event the page does not reach.
            if started > 0 && !db.owes_next() && !db.may_start(true) {
                done = index;
                break;
            }
            started += 1;
            let event = row.application_identity();
            if blocked.contains(event.stream_id) {
                db.defer(DEFER, key, event).await.map_err(Defer)?;
                continue;
            }
            let ApplicationClaim::Claimed(claim) =
                claim_subscription_application(key, event, lease, &mut *active, async |op| {
                    db.ledger(op).await
                })
                .await
                .map_err(Ledger)?
            else {
                if db.owes_next() {
                    return Err(LeftUndone);
                }
                continue;
            };
            check(active)?;
            // A transaction that may end at any event leaves nothing to the next one.
            if span == PageSpan::Whole
                && let Some((_, next)) = rows.peek()
                && next.application_identity().stream_id == event.stream_id
            {
                db.leave_to_next(row, next);
            }
            let (progress, visited) = db
                .apply_in_page(row, bounded, !single)
                .await
                .map_err(|error| Handler { index, error })?;
            check(active)?;
            match progress {
                SubscriptionHandlerProgress::CascadeIncomplete { refreshed } if single => {
                    incomplete = Some(refreshed)
                }
                SubscriptionHandlerProgress::CascadeIncomplete { .. } => {
                    return Err(CascadeNeedsOwnTransaction);
                }
                SubscriptionHandlerProgress::Complete {
                    output_global_positions,
                } => {
                    if bounded && (!settings.batch_bounded_cascades || visited) {
                        let reply = db
                            .ledger(ApplicationOperation::ClearCascade {
                                key,
                                event_id: row.application_identity().id,
                            })
                            .await
                            .map_err(|e| Ledger(ApplicationError::Query(e)))?;
                        if !matches!(reply, ApplicationReply::Affected(_)) {
                            return Err(Ledger(ApplicationError::InvalidReply));
                        }
                    }
                    if span == PageSpan::Whole {
                        complete.push((claim, output_global_positions));
                        continue;
                    }
                    let output = output_global_positions.as_deref();
                    // At once, so that the locks of an append are held for one statement more.
                    claim
                        .complete(output, &mut *active, async |op| db.ledger(op).await)
                        .await
                        .map_err(Ledger)?;
                    if output.is_some_and(|positions| !positions.is_empty()) {
                        done = index + 1;
                        break;
                    }
                }
            }
        }
        for (claim, positions) in complete {
            claim
                .complete(positions.as_deref(), &mut *active, async |op| {
                    db.ledger(op).await
                })
                .await
                .map_err(Ledger)?;
        }
        check(active)?;
        db.commit().await.map_err(CommitUnconfirmed)?;
        Ok(PageOutcome::Committed { incomplete, done })
    }
    .await;
    let cause = match result {
        Ok(done) => return Ok(done),
        Err(cause) => cause,
    };
    if let Err(error) = db.rollback().await {
        return Err(ApplySubscriptionPageError::PageTransaction(Rollback {
            cause: Box::new(cause),
            error,
        }));
    }
    let out_of_time = match &cause {
        Begin(e)
        | Streams(e)
        | Defer(e)
        | Ledger(ApplicationError::Query(e))
        | Handler { error: e, .. } => classify(e).kind == SubscriptionHandlerFailureKind::OutOfTime,
        _ => false,
    };
    let known = match cause {
        // The page's time ends before the pass's, so its events still have the
        // rest on their own. The first event had all of it, which ends the pass:
        // here, or after what earlier transactions of the page have applied.
        cause if out_of_time => {
            if started < 2 && span == PageSpan::Whole {
                return Err(ApplySubscriptionPageError::PageTransaction(cause));
            }
            None
        }
        Handler { index, error } => {
            let retained = match classify(&error).kind {
                SubscriptionHandlerFailureKind::Permanent => {
                    settings.policy != SubscriptionErrorPolicy::GlobalStrict
                }
                SubscriptionHandlerFailureKind::Waiting => span == PageSpan::ToOutput,
                _ => false,
            };
            retained.then_some((index, error))
        }
        CascadeNeedsOwnTransaction | LeftUndone => None,
        Begin(ref e) | Streams(ref e) | Defer(ref e) | Ledger(ApplicationError::Query(ref e))
            if settings.batch_bounded_cascades
                && classify(e).kind
                    == SubscriptionHandlerFailureKind::TransactionBudgetExceeded =>
        {
            None
        }
        other => return Err(ApplySubscriptionPageError::PageTransaction(other)),
    };
    Ok(PageOutcome::Individual { known })
}

#[cfg(test)]
#[path = "subscription_page_transaction_tests.rs"]
mod tests;
