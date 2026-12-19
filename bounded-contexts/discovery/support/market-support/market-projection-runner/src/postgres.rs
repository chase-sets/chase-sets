//! The incumbent's handlers (market-support `projection.ts`), one member per
//! subscription, on the group's handler transactions.
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use std::{future::Future, pin::Pin};

mod bind;
mod catalog;
mod checkout;
mod identity;
mod inventory;
mod market;
mod marketplace;
mod ordering;

use crate::decode::Stop;

/// A decode stop as the handler's error: a stall stops the group without
/// writing, a poison quarantines the stream.
impl From<Stop> for Error {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Stall(_) => Error::State,
            Stop::Poison(_) => Error::Handler,
        }
    }
}

pub use catalog::Catalog;
pub use checkout::Checkout;
pub use identity::Identity;
pub use inventory::Inventory;
pub use marketplace::Marketplace;
pub use ordering::Ordering;

/// Each member's source endpoint.
#[derive(Clone, Copy)]
pub struct Sources<'a> {
    pub identity: Endpoint<'a>,
    pub catalog: Endpoint<'a>,
    pub inventory: Endpoint<'a>,
    pub checkout: Endpoint<'a>,
    pub marketplace: Endpoint<'a>,
    pub ordering: Endpoint<'a>,
}

/// Identity, Catalog, Inventory, Checkout, Marketplace, then Ordering under
/// the group lease, each from its own source endpoint. `indexing` is whether
/// Google Shopping feed rows refresh, as the incumbent's worker configures it.
/// None means contention. The result is returned only once the drain and the
/// lease release are confirmed. Boxed: six members nest deeper than a
/// caller's layout queries reach.
pub fn run_group_fenced<'a>(
    sources: Sources<'a>,
    target: Endpoint<'a>,
    control: Endpoint<'a>,
    owner: &'a str,
    indexing: bool,
) -> Pin<Box<dyn Future<Output = Result<Option<GroupApplied>, Error>> + 'a>> {
    Box::pin(async move {
        let sources = [
            sources.identity,
            sources.catalog,
            sources.inventory,
            sources.checkout,
            sources.marketplace,
            sources.ordering,
        ];
        let members = (
            Identity,
            Catalog { indexing },
            Inventory { indexing },
            Checkout,
            Marketplace { indexing },
            Ordering,
        );
        chase_sets_projection_runner::postgres::run_group_fenced(
            members, &sources, target, control, owner,
        )
        .await
    })
}
impl<'a> Sources<'a> {
    fn ordered(self) -> [Endpoint<'a>; 6] {
        [
            self.identity,
            self.catalog,
            self.inventory,
            self.checkout,
            self.marketplace,
            self.ordering,
        ]
    }
}

/// One leased step of the group's replay-only reset and replay over all six
/// subscriptions (see the shared runner's `recover_group_fenced`). Boxed, as
/// `run_group_fenced` is.
pub fn recover_group_fenced<'a>(
    sources: Sources<'a>,
    target: Endpoint<'a>,
    control: Endpoint<'a>,
    owner: &'a str,
    indexing: bool,
    request: Request,
) -> Pin<Box<dyn Future<Output = Result<Option<GroupRecovered>, Error>> + 'a>> {
    Box::pin(async move {
        let members = (
            Identity,
            Catalog { indexing },
            Inventory { indexing },
            Checkout,
            Marketplace { indexing },
            Ordering,
        );
        chase_sets_projection_runner::postgres::recover_group_fenced(
            members,
            &sources.ordered(),
            target,
            control,
            owner,
            request,
        )
        .await
    })
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// checkpoint (see the shared runner's `retry_group_fenced`). Boxed, as
/// `run_group_fenced` is.
#[allow(clippy::too_many_arguments)]
pub fn retry_group_fenced<'a>(
    sources: Sources<'a>,
    target: Endpoint<'a>,
    control: Endpoint<'a>,
    owner: &'a str,
    indexing: bool,
    checkpoint: &'a str,
    stream: &'a str,
) -> Pin<Box<dyn Future<Output = Result<Option<Retried>, Error>> + 'a>> {
    Box::pin(async move {
        let members = (
            Identity,
            Catalog { indexing },
            Inventory { indexing },
            Checkout,
            Marketplace { indexing },
            Ordering,
        );
        chase_sets_projection_runner::postgres::retry_group_fenced(
            members,
            &sources.ordered(),
            target,
            control,
            owner,
            checkpoint,
            stream,
        )
        .await
    })
}
