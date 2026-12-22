//! A projection group with several subscriptions under its one group lease,
//! as the incumbent's `createProjectionGroupWorkerRunner` runs it: each
//! member's pass in manifest order, stopping before a later order once an
//! order leaves any of its streams blocked.
use super::{
    Endpoint, Error, Handler, Projection, Receipt, Retried, Session, lease::fenced_sources,
    retry::retry_on, source::Source, target::Target,
};
use crate::{Replay, pass::pass, recovery::Reset};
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

/// The members that ran, in order. A member after a blocked order is absent,
/// and so is one the pass budget deferred to the next pass.
#[derive(Debug, PartialEq, Eq)]
pub struct GroupApplied {
    pub owner_id: String,
    pub fencing_token: i64,
    pub members: Vec<MemberPass>,
}

/// The sessions and lease of one group pass, opaque outside this runner.
pub struct GroupPass<'a> {
    sources: &'a [Source],
    session: Session,
    active: &'a dyn Fn() -> bool,
    owner: &'a str,
    token: i64,
}

/// The sessions, lease and rebuild of one group recovery round, opaque outside
/// this runner.
pub struct GroupRebuild<'a> {
    pub(super) sources: &'a [Source],
    pub(super) session: Session,
    pub(super) active: &'a dyn Fn() -> bool,
    pub(super) owner: &'a str,
    pub(super) token: i64,
    pub(super) generation: i64,
    pub(super) started_at: &'a str,
}

/// One recovery round: each member's replay pass in manifest order, and
/// whether every one of them found its subscription caught up.
pub struct GroupRound {
    pub(super) session: Session,
    pub(super) members: Vec<MemberPass>,
    pub(super) idle: bool,
}

/// The sessions and lease of one member's blocked-stream retry, opaque outside
/// this runner.
pub struct GroupRetry<'a> {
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
    #[doc(hidden)]
    fn run(
        self,
        pass: GroupPass<'_>,
    ) -> impl Future<Output = (Result<Vec<MemberPass>, Error>, bool)>;
    /// The group's own reset, once: the first member's `Projection::reset`.
    #[doc(hidden)]
    fn reset_group(&self, handler: &mut Handler<'_>) -> impl Future<Output = Result<(), Error>>;
    #[doc(hidden)]
    fn replay_round(
        &self,
        rebuild: GroupRebuild<'_>,
    ) -> impl Future<Output = (Result<GroupRound, Error>, bool)>;
    /// Completes the rebuild through the first member's target, checking every
    /// member's checkpoint. `false` means the drain is unconfirmed.
    #[doc(hidden)]
    fn settle(&self, rebuild: GroupRebuild<'_>) -> impl Future<Output = (Result<(), Error>, bool)>;
    #[doc(hidden)]
    fn retry_member(
        &self,
        index: usize,
        retry: GroupRetry<'_>,
    ) -> impl Future<Output = chase_sets_platform_runtime::WorkerLeaseWork<Result<Retried, Error>>>;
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
    if !valid(M::REPLAYS, M::ORDERS) || sources.len() != M::REPLAYS.len() {
        return Err(Error::Identity);
    }
    let config = M::REPLAYS[0];
    fenced_sources(
        config,
        sources,
        target,
        control,
        owner,
        async move |sources: &[Source], session, active, owner_id, token| {
            match tokio::time::timeout(
                config.pass_timeout,
                members.run(GroupPass {
                    sources,
                    session,
                    active,
                    owner: owner_id,
                    token,
                }),
            )
            .await
            {
                Ok((result, true)) => {
                    WorkerLeaseWork::Drained(result.map(|members| GroupApplied {
                        owner_id: owner_id.to_owned(),
                        fencing_token: token,
                        members,
                    }))
                }
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    )
    .await
}

/// One member's pass on the shared target session. The session comes back
/// only from a drained target; `false` means the drain is unconfirmed.
async fn step<P: Projection>(
    source: &Source,
    session: Session,
    active: &dyn Fn() -> bool,
    projection: P,
    owner: &str,
    token: i64,
) -> (Result<(MemberPass, Session), Error>, bool) {
    let mut target = match Target::new(session, active, projection).await {
        Ok(t) => t.with_source(source),
        Err(e) => return (Err(e), true),
    };
    let r = pass(source, &mut target, owner, token, active).await;
    if !target.drained() {
        return (Err(Error::Drain), false);
    }
    let (checkpoint, processed) = match r {
        Ok((
            Receipt::Applied {
                checkpoint,
                processed,
            },
            _,
        )) => (checkpoint, processed),
        Ok((Receipt::Contended, _)) => return (Err(Error::State), true),
        Err(e) => return (Err(e), true),
    };
    let blocked = match target.blocked().await {
        Ok(n) => n,
        Err(e) => return (Err(e), true),
    };
    match target.into_session() {
        Ok(session) => (
            Ok((
                MemberPass {
                    checkpoint_key: P::REPLAY.checkpoint,
                    checkpoint,
                    processed,
                    blocked,
                },
                session,
            )),
            true,
        ),
        Err(e) => (Err(e), false),
    }
}

/// One member's replay pass into the rebuilding generation on the shared
/// target session: its pass, whether it found the subscription caught up, and
/// the session back. `false` means the drain is unconfirmed.
#[allow(clippy::too_many_arguments)]
async fn rebuild_step<P: Projection>(
    source: &Source,
    session: Session,
    active: &dyn Fn() -> bool,
    projection: P,
    owner: &str,
    token: i64,
    generation: i64,
    started_at: &str,
) -> (Result<(MemberPass, bool, Session), Error>, bool) {
    let mut target = match Target::rebuilding(
        session,
        active,
        projection,
        generation,
        started_at.to_owned(),
    )
    .await
    {
        Ok(t) => t.with_source(source),
        Err(e) => return (Err(e), true),
    };
    let r = pass(source, &mut target, owner, token, active).await;
    if !target.drained() {
        return (Err(Error::Drain), false);
    }
    let (checkpoint, processed, idle) = match r {
        Ok((
            Receipt::Applied {
                checkpoint,
                processed,
            },
            idle,
        )) => (checkpoint, processed, idle),
        Ok((Receipt::Contended, _)) => return (Err(Error::State), true),
        Err(e) => return (Err(e), true),
    };
    let blocked = match target.blocked().await {
        Ok(n) => n,
        Err(e) => return (Err(e), true),
    };
    match target.into_session() {
        Ok(session) => (
            Ok((
                MemberPass {
                    checkpoint_key: P::REPLAY.checkpoint,
                    checkpoint,
                    processed,
                    blocked,
                },
                idle,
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
            async fn reset_group(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
                self.0.reset(handler).await
            }
            async fn replay_round(&self, rebuild: GroupRebuild<'_>) -> (Result<GroupRound, Error>, bool) {
                let GroupRebuild { sources, session, active, owner, token, generation, started_at } = rebuild;
                let mut session = Some(session);
                let mut members: Vec<MemberPass> = Vec::new();
                let mut idle = true;
                $(
                    let Some(open) = session.take() else {
                        return (Err(Error::State), true);
                    };
                    match rebuild_step(&sources[$index], open, active, &self.$index, owner, token, generation, started_at).await {
                        (Ok((done, caught_up, next)), _) => {
                            idle &= caught_up;
                            members.push(done);
                            session = Some(next);
                        }
                        (Err(e), drained) => return (Err(e), drained),
                    }
                )+
                match session {
                    Some(session) => (Ok(GroupRound { session, members, idle }), true),
                    None => (Err(Error::State), true),
                }
            }
            async fn settle(&self, rebuild: GroupRebuild<'_>) -> (Result<(), Error>, bool) {
                let GroupRebuild { session, active, generation, started_at, .. } = rebuild;
                let mut target =
                    match Target::rebuilding(session, active, &self.0, generation, started_at.to_owned()).await {
                        Ok(t) => t,
                        Err(e) => return (Err(e), true),
                    };
                let keys: Vec<&str> = Self::REPLAYS.iter().map(|r| r.checkpoint).collect();
                let r = target.settle_rebuild(&keys).await;
                (r, target.drained())
            }
            async fn retry_member(
                &self,
                index: usize,
                retry: GroupRetry<'_>,
            ) -> chase_sets_platform_runtime::WorkerLeaseWork<Result<Retried, Error>> {
                let GroupRetry { sources, session, active, owner, token, stream } = retry;
                $(
                    if index == $index {
                        return retry_on(&self.$index, &sources[$index], session, active, owner, token, stream).await;
                    }
                )+
                drop(session);
                chase_sets_platform_runtime::WorkerLeaseWork::Drained(Err(Error::Identity))
            }
            // Nothing reads the last member's time.
            #[allow(unused_assignments)]
            async fn run(self, pass: GroupPass<'_>) -> (Result<Vec<MemberPass>, Error>, bool) {
                let GroupPass { sources, session, active, owner, token } = pass;
                let timeout = Self::REPLAYS[0].pass_timeout;
                let started = Instant::now();
                let mut turns: Vec<Duration> = Vec::new();
                let mut session = Some(session);
                let mut passes: Vec<MemberPass> = Vec::new();
                $(
                    let longest = turns.iter().max().copied().unwrap_or_default();
                    if $index > 0 && deferred(started.elapsed(), longest, timeout) {
                        drop(session);
                        return (Ok(passes), true);
                    }
                    if !halted(Self::ORDERS, &passes, $index) {
                        let Some(open) = session.take() else {
                            return (Err(Error::State), true);
                        };
                        let began = Instant::now();
                        match step(&sources[$index], open, active, self.$index, owner, token).await {
                            (Ok((done, next)), _) => {
                                turns.push(began.elapsed());
                                passes.push(done);
                                session = Some(next);
                            }
                            (Err(e), drained) => return (Err(e), drained),
                        }
                    }
                )+
                drop(session);
                (Ok(passes), true)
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
