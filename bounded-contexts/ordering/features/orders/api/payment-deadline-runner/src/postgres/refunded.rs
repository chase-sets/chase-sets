//! One leased pass over the paid orders whose payment was refunded before anybody packed them.
use super::{After, BATCH, Error, FURTHER, ORDERING, STARTING, cancel_order, payment_of};
use crate::cancel_refunded;
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Endpoint, Handler,
        append::now,
        job::Schedule,
        steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
        sweeps::Done,
    },
    time::{self, Parsed},
};
use std::{num::NonZeroU32, time::Duration};

/// How long what the seller did just before the refund was complete has to reach Ordering.
pub(crate) const SETTLE_MS: i64 = 60 * 1000;

/// Public so the host's registry reads its schedule.
pub struct RefundedOrders;

impl RefundedOrders {
    pub const SCHEDULE: Schedule = Schedule {
        name: "ordering.refunded-order-cancellation",
        target: ORDERING,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `candidateSql`: the paid orders with a refund that was complete at `$1`, whose shipment
/// nobody has begun to pack, `$which` of them.
macro_rules! refunded {
    ($which:literal) => {
        concat!(
            "SELECT page.order_id, MIN(refund.payment_id) AS payment_id, page.buyer_account_id
     FROM ordering_order_refund_totals AS total
     JOIN ordering_order_pages AS page ON page.order_id = total.order_id
     JOIN ordering_order_refund_timeline_pages AS refund ON refund.order_id = total.order_id AND refund.status = 'issued'
     JOIN ordering_fulfillment_cancellation_inputs AS shipment ON shipment.order_id = total.order_id
     WHERE total.refunded_amount > 0
       AND total.refunded_at <= $1::text::timestamptz
       AND page.status = 'ready-for-fulfillment'
       AND shipment.shipment_status = 'awaiting-package'
       AND shipment.package_status = 'awaiting-package'
       AND shipment.package_prepared_at IS NULL
       AND shipment.cancelled_at IS NULL AND ",
            $which,
            " GROUP BY page.order_id"
        )
    };
}

/// Those whose turn it is, after the order `$2` if there is one.
pub(crate) const LIST: &str = concat!(
    refunded!("($2::text IS NULL OR page.order_id > $2)"),
    " ORDER BY page.order_id LIMIT $3"
);
/// The order `$2` as it is now, if it still is one of them.
pub(crate) const CANDIDATE: &str = refunded!("page.order_id = $2");

static AFTER: After = After::none();

/// One leased pass of `ordering.refunded-order-cancellation`. The host names Payments'
/// database (`contexts::keep`) before the first.
///
/// Of the pass it returns, `due` counts the orders it listed, `ran` those it is done with,
/// the ones refunded only in part included, and `acted` those of them it cancelled. `failed`
/// names each other one it took up with what keeps it open.
pub async fn run_refunded_orders(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let sweep = async |steps: &mut Steps<'_>| {
        let at = now()?;
        let Parsed::Ms(ms) = time::parse(&at) else {
            return Err(Error::State);
        };
        let settled = time::iso(ms - SETTLE_MS).ok_or(Error::State)?;
        let after = AFTER.get();
        let listing = async |handler: &mut Handler<'_>| {
            refunded(handler, &settled, Which::After(after)).await
        };
        let orders = steps.on(ORDERING, listing).await?;
        let mut tally = Tally::of(orders.len());
        for (i, order) in orders.iter().enumerate() {
            if i > 0 && steps.elapsed() >= STARTING {
                return Ok(tally.into());
            }
            // Orders refunded in part stay in the list, so each pass goes on after the last one.
            AFTER.set(Some(&order.id));
            let settled = settle(steps, order, &settled, &at).await;
            if matches!(&settled, Err(Fault::Failed(_))) {
                steps.complete_as(Completion::Skip);
            }
            tally.count(&order.id, settled)?;
        }
        if orders.len() < BATCH as usize {
            AFTER.set(None);
        }
        Ok(tally.into())
    };
    let schedule = &RefundedOrders::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, sweep).await
}

/// A paid order that something was refunded of.
struct Refunded {
    id: String,
    payment: String,
    buyer: String,
}

/// Which orders of `refunded` to read.
enum Which<'a> {
    After(Option<String>),
    One(&'a str),
}

async fn refunded(
    handler: &mut Handler<'_>,
    settled: &str,
    which: Which<'_>,
) -> Result<Vec<Refunded>, Error> {
    let rows = match which {
        Which::After(after) => {
            let list = handler.prepare(LIST).await?;
            handler.query(&list, &[&settled, &after, &BATCH]).await?
        }
        Which::One(id) => {
            let candidate = handler.prepare(CANDIDATE).await?;
            handler.query(&candidate, &[&settled, &id]).await?
        }
    };
    let orders = rows.iter().map(|row| {
        let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
        Ok(Refunded {
            id: text(0)?,
            payment: text(1)?,
            buyer: text(2)?,
        })
    });
    orders.collect()
}

/// Cancels an order whose whole share of its payment was refunded. Whether it did.
async fn settle(
    steps: &mut Steps<'_>,
    order: &Refunded,
    settled: &str,
    at: &str,
) -> Result<bool, Fault> {
    // `readOrderRefundedInFull`. Of a payment nobody has heard of nothing was refunded.
    let asking = async |handler: &mut Handler<'_>| {
        let payment = payment_of(handler, &order.payment).await?;
        Ok(payment.is_some_and(|payment| payment.is_refunded_in_full(&order.id)))
    };
    if !steps.on(FURTHER[0], asking).await? {
        return Ok(false);
    }
    let cancelling = async |handler: &mut Handler<'_>| cancel(handler, order, settled, at).await;
    Ok(steps.on(ORDERING, cancelling).await?)
}

/// Cancels `order` as it is now, since asking about its payment takes time, and gives back
/// what it took of its listings' purchase limits. Whether it did.
async fn cancel(
    handler: &mut Handler<'_>,
    order: &Refunded,
    settled: &str,
    at: &str,
) -> Result<bool, Error> {
    let current = refunded(handler, settled, Which::One(&order.id)).await?;
    let Some(current) = current.first() else {
        return Ok(false);
    };
    let decide = |history: &[Fact]| cancel_refunded(history, at);
    cancel_order(handler, &current.id, &current.buyer, decide).await
}
