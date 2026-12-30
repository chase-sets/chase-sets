use crate::{
    About, BUYERS, CALLBACKS, ENQUEUE, FULFILLMENT, FULFILLMENT_ORDER, GRANTS, Grant, LISTENED,
    ORDER_SCOPE, ORDERING, ORDERING_ORDER, PAYMENTS, PAYMENTS_ORDER, READS, SHIPMENT_ORDER, Stop,
    Update, delivery, resting_on,
};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append},
    recovery::Reset,
};
use tokio_postgres::Row;
use tokio_postgres::types::ToSql;

// The contexts of `READS`, by what is read there.
const ORDERS: &str = READS[0];
const SHIPMENTS: &str = READS[1];
const GRANTED: &str = READS[2];

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub ordering: Endpoint<'a>,
    pub fulfillment: Endpoint<'a>,
    pub payments: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 3] {
        [self.ordering, self.fulfillment, self.payments]
    }
}

/// The three members in manifest order under the group lease, each from its
/// own source endpoint. None means contention. The result is returned only
/// once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(MEMBERS, &sources.members(), target, control, owner).await
}

/// One leased step of the group's replay-only recovery over its three
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(MEMBERS, &sources.members(), target, control, owner, request)
        .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        MEMBERS,
        &sources.members(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a value this port does
/// not evaluate, stalls the member.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::Unported(_) => Error::State,
    }
}

/// The texts of each row, in column order.
fn texts<const N: usize>(rows: &[Row]) -> Result<Vec<[String; N]>, Error> {
    let read = |row: &Row| {
        let mut texts = [const { String::new() }; N];
        for (at, text) in texts.iter_mut().enumerate() {
            *text = row.try_get(at).map_err(|_| Error::Source)?;
        }
        Ok(texts)
    };
    rows.iter().map(read).collect()
}

/// Whether Auth holds a platform that could be told anything.
async fn listened(handler: &Handler<'_>) -> Result<bool, Error> {
    let statement = handler.prepare(LISTENED).await?;
    let rows = handler.query(&statement, &[]).await?;
    let row = rows.first().ok_or(Error::State)?;
    row.try_get(0).map_err(|_| Error::State)
}

/// Each order the fact is about with its buyer. An order has none where its
/// first event is not there or names nobody.
async fn recipients(
    handler: &Handler<'_>,
    update: &Update,
) -> Result<Vec<(String, String)>, Error> {
    if let (About::Orders(orders), Some(buyer)) = (&update.about, &update.buyer) {
        let named = |order: &String| (order.clone(), buyer.clone());
        return Ok(orders.iter().map(named).collect());
    }
    let orders: Vec<String> = match &update.about {
        About::Orders(orders) => orders.clone(),
        About::Shipment(shipment) => handler
            .read_context(SHIPMENTS, async |fulfillment| {
                texts(&fulfillment.rows(SHIPMENT_ORDER, &[shipment]).await?)
            })
            .await?
            .into_iter()
            .map(|[order]| order)
            .collect(),
    };
    if orders.is_empty() {
        return Ok(Vec::new());
    }
    let buyers: Vec<[String; 2]> = handler
        .read_context(ORDERS, async |ordering| {
            texts(&ordering.rows(BUYERS, &[&orders]).await?)
        })
        .await?;
    let buyer = |order: String| {
        let [_, buyer] = buyers.iter().find(|[held, _]| *held == order)?;
        Some((order, buyer.clone()))
    };
    Ok(orders.into_iter().filter_map(buyer).collect())
}

/// Queues the update for each platform of each order's buyer.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let Some(update) = crate::update(row).map_err(stopped)? else {
        return Ok(());
    };
    // While no platform has a callback, nothing is read elsewhere.
    if !listened(handler).await? {
        return Ok(());
    }
    let told = recipients(handler, &update).await?;
    if told.is_empty() {
        return Ok(());
    }
    let accounts: Vec<&str> = told.iter().map(|(_, buyer)| buyer.as_str()).collect();
    let grants: Vec<Grant> = handler
        .read_context(GRANTED, async |identity| {
            texts(&identity.rows(GRANTS, &[&accounts, &ORDER_SCOPE]).await?)
        })
        .await?
        .into_iter()
        .map(|[account, client, id]| Grant {
            account,
            client,
            id,
        })
        .collect();
    if grants.is_empty() {
        return Ok(());
    }
    let clients: Vec<&str> = grants.iter().map(|grant| grant.client.as_str()).collect();
    let statement = handler.prepare(CALLBACKS).await?;
    let callbacks = texts::<2>(&handler.query(&statement, &[&clients]).await?)?;
    let enqueue = handler.prepare(ENQUEUE).await?;
    for (order, buyer) in &told {
        for [client, callback] in &callbacks {
            let Some(ids) = resting_on(&grants, buyer, client) else {
                continue;
            };
            let now = append::now()?;
            let values = delivery(row, &update, (order, buyer), (client, callback), &ids, &now)
                .map_err(stopped)?;
            let params = values.each_ref().map(|value| value as &(dyn ToSql + Sync));
            handler.execute(&enqueue, &params).await?;
        }
    }
    Ok(())
}

macro_rules! members {
    ($($name:ident $replay:ident $order:ident;)+) => {
        $(struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json declares `append-only-no-reset`: like a replay-only
            // group, a reset clears the subscriptions and keeps every delivery.
            // A replayed fact leaves the delivery it finds as it is.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            const READS: &'static [&'static str] = READS;
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, row).await
            }
        })+
        type Members = ($($name,)+);
        const MEMBERS: Members = ($($name,)+);
    };
}
members! {
    Ordering ORDERING ORDERING_ORDER;
    Fulfillment FULFILLMENT FULFILLMENT_ORDER;
    Payments PAYMENTS PAYMENTS_ORDER;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::REPLAYS;

    #[test]
    fn the_members_are_the_replays_in_their_orders() {
        let keys = <Members as postgres::Members>::REPLAYS
            .iter()
            .map(|r| r.checkpoint);
        assert!(keys.eq(REPLAYS.iter().map(|(r, _)| r.checkpoint)));
        assert_eq!(
            <Members as postgres::Members>::ORDERS,
            REPLAYS.map(|(_, order)| order)
        );
    }

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("orderIds")), Error::Handler));
        for stall in [Stop::Data, Stop::Unported("orderId")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
