//! A projection group with several subscriptions under its one group lease,
//! as the incumbent's `createProjectionGroupWorkerRunner` runs it: each
//! member's pass in manifest order, stopping before a later order once an
//! order leaves any of its streams blocked.
use super::{
    Endpoint, Error, Projection, Receipt, Session, lease::fenced_sources, source::Source,
    target::Target,
};
use crate::{Replay, pass::pass};
use chase_sets_platform_runtime::WorkerLeaseWork;

#[cfg(test)]
#[path = "group_tests.rs"]
mod tests;

/// One member's pass: its confirmed checkpoint, the events it applied and
/// its blocked or retrying streams afterward.
#[derive(Debug, PartialEq, Eq)]
pub struct MemberPass {
    pub checkpoint_key: &'static str,
    pub checkpoint: i64,
    pub processed: u64,
    pub blocked: i64,
}

/// The members that ran, in order. A member after a blocked order is absent.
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

mod sealed {
    pub trait Sealed {}
}

/// A group's member projections, one per subscription, in manifest order.
/// Implemented only for tuples of up to eight projections.
pub trait Members: sealed::Sealed {
    const REPLAYS: &'static [Replay];
    const ORDERS: &'static [u32];
    #[doc(hidden)]
    fn run(self, pass: GroupPass<'_>)
    -> impl Future<Output = (Result<Vec<MemberPass>, Error>, bool)>;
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
        && replays.iter().enumerate().all(|(i, r)| {
            replays[..i]
                .iter()
                .all(|e| e.checkpoint != r.checkpoint)
        })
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
                Ok((result, true)) => WorkerLeaseWork::Drained(result.map(|members| GroupApplied {
                    owner_id: owner_id.to_owned(),
                    fencing_token: token,
                    members,
                })),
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
        Ok(t) => t,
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

/// The order after which no later order runs: the first order whose members
/// left any stream blocked. Members of that order all run, as the incumbent
/// awaits a whole order before it checks.
pub(crate) fn halted(orders: &[u32], passes: &[MemberPass], next: usize) -> bool {
    passes
        .iter()
        .enumerate()
        .any(|(i, p)| p.blocked > 0 && orders[i] < orders[next])
}

macro_rules! members {
    ($($member:ident $index:tt),+) => {
        impl<$($member: Projection),+> sealed::Sealed for ($($member,)+) {}
        impl<$($member: Projection),+> Members for ($($member,)+) {
            const REPLAYS: &'static [Replay] = &[$($member::REPLAY),+];
            const ORDERS: &'static [u32] = &[$($member::ORDER),+];
            async fn run(self, pass: GroupPass<'_>) -> (Result<Vec<MemberPass>, Error>, bool) {
                let GroupPass { sources, session, active, owner, token } = pass;
                let mut session = Some(session);
                let mut passes: Vec<MemberPass> = Vec::new();
                $(
                    if !halted(Self::ORDERS, &passes, $index) {
                        let Some(open) = session.take() else {
                            return (Err(Error::State), true);
                        };
                        match step(&sources[$index], open, active, self.$index, owner, token).await {
                            (Ok((done, next)), _) => {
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
