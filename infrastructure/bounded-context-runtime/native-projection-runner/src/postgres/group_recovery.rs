//! Recovery and blocked-stream retry of a group with several subscriptions,
//! as `recover_fenced` and `retry_fenced` do for one: the incumbent's
//! `rebuildProjectionGroup` over every subscription of the group, as one
//! leased step per call. A reset starts one rebuilding generation, runs the
//! group's own reset once and clears each subscription; replay rounds run each
//! member's pass in manifest order, as the incumbent's drain does, until a
//! round finds every member caught up; that round settles (or cuts over) the
//! generation once no member's stream is blocked. A round in which a member waits
//! for another projection is no such round, and the other members go on.
use super::{
    Endpoint, Error, Handler, Retried,
    clock::Clock,
    group::{
        GroupRebuild, GroupRetry, MemberPass, Members, replay_round, retry_member, settle, valid,
    },
    lease::fenced_sources,
    member::{Boxed, Member},
    recovery::{Request, prepare},
    retry::STREAM_ID_LIMIT,
};
use crate::{Replay, recovery::Step};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::time::{Duration, Instant};

#[cfg(test)]
#[path = "group_recovery_tests.rs"]
mod tests;

/// What one leased group recovery call did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupRecovery {
    /// The group was healthy at this revision; nothing changed.
    Current,
    /// A rebuild toward this revision started and every subscription was cleared.
    Reset,
    /// Replay rounds applied events and the group is not yet caught up. Each
    /// member's events applied across this call's rounds, its last checkpoint
    /// and its blocked streams. A round that ran out of time leaves out the
    /// members no round of the call reached.
    Replayed { members: Vec<MemberPass> },
    /// A round found every member caught up; the generation is active at this
    /// revision.
    Completed { members: Vec<MemberPass> },
}

#[derive(Debug, PartialEq, Eq)]
pub struct GroupRecovered {
    pub owner_id: String,
    pub fencing_token: i64,
    pub step: GroupRecovery,
}

/// Folds one round into this call's totals, member by member. A round that ran out
/// of time is shorter: the members after it keep their totals.
pub(super) fn accumulate(totals: &mut Vec<MemberPass>, round: Vec<MemberPass>) {
    if totals.is_empty() {
        *totals = round;
        return;
    }
    for (total, pass) in totals.iter_mut().zip(round) {
        total.processed = total.processed.saturating_add(pass.processed);
        total.checkpoint = pass.checkpoint;
        total.blocked = pass.blocked;
    }
}

/// Whether these totals moved the rebuild, so that a call whose time ran out then
/// reports them instead of a failure.
fn moved(totals: &[MemberPass]) -> bool {
    totals.iter().any(|member| member.processed > 0)
}

/// Whether to stop after this round, as single recovery does between passes:
/// once half the deadline is spent, or when another round as long as the
/// longest so far, and the settle, would not fit.
pub(super) fn spent(elapsed: Duration, longest: Duration, timeout: Duration) -> bool {
    elapsed >= timeout / 2 || elapsed.saturating_add(longest.saturating_mul(2)) >= timeout
}

/// The members' common reset, if they all declare the same one.
pub(super) fn common_reset<M: Members>() -> Option<crate::recovery::Reset> {
    let first = (*M::RESETS.first()?)?;
    M::RESETS.iter().all(|r| *r == Some(first)).then_some(first)
}

/// One step of the incumbent's reset and replay of every subscription of the
/// group, under the group lease, each member reading its own source (`sources`
/// in member order). Callers repeat it until it reports `Completed` or
/// `Current`. None means contention. Another build's revision is refused
/// (`Error::Generation`); a blocked stream refuses the settle (`Error::State`).
pub async fn recover_group_fenced<M: Members>(
    members: M,
    sources: &[Endpoint<'_>],
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    if !valid(M::REPLAYS, M::ORDERS)
        || sources.len() != M::REPLAYS.len()
        || common_reset::<M>().is_none()
    {
        return Err(Error::Identity);
    }
    let members = members.members();
    recover(
        &members,
        M::REPLAYS,
        sources,
        target,
        control,
        owner,
        request,
    )
    .await
}

fn recover<'a>(
    members: &'a [Member<'a>],
    replays: &'static [Replay],
    sources: &'a [Endpoint<'a>],
    target: Endpoint<'a>,
    control: Endpoint<'a>,
    owner: &'a str,
    request: Request,
) -> Boxed<'a, Option<GroupRecovered>> {
    let Some(&first) = members.first() else {
        return Box::pin(async { Err(Error::Identity) });
    };
    let config = first.replay;
    Box::pin(fenced_sources(
        config,
        sources,
        target,
        control,
        owner,
        async move |sources, session, active, owner_id, token| {
            let done = |step| {
                WorkerLeaseWork::Drained(Ok(GroupRecovered {
                    owner_id: owner_id.to_owned(),
                    fencing_token: token,
                    step,
                }))
            };
            let clock = Clock::new(config.pass_timeout);
            let reset = async |handler: &mut Handler<'_>| first.reset(handler).await;
            let (step, started_at) =
                match prepare(replays, &session, active, token, request, &clock, reset).await {
                    Ok(prepared) => prepared,
                    Err(Error::Drain) => {
                        return WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain));
                    }
                    Err(e) => return WorkerLeaseWork::Drained(Err(e)),
                };
            let generation = match step {
                Step::Current => return done(GroupRecovery::Current),
                Step::Reset => return done(GroupRecovery::Reset),
                Step::Refuse => return WorkerLeaseWork::Drained(Err(Error::Generation)),
                Step::Replay(generation) => generation,
            };
            let Some(started_at) = started_at else {
                return WorkerLeaseWork::Drained(Err(Error::Generation));
            };
            let mut open = Some(session);
            let r = tokio::time::timeout_at(clock.backstop(), async {
                let mut totals: Vec<MemberPass> = Vec::new();
                let mut longest = Duration::ZERO;
                loop {
                    let Some(session) = open.take() else {
                        return Err((Error::State, true));
                    };
                    let rebuild = |session| GroupRebuild {
                        sources,
                        session,
                        active,
                        owner: owner_id,
                        token,
                        generation,
                        started_at: &started_at,
                        clock: &clock,
                    };
                    let began = Instant::now();
                    let round = match replay_round(members, rebuild(session)).await {
                        (Ok(round), _) => round,
                        (Err(Error::Overrun), true) if moved(&totals) => {
                            return Ok(GroupRecovery::Replayed { members: totals });
                        }
                        (Err(e), drained) => return Err((e, drained)),
                    };
                    longest = longest.max(began.elapsed());
                    let held = round.waits && !moved(&round.members);
                    accumulate(&mut totals, round.members);
                    let Some(session) = round.session else {
                        return if moved(&totals) {
                            Ok(GroupRecovery::Replayed { members: totals })
                        } else {
                            Err((Error::Overrun, true))
                        };
                    };
                    // Nothing is left but what waits, which another round would only ask again.
                    if held {
                        return if moved(&totals) {
                            Ok(GroupRecovery::Replayed { members: totals })
                        } else {
                            Err((Error::Waiting, true))
                        };
                    }
                    if round.idle {
                        return match settle(members, rebuild(session)).await {
                            (Ok(()), _) => Ok(GroupRecovery::Completed { members: totals }),
                            (Err(Error::Overrun), true) if moved(&totals) => {
                                Ok(GroupRecovery::Replayed { members: totals })
                            }
                            (Err(e), drained) => Err((e, drained)),
                        };
                    }
                    if spent(clock.elapsed(), longest, config.pass_timeout) {
                        return Ok(GroupRecovery::Replayed { members: totals });
                    }
                    open = Some(session);
                }
            })
            .await;
            match r {
                Ok(Ok(step)) => done(step),
                Ok(Err((e, true))) => WorkerLeaseWork::Drained(Err(e)),
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    ))
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint`, under the group lease, as `retry_fenced` does for a group of
/// one. An unknown checkpoint is refused before any session opens.
pub async fn retry_group_fenced<M: Members>(
    members: M,
    sources: &[Endpoint<'_>],
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    let index = M::REPLAYS.iter().position(|r| r.checkpoint == checkpoint);
    let Some(index) = index else {
        return Err(Error::Identity);
    };
    if !valid(M::REPLAYS, M::ORDERS)
        || sources.len() != M::REPLAYS.len()
        || stream.is_empty()
        || stream.len() > STREAM_ID_LIMIT
    {
        return Err(Error::Identity);
    }
    let members = members.members();
    retry(&members, index, sources, target, control, owner, stream).await
}

fn retry<'a>(
    members: &'a [Member<'a>],
    index: usize,
    sources: &'a [Endpoint<'a>],
    target: Endpoint<'a>,
    control: Endpoint<'a>,
    owner: &'a str,
    stream: &'a str,
) -> Boxed<'a, Option<Retried>> {
    let Some(first) = members.first() else {
        return Box::pin(async { Err(Error::Identity) });
    };
    Box::pin(fenced_sources(
        first.replay,
        sources,
        target,
        control,
        owner,
        async move |sources, session, active, owner_id, token| {
            let retry = GroupRetry {
                sources,
                session,
                active,
                owner: owner_id,
                token,
                stream,
            };
            retry_member(members, index, retry).await
        },
    ))
}
