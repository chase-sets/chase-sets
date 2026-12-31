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

/// The receipt, and whether the pass found the subscription caught up (an
/// empty page up to the source head) rather than applying events.
pub(crate) async fn pass(
    s: &Source,
    t: &mut Target<'_>,
    owner: &str,
    token: i64,
    active: &(impl Fn() -> bool + ?Sized),
) -> Result<(Receipt, bool), Error> {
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
            member.asks,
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

/// stream_prefixes narrows the page as the incumbent's streamPrefixes do;
/// unhandled types are read past without a claim, as the incumbent does. A
/// page that fails for a passing reason is applied again in the same pass, one
/// event at a time. A projection that `asks` starts with that, so it asks once.
async fn replay<T: SubscriptionBatchTarget<Fact, Error = Error>>(
    (config, stream_prefixes, unhandled, asks): (
        Replay,
        &'static [&'static str],
        &'static [&'static str],
        bool,
    ),
    t: &mut T,
    lease: SubscriptionCheckpointLease<'_>,
    active: &(impl Fn() -> bool + ?Sized),
    recovery: impl AsyncFn(&T, &'static str, &str) -> Result<Option<CheckpointRecoveryRow>, Error>,
    head: impl AsyncFn(&'static str, i64, &'static str) -> Result<Option<String>, Error>,
    events: impl AsyncFnOnce(EventPageStatement<'_>) -> Result<Vec<Fact>, Error>,
) -> Result<(Receipt, bool), Error> {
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
    let page = prep
        .read_page(
            SubscriptionPageSelection {
                event_types: config.event_types,
                stream_prefixes,
                limit: 100,
            },
            active,
            head,
            events,
        )
        .await
        .map_err(|_| Error::Source)?;
    let mut clock = IdleCheckpointClock::default();
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    };
    let (checkpoint, processed, first_chunk, idle) = match page.into_idle() {
        Ok(idle) => {
            let r = idle
                .settle(lease, &mut clock, now, true, active, async |op| {
                    t.write_checkpoint(op).await
                })
                .await
                .map_err(|_| Error::Cursor)?;
            (r.last_global_position, 0, false, true)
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
            let r = if asks {
                page.apply_individually(t, settings, &mut clock, now, active, handled, failure)
                    .await
            } else {
                page.apply_batched(t, settings, &mut clock, now, active, handled, failure)
                    .await
            }
            .map_err(|_| Error::Database)?;
            // Replay starts at zero without a row. A committed partial cascade
            // persists its site cursor, not a checkpoint past the pending event.
            let first_chunk = started_without_checkpoint
                && r.checkpoint_before_pass == 0
                && r.cascade_in_progress
                && r.last_checkpointed_global_position == 0;
            (
                r.last_checkpointed_global_position,
                r.processed,
                first_chunk,
                false,
            )
        }
    };
    let confirmed =
        load_checkpoint_recovery_state(config.checkpoint, async |sql, k| recovery(t, sql, k).await)
            .await
            .map_err(|_| Error::Recovery)?;
    let matches =
        confirmed.checkpoint == Some(checkpoint) || (first_chunk && confirmed.checkpoint.is_none());
    if !active() || confirmed.recovery_required || !matches {
        return Err(Error::Cursor);
    }
    Ok((
        Receipt::Applied {
            checkpoint,
            processed,
        },
        idle,
    ))
}
