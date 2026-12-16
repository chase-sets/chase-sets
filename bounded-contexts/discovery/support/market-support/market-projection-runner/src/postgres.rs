//! The incumbent's handlers (market-support `projection.ts`), one member per
//! subscription, on the group's handler transactions.
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, GroupApplied, MemberPass};

mod bind;
mod catalog;
mod checkout;
mod identity;
mod inventory;
mod market;
mod marketplace;
mod ordering;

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
/// lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    indexing: bool,
) -> Result<Option<GroupApplied>, Error> {
    chase_sets_projection_runner::postgres::run_group_fenced(
        (
            Identity,
            Catalog { indexing },
            Inventory { indexing },
            Checkout,
            Marketplace { indexing },
            Ordering,
        ),
        &[
            sources.identity,
            sources.catalog,
            sources.inventory,
            sources.checkout,
            sources.marketplace,
            sources.ordering,
        ],
        target,
        control,
        owner,
    )
    .await
}
