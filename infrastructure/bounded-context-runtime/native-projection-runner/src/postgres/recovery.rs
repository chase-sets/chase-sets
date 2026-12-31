use super::{
    Endpoints, Error, Handler, Projection, Session,
    clock::{self, Clock},
    job::{commit, rollback},
    lease::fenced,
    member::{Boxed, Member},
    target::Target,
};
use crate::{
    pass::{Left, pass},
    recovery::{self, Generation, GroupState, Step},
};
use chase_sets_bounded_context_runtime::{CheckpointRecoveryRow, load_checkpoint_recovery_state};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::time::{Duration, Instant};
use tokio_postgres::types::ToSql;

/// What one leased recovery call did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recovery {
    /// The group was healthy at this revision; nothing changed.
    Current,
    /// A rebuild toward this revision started and the subscription was cleared.
    Reset,
    /// Replay passes into the rebuilding generation applied events and are not
    /// yet caught up.
    Replayed { checkpoint: i64, processed: u64 },
    /// The replay was caught up; the generation is active at this revision.
    Completed { checkpoint: i64 },
}

/// What a caller asks of one leased step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Request {
    /// Reset only when the group needs it: a crash, a revision change or an
    /// unfinished rebuild.
    Recover,
    /// An operator's rebuild (the incumbent's `rebuild-projection-group`): reset
    /// even a current group. A group already rebuilding is not reset again; the
    /// step continues that rebuild. Callers continue with `Recover` once a step
    /// has started or continued the rebuild.
    Rebuild,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Recovered {
    pub owner_id: String,
    pub fencing_token: i64,
    pub step: Recovery,
}

/// One step of the incumbent's reset and replay for a group that declares how it
/// resets (`Projection::RESET`), under the group lease. Callers repeat it until it reports `Completed` or `Current`.
/// None means contention. Another build's revision, or a group with no
/// generation, is refused (`Error::Generation`): that needs a handback.
pub async fn recover_fenced<P: Projection>(
    projection: P,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    if P::RESET.is_none() {
        return Err(Error::Identity);
    }
    recover(Member::of(&projection), endpoints, owner, request).await
}

fn recover<'a>(
    member: Member<'a>,
    endpoints: Endpoints<'a>,
    owner: &'a str,
    request: Request,
) -> Boxed<'a, Option<Recovered>> {
    let config = member.replay;
    Box::pin(fenced(
        config,
        endpoints,
        owner,
        async move |source, session, active, owner_id, token| {
            let done = |step| {
                WorkerLeaseWork::Drained(Ok(Recovered {
                    owner_id: owner_id.to_owned(),
                    fencing_token: token,
                    step,
                }))
            };
            let clock = Clock::new(config.pass_timeout);
            let reset = async |handler: &mut Handler<'_>| member.reset(handler).await;
            let (step, started_at) =
                match prepare(&[config], &session, active, token, request, &clock, reset).await {
                    Ok(prepared) => prepared,
                    Err(Error::Drain) => {
                        return WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain));
                    }
                    Err(e) => return WorkerLeaseWork::Drained(Err(e)),
                };
            let generation = match step {
                Step::Current => return done(Recovery::Current),
                Step::Reset => return done(Recovery::Reset),
                Step::Refuse => return WorkerLeaseWork::Drained(Err(Error::Generation)),
                Step::Replay(generation) => generation,
            };
            let Some(started_at) = started_at else {
                return WorkerLeaseWork::Drained(Err(Error::Generation));
            };
            let target =
                Target::rebuilding(session, active, member, generation, started_at, &clock);
            let mut target = match target.await {
                Ok(t) => t.with_source(source),
                Err(e) => return WorkerLeaseWork::Drained(Err(e)),
            };
            // Replay passes back to back on these sessions while another pass and
            // the settle (bounded by the longest pass so far) still fit inside
            // the pass deadline, and for at most half of it. One that runs out of time
            // after another applied events leaves the rest to the next call.
            let r = tokio::time::timeout_at(clock.backstop(), async {
                let mut total = 0u64;
                let mut last = 0i64;
                let mut longest = Duration::ZERO;
                let replayed = |checkpoint, processed| Recovery::Replayed {
                    checkpoint,
                    processed,
                };
                loop {
                    let began = Instant::now();
                    let passed = pass(source, &mut target, owner_id, token, active).await;
                    let (receipt, left) = match passed {
                        Err(Error::Overrun) if total > 0 => return Ok(replayed(last, total)),
                        passed => passed?,
                    };
                    longest = longest.max(began.elapsed());
                    let super::Receipt::Applied {
                        checkpoint,
                        processed,
                    } = receipt
                    else {
                        return Err(Error::State);
                    };
                    total = total.saturating_add(processed);
                    last = checkpoint;
                    if left == Left::Waits {
                        return match total {
                            0 => Err(Error::Waiting),
                            _ => Ok(replayed(last, total)),
                        };
                    }
                    if left == Left::Idle {
                        let settled = target.settle_rebuild(&[config.checkpoint]).await;
                        return match settled.map_err(|error| target.ended(error)) {
                            Err(Error::Overrun) if total > 0 => Ok(replayed(last, total)),
                            settled => settled.map(|()| Recovery::Completed { checkpoint }),
                        };
                    }
                    let elapsed = clock.elapsed();
                    if elapsed >= config.pass_timeout / 2
                        || elapsed.saturating_add(longest.saturating_mul(2)) >= config.pass_timeout
                    {
                        return Ok(replayed(checkpoint, total));
                    }
                }
            })
            .await;
            match r {
                Ok(Ok(step)) if target.drained() => done(step),
                Ok(Err(e)) if target.drained() => WorkerLeaseWork::Drained(Err(e)),
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    ))
}

/// Whether a crash may have emptied rows this subscription applied before its
/// checkpoint first moved; `row` is its recovery row. `ZERO_CHECKPOINT_LOST` then
/// says whether it did, or writes the zero marker of one that applied nothing yet,
/// in the caller's transaction if one is open. A checkpoint that moved, or a marker
/// beside one at 0, needs no second read.
pub(super) fn may_have_lost_rows(row: Option<CheckpointRecoveryRow>) -> bool {
    !row.is_some_and(|r| r.last_global_position != 0 || r.recovery_global_position.is_some())
}

/// Reads the locked generation row, revision and each subscription's recovery
/// marker (`configs`, one per subscription of the group, the first naming the
/// group), and performs a reset in the same transaction when one is due: any
/// subscription needing recovery resets the whole group, as the incumbent's
/// group status does. Returns the step and the generation row's start time,
/// which fences a replay on this one rebuild. Every other step leaves the
/// database unchanged. `Error::Drain` means the outcome is uncertain.
pub(super) async fn prepare(
    configs: &[crate::Replay],
    session: &Session,
    active: &dyn Fn() -> bool,
    token: i64,
    request: Request,
    clock: &Clock,
    group_reset: impl AsyncFnOnce(&mut Handler<'_>) -> Result<(), Error>,
) -> Result<(Step, Option<String>), Error> {
    let Some(&config) = configs.first() else {
        return Err(Error::Identity);
    };
    let client = session.db.client();
    if !active() {
        return Err(Error::Lease);
    }
    clock.applying()?;
    let configured = config.statement_seconds.get().into();
    let begin = match clock.opening(Duration::from_secs(configured)) {
        Some(timeout) => format!("{}; {}", config.begin_sql(), clock::statement(timeout)),
        None => config.begin_sql(),
    };
    client
        .batch_execute(&begin)
        .await
        .map_err(|_| Error::Drain)?;
    let r = async {
        // Ahead of every statement: the lease, the time left, and a timeout no longer
        // than that.
        let lease = async || {
            if !active() {
                return Err(Error::Lease);
            }
            clock.check()?;
            if let Some(timeout) = clock.shorten() {
                let shortened = clock::statement(timeout);
                let set = client.batch_execute(&shortened).await;
                set.map_err(|_| Error::Database)?;
            }
            Ok(())
        };
        let ids: [&(dyn ToSql + Sync); 2] = [&config.target, &config.projection];
        lease().await?;
        let generation = client
            .query_opt(recovery::GENERATION, &ids)
            .await
            .map_err(|_| Error::Recovery)?
            .map(|row| {
                Ok::<_, tokio_postgres::Error>(Generation {
                    state: row.try_get(0)?,
                    rebuilding: row.try_get(1)?,
                    target_revision: row.try_get(2)?,
                    started_at: row.try_get(3)?,
                })
            })
            .transpose()
            .map_err(|_| Error::Recovery)?;
        lease().await?;
        let revision = client
            .query_opt(recovery::REVISION, &ids)
            .await
            .map_err(|_| Error::Recovery)?
            .map(|row| row.try_get(0))
            .transpose()
            .map_err(|_| Error::Recovery)?;
        let mut recovery_required = false;
        for member in configs {
            lease().await?;
            let mut stored = None;
            recovery_required |=
                load_checkpoint_recovery_state(member.checkpoint, async |sql, key| {
                    stored = client
                        .query_opt(sql, &[&key])
                        .await
                        .map_err(|_| Error::Recovery)?
                        .map(|r| {
                            Ok::<_, Error>(CheckpointRecoveryRow {
                                last_global_position: r.try_get(0).map_err(|_| Error::Recovery)?,
                                recovery_global_position: r
                                    .try_get(1)
                                    .map_err(|_| Error::Recovery)?,
                            })
                        })
                        .transpose()?;
                    Ok::<_, Error>(stored)
                })
                .await
                .map_err(|_| Error::Recovery)?
                .recovery_required;
            if may_have_lost_rows(stored) {
                lease().await?;
                recovery_required |= client
                    .query_one(recovery::ZERO_CHECKPOINT_LOST, &[&member.checkpoint])
                    .await
                    .and_then(|row| row.try_get::<_, bool>(0))
                    .map_err(|_| Error::Recovery)?;
            }
        }
        let started_at = generation.as_ref().and_then(|g| g.started_at.clone());
        // An operator's rebuild resets a group that is serving. One already
        // rebuilding continues as a recovery would, so a repeated request never
        // restarts it, and another build's revision still refuses.
        let rebuild =
            request == Request::Rebuild && generation.as_ref().is_some_and(|g| g.state == "active");
        let step = recovery::decide(
            config.revision,
            &GroupState {
                generation,
                revision,
            },
            recovery_required || rebuild,
        );
        if step == Step::Reset {
            reset(configs, session, active, &lease, token, clock, group_reset).await?;
        }
        Ok((step, started_at))
    }
    .await
    .map_err(|error| if active() { clock.fault(error) } else { error });
    clock.closed();
    // Commit only a reset; every other step read under locks it now releases.
    let reset = matches!(r, Ok((Step::Reset, _)));
    if reset && active() {
        commit(client).await?;
        return r;
    }
    rollback(client).await?;
    if reset { Err(Error::Lease) } else { r }
}

/// The incumbent's `resetProjectionGroup`: start the rebuilding generation,
/// run the group's own reset (`group.reset`) once, then reset each
/// subscription in manifest order (`deleteSubscriptionCheckpoint` and the rest
/// of `runner.reset`). A checkpoint a newer fence wrote stays and refuses the
/// reset.
async fn reset(
    configs: &[crate::Replay],
    session: &Session,
    active: &dyn Fn() -> bool,
    lease: &impl AsyncFn() -> Result<(), Error>,
    token: i64,
    clock: &Clock,
    group_reset: impl AsyncFnOnce(&mut Handler<'_>) -> Result<(), Error>,
) -> Result<(), Error> {
    let config = configs.first().copied().ok_or(Error::Identity)?;
    let client = session.db.client();
    let revision = i32::try_from(config.revision).map_err(|_| Error::Identity)?;
    let fence = Some(token);
    lease().await?;
    client
        .query_one(
            recovery::START_REBUILD,
            &[&config.target, &config.projection, &revision],
        )
        .await
        .map_err(|_| Error::Database)?;
    lease().await?;
    client
        .query_one(recovery::RESET_PATH, &[&session.schema])
        .await
        .map_err(|_| Error::Database)?;
    // The reset shares the call's time, so an overrun rolls back and releases the
    // lease instead of reaching the host's request limit.
    let mut handler = Handler::new(client, active, None, "", &config, false).timed(clock);
    group_reset(&mut handler).await?;
    for member in configs {
        clear(client, lease, member.checkpoint, fence).await?;
    }
    lease().await
}

/// One subscription's part of the reset: its checkpoint, ledger, recovery
/// marker, cascade progress and open errors.
async fn clear(
    client: &tokio_postgres::Client,
    lease: &impl AsyncFn() -> Result<(), Error>,
    key: &str,
    fence: Option<i64>,
) -> Result<(), Error> {
    lease().await?;
    client
        .execute(recovery::DELETE_CHECKPOINT, &[&key, &fence])
        .await
        .map_err(|_| Error::Database)?;
    let remains: bool = client
        .query_one(recovery::CHECKPOINT_REMAINS, &[&key])
        .await
        .map_err(|_| Error::Database)?
        .try_get(0)
        .map_err(|_| Error::Database)?;
    // A newer fence wrote the checkpoint: this holder lost the lease. The host
    // retires on a lost lease, as it does for a pass.
    if remains {
        return Err(Error::Lease);
    }
    lease().await?;
    client
        .execute(recovery::DELETE_APPLICATIONS, &[&key, &fence])
        .await
        .map_err(|_| Error::Database)?;
    for statement in [
        recovery::DELETE_MARKER,
        recovery::DELETE_CASCADE,
        recovery::RESOLVE_BLOCKED,
        recovery::RESOLVE_POISON,
    ] {
        lease().await?;
        client
            .execute(statement, &[&key])
            .await
            .map_err(|_| Error::Database)?;
    }
    lease().await
}
