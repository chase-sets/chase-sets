//! One leased pass over the paid orders whose payment was lost in a dispute before they
//! shipped.
use super::{BATCH, Error, FURTHER, ORDERING, STARTING, release_limits};
use crate::{CANCELLED, Refused, cancel_lost};
use chase_sets_payments_refund_effect_runner::{
    Stop,
    payment::{self, Coverage},
};
use chase_sets_projection_runner::{
    postgres::{
        Endpoint, Handler,
        append::now,
        job::{Schedule, Write},
        steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
        sweeps::Done,
    },
    time::{self, Parsed},
};
use std::{
    num::NonZeroU32,
    sync::{Mutex, OnceLock, PoisonError},
    time::Duration,
};

/// How long a parcel's scan has to reach Ordering before the outcome of a dispute cancels
/// its order.
pub(crate) const SETTLE_MS: i64 = 5 * 60 * 1000;

// Why an order stays that no error keeps open.
/// The bank gave back a part of its payment. Staff decide it.
pub(crate) const KEPT: &str = "kept-for-staff";
/// Payments does not say, or not yet, that its payment was lost.
pub(crate) const UNCLEAR: &str = "outcome-unclear";

/// Public so the host's registry reads its schedule.
pub struct LostDisputes;

impl LostDisputes {
    pub const SCHEDULE: Schedule = Schedule {
        name: "ordering.payment-dispute-lost",
        target: ORDERING,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `candidateSql` and `candidateGroupSql`: the paid orders that have not left their seller,
/// whose payment was lost in a dispute between `$1` and `$2` and is in no open one, `$which`
/// of them.
macro_rules! lost {
    ($which:literal) => {
        concat!(
            "SELECT
       page.order_id,
       MIN(dispute.payment_id) AS payment_id,
       CASE
         WHEN shipment.shipment_status <> 'awaiting-package'
         THEN to_char(COALESCE(shipment.packing_started_at, shipment.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
       END AS packing_started_at,
       page.buyer_account_id
     FROM ordering_order_payment_disputes AS dispute
     JOIN ordering_order_pages AS page ON page.order_id = dispute.order_id
     JOIN ordering_fulfillment_cancellation_inputs AS shipment ON shipment.order_id = dispute.order_id
     WHERE dispute.state = 'lost'
       AND dispute.ended_at >= $1::text::timestamptz
       AND dispute.ended_at <= $2::text::timestamptz
       AND page.status = 'ready-for-fulfillment'
       AND shipment.shipment_status IN ('awaiting-package', 'packing', 'awaiting-label', 'label-attached')
       AND NOT EXISTS (
         SELECT 1 FROM ordering_order_payment_disputes AS other
         WHERE other.order_id = dispute.order_id AND other.state = 'open'
       ) AND ",
            $which,
            " GROUP BY page.order_id, shipment.shipment_status, shipment.packing_started_at, shipment.updated_at"
        )
    };
}

/// Those whose turn it is, after the order `$3` if there is one.
pub(crate) const LOST: &str = concat!(
    lost!("($3::text IS NULL OR page.order_id > $3)"),
    " ORDER BY page.order_id LIMIT $4"
);
/// The order `$3` as it is now, if it still is one of them.
pub(crate) const CANDIDATE: &str = lost!("page.order_id = $3");

/// Outcomes from before this time are left to staff.
static FROM: OnceLock<String> = OnceLock::new();

/// Names the time of the first outcome this job may act on, once and before its first pass.
/// Whether it was one the worker would accept, and the first.
pub fn from(at: String) -> bool {
    is_utc_time(&at) && FROM.set(at).is_ok()
}

/// `resolveOptionalUtcTime`: a time as JavaScript writes it.
pub fn is_utc_time(at: &str) -> bool {
    matches!(time::parse(at), Parsed::Ms(ms) if time::iso(ms).as_deref() == Some(at))
}

/// After which order the next pass goes on, unless the last one came to the end. A worker
/// that starts begins with the first.
static AFTER: Mutex<Option<String>> = Mutex::new(None);

fn go_on_after(next: Option<String>) {
    *AFTER.lock().unwrap_or_else(PoisonError::into_inner) = next;
}

/// One leased pass of `ordering.payment-dispute-lost`. The host names the first outcome it
/// may act on (`from`) and Payments' database (`contexts::keep`) before the first.
///
/// Of the pass it returns, `due` counts the orders it listed, `ran` those it is done with
/// and `acted` those of them it cancelled. `failed` names each other one it took up with
/// what keeps it open.
pub async fn run_lost_disputes(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let from = FROM.get().ok_or(Error::Session)?;
    let sweep = async |steps: &mut Steps<'_>| {
        let at = now()?;
        let Parsed::Ms(ms) = time::parse(&at) else {
            return Err(Error::State);
        };
        let settled = time::iso(ms - SETTLE_MS).ok_or(Error::State)?;
        let ended = (from.as_str(), settled.as_str());
        let after = AFTER.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let listing =
            async |handler: &mut Handler<'_>| lost(handler, ended, Which::After(after)).await;
        let orders = steps.on(ORDERING, listing).await?;
        let mut tally = Tally::of(orders.len());
        for (i, order) in orders.iter().enumerate() {
            if i > 0 && steps.elapsed() >= STARTING {
                return Ok(told(tally));
            }
            // Orders kept for staff stay in the list, so each pass goes on after the last one.
            go_on_after(Some(order.id.clone()));
            let settled = settle(steps, order, ended, &at).await;
            if matches!(&settled, Err(Fault::Failed(code)) if ![KEPT, UNCLEAR].contains(&code.as_str()))
            {
                steps.complete_as(Completion::Skip);
            }
            tally.count(&order.id, settled)?;
        }
        if orders.len() < BATCH as usize {
            go_on_after(None);
        }
        Ok(told(tally))
    };
    let schedule = &LostDisputes::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, sweep).await
}

/// The pass, with the orders that failed before those that merely stay. The host names only the
/// first few, and the ones for staff come back in every round.
fn told(tally: Tally) -> Done {
    let mut done = Done::from(tally);
    let stays = |code: Option<&str>| (code == Some(KEPT), code == Some(UNCLEAR));
    done.failed.sort_by_key(|item| stays(item.code.as_deref()));
    done
}

/// A paid order whose payment was lost.
struct Lost {
    id: String,
    payment: String,
    /// Since when its seller packs it.
    packing: Option<String>,
    buyer: String,
}

/// Which orders of `lost` to read.
enum Which<'a> {
    After(Option<String>),
    One(&'a str),
}

async fn lost(
    handler: &mut Handler<'_>,
    (from, settled): (&str, &str),
    which: Which<'_>,
) -> Result<Vec<Lost>, Error> {
    let rows = match which {
        Which::After(after) => {
            let list = handler.prepare(LOST).await?;
            handler
                .query(&list, &[&from, &settled, &after, &BATCH])
                .await?
        }
        Which::One(id) => {
            let candidate = handler.prepare(CANDIDATE).await?;
            handler.query(&candidate, &[&from, &settled, &id]).await?
        }
    };
    let orders = rows.iter().map(|row| {
        let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
        Ok(Lost {
            id: text(0)?,
            payment: text(1)?,
            packing: row.try_get(2).map_err(|_| Error::State)?,
            buyer: text(3)?,
        })
    });
    orders.collect()
}

/// Cancels an order whose whole payment the bank gave back. Whether it did.
async fn settle(
    steps: &mut Steps<'_>,
    order: &Lost,
    ended: (&str, &str),
    at: &str,
) -> Result<bool, Fault> {
    let asking = async |handler: &mut Handler<'_>| coverage(handler, order).await;
    let stays = match steps.on(FURTHER[0], asking).await? {
        Coverage::Whole => None,
        Coverage::Part => Some(KEPT),
        Coverage::NotLost => Some(UNCLEAR),
    };
    if let Some(code) = stays {
        return Err(Fault::Failed(code.into()));
    }
    let cancelling = async |handler: &mut Handler<'_>| cancel(handler, order, ended, at).await;
    Ok(steps.on(ORDERING, cancelling).await?)
}

/// `readLostPaymentCoverage`. A payment nobody has heard of was not lost.
async fn coverage(handler: &mut Handler<'_>, order: &Lost) -> Result<Coverage, Error> {
    let history = handler
        .target_stream(&payment::stream(&order.payment))
        .await?;
    let refused = |_: Stop| Error::Handler;
    match payment::fold(&history).map_err(refused)? {
        Some(payment) => payment.coverage(&order.id).map_err(refused),
        None => Ok(Coverage::NotLost),
    }
}

/// Cancels `order` as it is now, since asking about its payment takes time, and gives back
/// what it took of its listings' purchase limits. Whether it did.
async fn cancel(
    handler: &mut Handler<'_>,
    order: &Lost,
    ended: (&str, &str),
    at: &str,
) -> Result<bool, Error> {
    let current = lost(handler, ended, Which::One(&order.id)).await?;
    let Some(current) = current.first() else {
        return Ok(false);
    };
    release_limits(handler, &current.id, &current.buyer).await?;
    let stream = format!("ordering.order-{}", current.id);
    let history = handler.target_stream(&stream).await?;
    let cancelled = cancel_lost(&history, at, current.packing.as_deref());
    let Some(payload) = cancelled.map_err(|Refused| Error::Handler)? else {
        return Ok(false);
    };
    let write = Write {
        stream,
        length: history.len(),
        events: vec![(CANCELLED, payload)],
    };
    handler.append_as_system(vec![write]).await
}
