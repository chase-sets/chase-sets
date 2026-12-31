//! A projection group with several subscriptions under its one group lease,
//! as the incumbent's `createProjectionGroupWorkerRunner` runs it: each
//! member's pass in manifest order, stopping before a later order once an
//! order leaves any of its streams blocked.
use super::{
    Endpoint, Error, Projection, Receipt, Retried, Session,
    clock::Clock,
    lease::fenced_sources,
    member::{Boxed, Member},
    retry::retry_on,
    source::Source,
    target::Target,
};
use crate::{
    Replay,
    pass::{Left, pass},
    recovery::Reset,
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::time::{Duration, Instant};

#[cfg(test)]
#[path = "group_tests.rs"]
mod tests;

/// One member's pass: its confirmed checkpoint, the events it applied and
/// its blocked or retrying streams afterward.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberPass {
    pub checkpoint_key: &'static str,
    pub checkpoint: i64,
    pub processed: u64,
    pub blocked: i64,
}

/// The members that ran, in order. A member after a blocked order is absent, unless
/// the group's sources are independent, and so is one the pass budget deferred to the
/// next pass. When an event of one of them waits for another projection (`waits`), the
/// group is not caught up, whatever the members after it applied.
#[derive(Debug, PartialEq, Eq)]
pub struct GroupApplied {
    pub owner_id: String,
    pub fencing_token: i64,
    pub members: Vec<MemberPass>,
    pub waits: bool,
}

/// The sessions and lease of one group pass.
struct GroupPass<'a> {
    sources: &'a [Source],
    session: Session,
    active: &'a dyn Fn() -> bool,
    owner: &'a str,
    token: i64,
    clock: &'a Clock,
}

/// The sessions, lease and rebuild of one group recovery round.
pub(super) struct GroupRebuild<'a> {
    pub(super) sources: &'a [Source],
    pub(super) session: Session,
    pub(super) active: &'a dyn Fn() -> bool,
    pub(super) owner: &'a str,
    pub(super) token: i64,
    pub(super) generation: i64,
    pub(super) started_at: &'a str,
    pub(super) clock: &'a Clock,
}

/// One recovery round: each member's replay pass in manifest order, and
/// whether every one of them found its subscription caught up, or any of them
/// waits. One whose time ran out holds the members before that and no session.
pub(super) struct GroupRound {
    pub(super) session: Option<Session>,
    pub(super) members: Vec<MemberPass>,
    pub(super) idle: bool,
    pub(super) waits: bool,
}

/// The sessions and lease of one member's blocked-stream retry.
pub(super) struct GroupRetry<'a> {
    pub(super) sources: &'a [Source],
    pub(super) session: Session,
    pub(super) active: &'a dyn Fn() -> bool,
    pub(super) owner: &'a str,
    pub(super) token: i64,
    pub(super) stream: &'a str,
}

mod sealed {
    pub trait Sealed {}
}

/// A group's member projections, one per subscription, in manifest order.
/// Implemented only for tuples of up to nine projections.
pub trait Members: sealed::Sealed {
    const REPLAYS: &'static [Replay];
    const ORDERS: &'static [u32];
    /// Each member's `Projection::RESET`; a group recovers only when all agree.
    const RESETS: &'static [Option<Reset>];
    /// Each member's `Projection::INDEPENDENT`; a group runs only when all agree.
    const INDEPENDENT: &'static [bool];
    /// The members in manifest order, without their types.
    #[doc(hidden)]
    fn members(&self) -> Vec<Member<'_>>;
}

/// The members share one group: the lease, projection, target, revision and
/// deadlines, each its own checkpoint, in nondecreasing manifest order.
pub(crate) fn valid(replays: &[Replay], orders: &[u32]) -> bool {
    let Some(first) = replays.first() else {
        return false;
    };
    replays.len() == orders.len()
        && replays.iter().all(|r| {
            r.valid()
                && r.lease == first.lease
                && r.projection == first.projection
                && r.target == first.target
                && r.revision == first.revision
                && r.pass_timeout == first.pass_timeout
                && r.statement_seconds == first.statement_seconds
                && r.idle_transaction_seconds == first.idle_transaction_seconds
                && r.transaction_seconds == first.transaction_seconds
        })
        && replays
            .iter()
            .enumerate()
            .all(|(i, r)| replays[..i].iter().all(|e| e.checkpoint != r.checkpoint))
        && orders.windows(2).all(|w| w[0] <= w[1])
}

/// Whether the group is `valid` and its members agree on whether they are independent.
pub(super) fn declared<M: Members>() -> bool {
    valid(M::REPLAYS, M::ORDERS) && M::INDEPENDENT.windows(2).all(|w| w[0] == w[1])
}

/// One fenced pass of every member under the group lease, each reading its
/// own source (`sources` in member order) and writing through one target
/// session. None means contention. As with `run_fenced`, the result is
/// returned only once the drain and the lease release are confirmed.
pub async fn run_group_fenced<M: Members>(
    members: M,
    sources: &[Endpoint<'_>],
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    if !declared::<M>() || sources.len() != M::REPLAYS.len() {
        return Err(Error::Identity);
    }
    let members = members.members();
    run(&members, M::ORDERS, sources, target, control, owner).await
}

fn run<'a>(
    members: &'a [Member<'a>],
    orders: &'static [u32],
    sources: &'a [Endpoint<'a>],
    target: Endpoint<'a>,
    control: Endpoint<'a>,
    owner: &'a str,
) -> Boxed<'a, Option<GroupApplied>> {
    let Some(first) = members.first() else {
        return Box::pin(async { Err(Error::Identity) });
    };
    let config = first.replay;
    Box::pin(fenced_sources(
        config,
        sources,
        target,
        control,
        owner,
        async move |sources: &[Source], session, active, owner_id, token| {
            let clock = Clock::new(config.pass_timeout);
            let pass = GroupPass {
                sources,
                session,
                active,
                owner: owner_id,
                token,
                clock: &clock,
            };
            match tokio::time::timeout_at(
                clock.backstop(),
                run_members(members, orders, config.pass_timeout, pass),
            )
            .await
            {
                Ok((result, true)) => {
                    WorkerLeaseWork::Drained(result.map(|(members, waits)| GroupApplied {
                        owner_id: owner_id.to_owned(),
                        fencing_token: token,
                        members,
                        waits,
                    }))
                }
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    ))
}

/// Each member's pass in manifest order, one after the other: a blocked order stops
/// every later one, and the pass budget defers the rest. In a group whose sources are
/// independent neither a blocked stream nor an event that waits holds back the members
/// after it. Any other failure ends the pass, as does a member whose time runs out; what
/// the members before it did stands. The first `bool` is whether a member waits; a
/// `false` at the end means the drain is unconfirmed.
async fn run_members(
    members: &[Member<'_>],
    orders: &[u32],
    timeout: Duration,
    pass: GroupPass<'_>,
) -> (Result<(Vec<MemberPass>, bool), Error>, bool) {
    let GroupPass {
        sources,
        mut session,
        active,
        owner,
        token,
        clock,
    } = pass;
    let mut longest = Duration::ZERO;
    let mut passes: Vec<MemberPass> = Vec::new();
    let mut waits = false;
    for (index, (member, source)) in members.iter().zip(sources).enumerate() {
        if index > 0 && deferred(clock.elapsed(), longest, timeout) {
            break;
        }
        if !member.independent && halted(orders, &passes, index) {
            continue;
        }
        let began = Instant::now();
        match step(source, session, active, *member, owner, token, clock).await {
            (Ok((done, left, next)), _) => {
                longest = longest.max(began.elapsed());
                waits |= left == Left::Waits;
                passes.push(done);
                session = next;
            }
            (Err(e), drained) => return (Err(e), drained),
        }
    }
    (Ok((passes, waits)), true)
}

/// Each member's replay pass into the rebuilding generation, in manifest order.
pub(super) async fn replay_round(
    members: &[Member<'_>],
    rebuild: GroupRebuild<'_>,
) -> (Result<GroupRound, Error>, bool) {
    let GroupRebuild {
        sources,
        mut session,
        active,
        owner,
        token,
        generation,
        started_at,
        clock,
    } = rebuild;
    let mut passes: Vec<MemberPass> = Vec::new();
    let mut idle = true;
    let mut waits = false;
    for (member, source) in members.iter().zip(sources) {
        match rebuild_step(
            source, session, active, *member, owner, token, generation, started_at, clock,
        )
        .await
        {
            (Ok((done, left, next)), _) => {
                idle &= left == Left::Idle;
                waits |= left == Left::Waits;
                passes.push(done);
                session = next;
            }
            (Err(Error::Overrun), true) if !passes.is_empty() => {
                let round = GroupRound {
                    session: None,
                    members: passes,
                    idle: false,
                    waits,
                };
                return (Ok(round), true);
            }
            (Err(e), drained) => return (Err(e), drained),
        }
    }
    let round = GroupRound {
        session: Some(session),
        members: passes,
        idle,
        waits,
    };
    (Ok(round), true)
}

/// Completes the rebuild through the first member's target, checking every
/// member's checkpoint. `false` means the drain is unconfirmed.
pub(super) async fn settle(
    members: &[Member<'_>],
    rebuild: GroupRebuild<'_>,
) -> (Result<(), Error>, bool) {
    let GroupRebuild {
        session,
        active,
        generation,
        started_at,
        clock,
        ..
    } = rebuild;
    let Some(&first) = members.first() else {
        return (Err(Error::State), true);
    };
    let started_at = started_at.to_owned();
    let target = Target::rebuilding(session, active, first, generation, started_at, clock);
    let mut target = match target.await {
        Ok(t) => t,
        Err(e) => return (Err(e), true),
    };
    let keys: Vec<&str> = members.iter().map(|m| m.replay.checkpoint).collect();
    let r = target.settle_rebuild(&keys).await;
    (r.map_err(|error| target.ended(error)), target.drained())
}

/// The retry of one member's blocked stream on its own source.
pub(super) async fn retry_member(
    members: &[Member<'_>],
    index: usize,
    retry: GroupRetry<'_>,
) -> WorkerLeaseWork<Result<Retried, Error>> {
    let GroupRetry {
        sources,
        session,
        active,
        owner,
        token,
        stream,
    } = retry;
    match (members.get(index), sources.get(index)) {
        (Some(&member), Some(source)) => {
            retry_on(member, source, session, active, owner, token, stream).await
        }
        _ => WorkerLeaseWork::Drained(Err(Error::Identity)),
    }
}

/// What one member's pass did, how it left its subscription, and the target session
/// for the next member. The session comes back only from a drained target; `false`
/// means the drain is unconfirmed.
type Stepped = (Result<(MemberPass, Left, Session), Error>, bool);

/// One member's pass on the shared target session.
async fn step(
    source: &Source,
    session: Session,
    active: &dyn Fn() -> bool,
    member: Member<'_>,
    owner: &str,
    token: i64,
    clock: &Clock,
) -> Stepped {
    match Target::new(session, active, member, clock).await {
        Ok(target) => through(source, target, active, owner, token).await,
        Err(e) => (Err(e), true),
    }
}

/// One member's replay pass into the rebuilding generation on the shared
/// target session.
#[allow(clippy::too_many_arguments)]
async fn rebuild_step(
    source: &Source,
    session: Session,
    active: &dyn Fn() -> bool,
    member: Member<'_>,
    owner: &str,
    token: i64,
    generation: i64,
    started_at: &str,
    clock: &Clock,
) -> Stepped {
    let started_at = started_at.to_owned();
    match Target::rebuilding(session, active, member, generation, started_at, clock).await {
        Ok(target) => through(source, target, active, owner, token).await,
        Err(e) => (Err(e), true),
    }
}

async fn through(
    source: &Source,
    target: Target<'_>,
    active: &dyn Fn() -> bool,
    owner: &str,
    token: i64,
) -> Stepped {
    let mut target = target.with_source(source);
    let r = pass(source, &mut target, owner, token, active).await;
    if !target.drained() {
        return (Err(Error::Drain), false);
    }
    let (checkpoint, processed, left) = match r {
        Ok((
            Receipt::Applied {
                checkpoint,
                processed,
            },
            left,
        )) => (checkpoint, processed, left),
        Ok((Receipt::Contended, _)) => return (Err(Error::State), true),
        Err(e) => return (Err(e), true),
    };
    let blocked = match target.blocked().await {
        Ok(n) => n,
        Err(e) => return (Err(target.ended(e)), true),
    };
    let checkpoint_key = target.member().replay.checkpoint;
    match target.into_session() {
        Ok(session) => (
            Ok((
                MemberPass {
                    checkpoint_key,
                    checkpoint,
                    processed,
                    blocked,
                },
                left,
                session,
            )),
            true,
        ),
        Err(e) => (Err(e), false),
    }
}

/// The order after which no later order runs: the first order whose members
/// left any stream blocked. Members of that order all run, as the incumbent
/// awaits a whole order before it checks.
pub(crate) fn halted(orders: &[u32], passes: &[MemberPass], next: usize) -> bool {
    passes
        .iter()
        .enumerate()
        .any(|(i, p)| p.blocked > 0 && orders[i] < orders[next])
}

/// Whether to defer the remaining members to the next pass, as the recovery
/// replay does: once half the pass deadline is spent, or when another member
/// as long as the longest so far would not fit. One slow member then cannot
/// spend a later member's time and turn committed work into a drain failure.
pub(crate) fn deferred(elapsed: Duration, longest: Duration, timeout: Duration) -> bool {
    elapsed >= timeout / 2 || elapsed.saturating_add(longest.saturating_mul(2)) >= timeout
}

macro_rules! members {
    ($($member:ident $index:tt),+) => {
        impl<$($member: Projection),+> sealed::Sealed for ($($member,)+) {}
        impl<$($member: Projection),+> Members for ($($member,)+) {
            const REPLAYS: &'static [Replay] = &[$($member::REPLAY),+];
            const ORDERS: &'static [u32] = &[$($member::ORDER),+];
            const RESETS: &'static [Option<Reset>] = &[$($member::RESET),+];
            const INDEPENDENT: &'static [bool] = &[$($member::INDEPENDENT),+];
            fn members(&self) -> Vec<Member<'_>> {
                vec![$(Member {
                    independent: $member::INDEPENDENT,
                    ..Member::of(&self.$index)
                }),+]
            }
        }
    };
}

members!(A 0);
members!(A 0, B 1);
members!(A 0, B 1, C 2);
members!(A 0, B 1, C 2, D 3);
members!(A 0, B 1, C 2, D 3, E 4);
members!(A 0, B 1, C 2, D 3, E 4, F 5);
members!(A 0, B 1, C 2, D 3, E 4, F 5, G 6);
members!(A 0, B 1, C 2, D 3, E 4, F 5, G 6, H 7);
members!(A 0, B 1, C 2, D 3, E 4, F 5, G 6, H 7, I 8);
