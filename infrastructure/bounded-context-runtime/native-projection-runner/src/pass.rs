use crate::{
    Cascades, Fact, Replay,
    postgres::{Error, Receipt, source::Source, target::Target},
};
use chase_sets_bounded_context_runtime::*;
use chase_sets_event_core_postgres_read_model::EventPageStatement;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(test)]
#[path = "pass_tests.rs"]
mod tests;

/// Which events of a page share a transaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Transactions {
    /// All of them, unless the checkpoint stride is smaller than the page.
    Page,
    /// None: each has its own.
    Event,
    /// Those up to and including the next that appends something.
    Output,
}

/// How a pass left its subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Left {
    /// It applied events; more may follow.
    Moved,
    /// It found the subscription caught up: an empty page up to the source head.
    Idle,
    /// An event of an independent source waits for another projection. It is recorded for
    /// another try and what came before it is saved, as after any passing failure.
    Waits,
}

/// The events of one pass. `cut`: their payloads filled the page, and more events follow.
pub(crate) struct Page {
    pub facts: Vec<Fact>,
    pub cut: bool,
}

/// One fenced pass of a subscription, and how it left it.
pub(crate) async fn pass(
    s: &Source,
    t: &mut Target<'_>,
    owner: &str,
    token: i64,
    active: &(impl Fn() -> bool + ?Sized),
) -> Result<(Receipt, Left), Error> {
    t.begin_pass();
    let member = t.member();
    let config = member.replay;
    let lease = SubscriptionCheckpointLease {
        projection: config.projection,
        source_context: config.source,
        subscription_version: config.version,
        owner,
        fencing_token: token,
    };
    let clock = t.clock();
    let passed = replay(
        (
            config,
            member.stream_prefixes,
            member.unhandled,
            member.transactions(),
            member.independent,
        ),
        t,
        lease,
        active,
        async |target, sql, key| target.recovery(sql, key).await,
        async |sql, k, table| clock.read(s.head(sql, k, table)).await?,
        async |stmt| {
            let page = s.page(stmt, &config, member.stream_prefixes);
            clock.read(page).await?
        },
    )
    .await;
    passed.map_err(|error| t.ended(error))
}

/// How a handler's failure is recorded: a rejection quarantines the stream, an
/// exhausted transaction budget may escalate, a pass that ran out of time leaves
/// nothing, and anything else retries. An
/// append whose owner predicate is still open after its second try escalates as
/// the budget does: later passes retry it, and it is quarantined once its
/// application is a minute old. The incumbent quarantines it at once.
pub(crate) fn classify(config: &Replay, err: &Error) -> SubscriptionHandlerFailure<'static> {
    SubscriptionHandlerFailure {
        kind: match err {
            Error::Handler => SubscriptionHandlerFailureKind::Permanent,
            Error::TransactionBudget | Error::Unsettled => {
                SubscriptionHandlerFailureKind::TransactionBudgetExceeded
            }
            Error::Overrun => SubscriptionHandlerFailureKind::OutOfTime,
            Error::Waiting => SubscriptionHandlerFailureKind::Waiting,
            _ => SubscriptionHandlerFailureKind::Transient,
        },
        message: if matches!(err, Error::Handler) {
            config.rejected
        } else {
            config.interrupted
        },
        stack: None,
    }
}

fn classifying(config: &Replay) -> impl for<'e> Fn(&'e Error) -> SubscriptionHandlerFailure<'e> {
    move |err| classify(config, err)
}

/// Whether a page ended at an event whose handler waits, which has rolled back.
fn waits(ended: &ApplySubscriptionPageError<Error>) -> bool {
    use ApplySubscriptionPageError::Event;
    use MatchedSubscriptionEventError::Application;
    matches!(
        ended,
        Event(Application(ApplySubscriptionEventError {
            cause: ApplySubscriptionEventCause::Handler(Error::Waiting),
            rollback_failure: None,
        }))
    )
}

/// stream_prefixes narrows the page as the incumbent's streamPrefixes do;
/// unhandled types are read past without a claim, as the incumbent does. A
/// page that fails for a passing reason is applied again in the same pass, one
/// event at a time. With `Transactions::Event` it starts with that, so a projection
/// that asks something outside does so once. An event that waits ends the pass of an
/// `independent` source without an error, and of any other with `Error::Waiting`.
async fn replay<T: SubscriptionBatchTarget<Fact, Error = Error>>(
    (config, stream_prefixes, unhandled, transactions, independent): (
        Replay,
        &'static [&'static str],
        &'static [&'static str],
        Transactions,
        bool,
    ),
    t: &mut T,
    lease: SubscriptionCheckpointLease<'_>,
    active: &(impl Fn() -> bool + ?Sized),
    recovery: impl AsyncFn(&T, &'static str, &str) -> Result<Option<CheckpointRecoveryRow>, Error>,
    head: impl AsyncFn(&'static str, i64, &'static str) -> Result<Option<String>, Error>,
    events: impl AsyncFnOnce(EventPageStatement<'_>) -> Result<Page, Error>,
) -> Result<(Receipt, Left), Error> {
    let mut started_without_checkpoint = false;
    let prep = prepare_subscription_replay(
        config.checkpoint,
        active,
        async |sql, k| {
            let row = recovery(t, sql, k).await?;
            started_without_checkpoint = row.is_none();
            Ok::<_, Error>(row)
        },
        &head,
    )
    .await
    .map_err(|_| Error::Recovery)?;
    let start = prep.after_global_position();
    let mut positions: Vec<i64> = Vec::new();
    let mut cut = false;
    let page = prep
        .read_page(
            SubscriptionPageSelection {
                event_types: config.event_types,
                stream_prefixes,
                limit: 100,
            },
            active,
            head,
            async |stmt| {
                let page = events(stmt).await?;
                positions.extend(page.facts.iter().map(|fact| fact.position));
                cut = page.cut;
                Ok(page.facts)
            },
        )
        .await
        .map_err(|_| Error::Source)?;
    let page = if cut { page.cut_short() } else { page };
    let mut clock = IdleCheckpointClock::default();
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    };
    // What was saved, but for a pass that waits: only its rows say how far it came.
    let saved = match page.into_idle() {
        Ok(idle) => {
            let r = idle
                .settle(lease, &mut clock, now, true, active, async |op| {
                    t.write_checkpoint(op).await
                })
                .await
                .map_err(|_| Error::Cursor)?;
            Some((r.last_global_position, 0, false, Left::Idle))
        }
        Err(page) => {
            let settings = ApplySubscriptionPageSettings {
                lease,
                policy: SubscriptionErrorPolicy::StrictPerStream,
                checkpoint_stride: config.checkpoint_stride,
                settle_idle_checkpoints: true,
                target_context: config.target,
                batch_bounded_cascades: matches!(config.cascades, Cascades::Bounded { .. }),
                budget_escalation_ms: 60_000.try_into().unwrap(),
            };
            let handled = |e: &Fact| {
                let kind = e.kind.as_str();
                config.event_types.contains(&kind) && !unhandled.contains(&kind)
            };
            let failure = classifying(&config);
            let applied = match transactions {
                Transactions::Page => {
                    page.apply_batched(t, settings, &mut clock, now, active, handled, failure)
                        .await
                }
                Transactions::Event => {
                    page.apply_individually(t, settings, &mut clock, now, active, handled, failure)
                        .await
                }
                Transactions::Output => {
                    page.apply_to_outputs(t, settings, &mut clock, now, active, handled, failure)
                        .await
                }
            };
            match applied {
                Ok(r) => {
                    // Replay starts at zero without a row. A committed partial cascade
                    // persists its site cursor, not a checkpoint past the pending event.
                    let first_chunk = started_without_checkpoint
                        && r.checkpoint_before_pass == 0
                        && r.cascade_in_progress
                        && r.last_checkpointed_global_position == 0;
                    let checkpoint = r.last_checkpointed_global_position;
                    Some((checkpoint, r.processed, first_chunk, Left::Moved))
                }
                Err(ended) if waits(&ended) && independent => None,
                Err(ended) if waits(&ended) => return Err(Error::Waiting),
                Err(_) => return Err(Error::Database),
            }
        }
    };
    let confirmed =
        load_checkpoint_recovery_state(config.checkpoint, async |sql, k| recovery(t, sql, k).await)
            .await
            .map_err(|_| Error::Recovery)?;
    let (checkpoint, processed, left, matches) = match saved {
        Some((checkpoint, processed, first_chunk, left)) => {
            let matches = confirmed.checkpoint == Some(checkpoint)
                || (first_chunk && confirmed.checkpoint.is_none());
            (checkpoint, processed, left, matches)
        }
        None => {
            let checkpoint = confirmed.checkpoint.unwrap_or(0);
            let before = positions.iter().filter(|at| **at <= checkpoint).count();
            let matches = match confirmed.checkpoint {
                Some(at) => at >= start,
                None => started_without_checkpoint,
            };
            (checkpoint, before as u64, Left::Waits, matches)
        }
    };
    if !active() || confirmed.recovery_required || !matches {
        return Err(Error::Cursor);
    }
    Ok((
        Receipt::Applied {
            checkpoint,
            processed,
        },
        left,
    ))
}
