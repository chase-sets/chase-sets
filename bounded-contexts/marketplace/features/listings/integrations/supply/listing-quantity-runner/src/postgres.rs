use crate::quantity::{Event, Offer};
use crate::{
    CANCELLED, Cancellation, INVENTORY, INVENTORY_ORDER, ORDER, ORDERED, ORDERING, ORDERING_ORDER,
    REPLAY, Reservation, SUPPLY_KEY, Sale, Stop, cancellation, ordered, reservation, reserved,
    sale, text,
};
use chase_sets_marketplace_inventory_supply_runner::{
    Statement, listing,
    postgres::{Shelf, column, recovered, run, system},
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error,
    GroupApplied, GroupRecovered, GroupRecovery, MemberPass, Receipt, Recovered, Recovery, Request,
    Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        self, Handler, Projection,
        append::{Append, Decided},
    },
    recovery::Reset,
};
use serde_json::{Value, json};
use tokio_postgres::Row;

// The incumbent's statements; the tests compare them with its text.
const RECORD: &str =
    "INSERT INTO marketplace_order_listing_quantities (order_id, listings, created_at)
         VALUES ($1, $2::jsonb, $3) ON CONFLICT (order_id) DO NOTHING";
const COUNTS: &str =
    "SELECT started_at <= $1::timestamptz AS counts FROM marketplace_listing_quantity_start";
const LISTINGS: &str =
    "SELECT listings FROM marketplace_order_listing_quantities WHERE order_id = $1";
const HOLD: &str = "SELECT item_id, status FROM marketplace_supply_holds WHERE hold_id = $1";
// `loadBlockedStream`: where a stream of this group stopped.
const BLOCKED: &str = "SELECT first_blocked_global_position FROM event_projection_blocked_streams
         WHERE projection_key = $1 AND stream_id = $2 AND state IN ('blocked', 'retrying')";

/// Ordering, then Inventory under the group lease, each from its own source
/// endpoint. None means contention. The result is returned only once the drain
/// and the lease release are confirmed.
pub async fn run_group_fenced(
    ordering: Endpoint<'_>,
    inventory: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    let sources = [ordering, inventory];
    postgres::run_group_fenced((Orders, Reservations), &sources, target, control, owner).await
}

/// One leased step of the group's replay-only recovery over both subscriptions
/// (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    ordering: Endpoint<'_>,
    inventory: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    let sources = [ordering, inventory];
    let members = (Orders, Reservations);
    postgres::recover_group_fenced(members, &sources, target, control, owner, request).await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    ordering: Endpoint<'_>,
    inventory: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    let sources = [ordering, inventory];
    let members = (Orders, Reservations);
    postgres::retry_group_fenced(
        members, &sources, target, control, owner, checkpoint, stream,
    )
    .await
}

/// One leased pass of the channel sales' reaction (see the shared runner's
/// `run_fenced`). None means contention.
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ChannelSales, endpoints, owner).await
}

/// One leased step of its replay-only recovery (see the shared runner's
/// `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ChannelSales, endpoints, owner, request).await
}

/// An operator's retry of one of its blocked streams (see the shared runner's
/// `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ChannelSales, endpoints, owner, stream).await
}

/// What each order takes from each listing. Public so the host's registry reads
/// that this group is a reaction.
pub struct Orders;
impl Projection for Orders {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    // context.json: replay-only. The first record of an order stands.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if row.kind != ORDERED {
            return Ok(());
        }
        let listings = ordered(row).map_err(stopped)?;
        let order = text(&row.payload["orderId"]).map_err(stopped)?;
        let record = Statement {
            sql: RECORD,
            values: vec![
                order.map(str::to_owned),
                Some(js::stringify(&listings)),
                Some(row.recorded_at.clone()),
            ],
        };
        run(handler, &record).await.map(drop)
    }
}

/// The reservations that take an order's units and give them back.
pub struct Reservations;
impl Projection for Reservations {
    const REPLAY: Replay = INVENTORY;
    const ORDER: u32 = INVENTORY_ORDER;
    // context.json: replay-only. A listing takes an order's units once and
    // returns them once, however often a fact is applied.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(reservation) = reservation(row).map_err(stopped)? else {
            return Ok(());
        };
        // A sale from before this reaction first ran uses up nothing.
        let counts = keyed(handler, COUNTS, Some(&row.recorded_at)).await?;
        if !matches!(counts.first(), Some(row) if column::<bool>(row, 0)?) {
            return Ok(());
        }
        let Reservation {
            sold,
            order,
            request,
            hold,
        } = reservation;
        // Each wait is transient, as the incumbent's dependency wait is.
        let recorded = keyed(handler, LISTINGS, order).await?;
        let recorded: Value = column(recorded.first().ok_or(Error::Waiting)?, 0)?;
        let listings = reserved(&recorded, request).map_err(stopped)?;
        if listings.is_empty() {
            return Ok(());
        }
        let hold = keyed(handler, HOLD, hold).await?;
        let hold = hold.first().ok_or(Error::Waiting)?;
        let (item, status): (String, String) = (column(hold, 0)?, column(hold, 1)?);
        if !sold && status == "active" {
            return Err(Error::Waiting);
        }
        // An order that is recorded has its id.
        let order = order.ok_or(Error::State)?;
        for (listing, units) in &listings {
            let change = match sold {
                true => Change::Sold { units, at: None },
                false => Change::Returned { unless_set: false },
            };
            commit(handler, listing, order, change).await?;
        }
        reconcile(handler, &item).await
    }
}

/// The stock changes that a channel's sale made, and the sales it cancelled.
/// Public so the host's registry reads that this group is a reaction.
pub struct ChannelSales;
impl Projection for ChannelSales {
    const REPLAY: Replay = REPLAY;
    const ORDER: u32 = ORDER;
    // context.json: replay-only. A listing takes a sale's units once and returns
    // them once, however often a fact is applied.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if row.kind == CANCELLED {
            return cancelled(handler, row).await;
        }
        let Some(Sale {
            item,
            listing,
            id,
            units,
            at,
        }) = sale(row).map_err(stopped)?
        else {
            return Ok(());
        };
        // Transient, as the incumbent's dependency wait is.
        if !handler.target_projection_applied(SUPPLY_KEY).await? {
            return Err(Error::Waiting);
        }
        let sold = Change::Sold {
            units: &units,
            at: Some(at),
        };
        commit(handler, listing, id, sold).await?;
        reconcile(handler, item).await
    }
}

/// Gives back what a sale took that its channel cancelled.
async fn cancelled(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    let cancellation = cancellation(row).map_err(stopped)?;
    let Cancellation {
        sale,
        item,
        listing,
        change,
        position,
    } = cancellation.ok_or(Error::State)?;
    let stream = format!("inventory.item-{item}");
    // Inventory stored the stock change first, so the listing has the sale unless
    // the item's stream stopped at it or before. That quarantines this cancellation
    // alone, where a wait would hold every seller's.
    let blocked = Statement {
        sql: BLOCKED,
        values: vec![Some(REPLAY.checkpoint.into()), Some(stream.clone())],
    };
    let blocked = run(handler, &blocked).await?;
    if let Some(row) = blocked.first()
        && column::<i64>(row, 0)? <= position
    {
        return Err(Error::Handler);
    }
    // Transient, as the incumbent's dependency wait is.
    let applied = handler.target_projection_applied_event(SUPPLY_KEY, change, &stream, position);
    if !applied.await? {
        return Err(Error::Waiting);
    }
    let returned = Change::Returned { unless_set: true };
    commit(handler, listing, sale, returned).await?;
    reconcile(handler, item).await
}

/// `reconcileInventoryCapacity` for an item there may be no stock of.
async fn reconcile(handler: &mut Handler<'_>, item: &str) -> Result<(), Error> {
    match Shelf::load(handler, item).await? {
        Some(mut shelf) => shelf.reconcile(handler).await,
        None => Ok(()),
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Stall => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// The rows a statement with one bind returns.
async fn keyed(
    handler: &Handler<'_>,
    sql: &'static str,
    key: Option<&str>,
) -> Result<Vec<Row>, Error> {
    let values = vec![key.map(str::to_owned)];
    run(handler, &Statement { sql, values }).await
}

/// What an order or a channel's sale does to a listing's quantity.
enum Change<'a> {
    /// It takes units. `at` is when a channel sold them, which can be long before
    /// the fact arrives; an order has no time of its own.
    Sold {
        units: &'a Value,
        at: Option<&'a str>,
    },
    /// It gives them back; `unless_set`, only if the seller has not set the quantity
    /// after it took them.
    Returned { unless_set: bool },
}

/// `commitListingQuantityUse`: the listing `id` sells units to `order`, or takes
/// back what it sold it. The item's registry and the listing are written together,
/// or neither.
async fn commit(
    handler: &mut Handler<'_>,
    id: &str,
    order: &str,
    change: Change<'_>,
) -> Result<(), Error> {
    let stream = format!("{}{id}", listing::STREAM);
    let history = handler.target_stream(&stream).await?;
    let Some(offer) = Offer::fold(history, id).map_err(stopped)? else {
        return Ok(());
    };
    // The incumbent refuses an item it has no stock of.
    let shelf = Shelf::load(handler, &offer.listing.item).await?;
    let shelf = shelf.ok_or(Error::Handler)?;
    let (others, supply) = (shelf.beside(id), shelf.supply());
    let events = match change {
        Change::Sold { at: Some(at), .. } if offer.set_since(at).map_err(stopped)? => {
            return Ok(());
        }
        Change::Returned { unless_set: true } if offer.set_since_sold(order) => return Ok(()),
        Change::Sold { units, .. } => offer.sell(order, units),
        Change::Returned { .. } => offer.give_back(order, &others, supply),
    };
    let events = events.map_err(stopped)?;
    if events.is_empty() {
        return Ok(());
    }
    let next = offer.after(&events).map_err(stopped)?;
    let mut decided: Vec<_> = events.into_iter().map(named).collect();
    if offer.returns_to_sale(&next, &others, supply) {
        decided.extend(recovered(handler, &next.listing, &next.history).await?);
    }
    if offer.overfills(&next, &others, supply) {
        decided.push(Decided {
            kind: listing::PAUSED,
            payload: json!({ "reason": listing::CAPACITY }),
        });
    }
    let writes = [
        Append {
            stream: &shelf.stream,
            loaded: shelf.version,
            events: &shelf.registration(&next.listing),
        },
        Append {
            stream: &stream,
            loaded: offer.version(),
            events: &decided,
        },
    ];
    let context = system(&offer.listing.account);
    handler.append_all(&context, &writes).await
}

fn named((kind, payload): Event) -> Decided {
    Decided { kind, payload }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Stall), Error::State));
    }

    #[test]
    fn every_group_reacts_and_reads_no_further_context() {
        const {
            assert!(Orders::REACTION && Reservations::REACTION && ChannelSales::REACTION);
            assert!(Orders::READS.is_empty() && Reservations::READS.is_empty());
            assert!(ChannelSales::READS.is_empty());
        }
    }

    /// Whitespace aside, each statement is the one the incumbent runs.
    #[test]
    fn each_statement_is_the_incumbents() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let reaction = flat(include_str!("../../listing-quantity-reaction.ts"));
        for sql in [RECORD, COUNTS, LISTINGS, HOLD] {
            assert!(reaction.contains(&flat(sql)), "{sql}");
        }
    }
}
