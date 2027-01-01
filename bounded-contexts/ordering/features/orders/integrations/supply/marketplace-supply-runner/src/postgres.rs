use crate::{
    CATALOG, CATALOG_ORDER, MARKETPLACE, MARKETPLACE_ORDER, catalog, marketplace, replacement,
    resolved,
};
use chase_sets_ordering_order_page_runner::postgres::{reconcile_capacity, run, stopped, write};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        measures::{self, Publication},
    },
    recovery::Reset,
};
use serde_json::Value;

/// Marketplace, then Catalog under the group lease, each from its own source
/// endpoint. None means contention. The result is returned only once the drain
/// and the lease release are confirmed.
pub async fn run_group_fenced(
    marketplace: Endpoint<'_>,
    catalog: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Listings, Measures),
        &[marketplace, catalog],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only recovery over both subscriptions
/// (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    marketplace: Endpoint<'_>,
    catalog: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Listings, Measures),
        &[marketplace, catalog],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    marketplace: Endpoint<'_>,
    catalog: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Listings, Measures),
        &[marketplace, catalog],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// Marketplace's facts. Public so the host's registry reads that the group
/// signals: a capacity fact appends the seller's crossing.
pub struct Listings;
impl Projection for Listings {
    const REPLAY: Replay = MARKETPLACE;
    const ORDER: u32 = MARKETPLACE_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const SIGNALS: bool = true;
    /// context.json: replay-only, so the rows stay. The first member runs the
    /// group's reset, which clears the Catalog member's staged measure parts,
    /// as the incumbent's group reset does.
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        measures::reset(handler, CATALOG.checkpoint).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(plan) = marketplace(row).map_err(stopped)? else {
            return Ok(());
        };
        for statement in &plan.statements {
            run(handler, statement).await?;
        }
        match &plan.reconcile {
            Some(seller) => reconcile_capacity(handler, seller).await,
            None => Ok(()),
        }
    }
}

/// Catalog's Product Measure facts: the shared staging under this
/// subscription's checkpoint key, around the incumbent's replacement.
struct Measures;
impl Projection for Measures {
    const REPLAY: Replay = CATALOG;
    const ORDER: u32 = CATALOG_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !catalog(row).map_err(stopped)? {
            return Ok(());
        }
        let replace = match measures::apply(handler, CATALOG.checkpoint, row).await? {
            Some(Publication::Staged) => return Ok(()),
            Some(Publication::Completed {
                catalog_item_id,
                products,
            }) => replacement(Some(catalog_item_id), Some(&products), &row.recorded_at),
            Some(Publication::Resolved) => {
                let Value::Object(data) = &row.payload else {
                    return Err(Error::State);
                };
                resolved(data, &row.recorded_at).map_err(stopped)?
            }
            None => return Err(Error::State),
        };
        write(handler, &replace).await
    }
    fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        measures::leaves(event, next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Catalog member's types are exactly the shared staging's three.
    #[test]
    fn the_catalog_types_are_the_measure_facts() {
        let mut shared = [
            measures::RESOLVED,
            measures::PART_RECORDED,
            measures::COMPLETED,
        ];
        let mut ours = crate::CATALOG_EVENT_TYPES;
        shared.sort_unstable();
        ours.sort_unstable();
        assert_eq!(ours, shared);
    }

    #[test]
    fn only_the_marketplace_member_signals_and_neither_is_a_reaction() {
        const {
            assert!(Listings::SIGNALS && !Measures::SIGNALS);
            assert!(!Listings::REACTION && !Measures::REACTION);
        }
    }
}
