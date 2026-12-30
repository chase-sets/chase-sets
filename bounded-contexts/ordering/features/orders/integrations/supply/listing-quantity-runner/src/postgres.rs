use crate::{MARKETPLACE, MARKETPLACE_ORDER, ORDERING, ORDERING_ORDER, plan};
use chase_sets_ordering_order_page_runner::postgres::{run, stopped};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};

/// Marketplace, then Ordering's own cancellations under the group lease, each
/// from its own source endpoint. None means contention. The result is returned
/// only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    marketplace: Endpoint<'_>,
    ordering: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    let sources = [marketplace, ordering];
    postgres::run_group_fenced((Listings, Orders), &sources, target, control, owner).await
}

/// One leased step of the group's replay-only recovery over both subscriptions
/// (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    marketplace: Endpoint<'_>,
    ordering: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    let sources = [marketplace, ordering];
    let members = (Listings, Orders);
    postgres::recover_group_fenced(members, &sources, target, control, owner, request).await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    marketplace: Endpoint<'_>,
    ordering: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    let sources = [marketplace, ordering];
    let members = (Listings, Orders);
    postgres::retry_group_fenced(
        members, &sources, target, control, owner, checkpoint, stream,
    )
    .await
}

macro_rules! member {
    ($(#[$doc:meta])* $name:ident, $replay:expr, $order:expr) => {
        $(#[$doc])*
        pub struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: replay-only, so a replay applies each fact over the kept rows.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            const REACTION: bool = true;
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                for statement in plan(row).map_err(stopped)? {
                    run(handler, &statement).await?;
                }
                Ok(())
            }
        }
    };
}
member!(
    /// Marketplace's listing facts. Public so the host's registry reads that this
    /// group is a reaction.
    Listings,
    MARKETPLACE,
    MARKETPLACE_ORDER
);
member!(
    /// Ordering's cancellations.
    Orders,
    ORDERING,
    ORDERING_ORDER
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_members_react_and_read_no_further_context() {
        const {
            assert!(Listings::REACTION && Orders::REACTION);
            assert!(!Listings::SIGNALS && !Orders::SIGNALS);
            assert!(Listings::READS.is_empty() && Orders::READS.is_empty());
        }
    }
}
