//! One leased pass of the job: which orders it takes up, for how long, and when it gives
//! one up.
//!
//! Payments records a capture that only Stripe knew of in its own database. An order is
//! given up in one transaction on Ordering's, and none is open while Stripe is asked.
use crate::{CANCELLED, Refused, cancel};
use chase_sets_payments_payment_outcome_runner::postgres::{
    BeforeDeadline, Unverified, reconcile_order_payment_before_deadline,
};
use chase_sets_payments_refund_effect_runner::{
    Stop,
    payment::{self, Payment},
};
use chase_sets_projection_runner::Fact;
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::{Schedule, Write},
    steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    num::NonZeroU32,
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

mod lost_disputes;
mod refunded;
#[cfg(test)]
pub(crate) use lost_disputes::{CANDIDATE, KEPT, LOST, SETTLE_MS, UNCLEAR};
pub use lost_disputes::{LostDisputes, from, is_utc_time, run_lost_disputes};
#[cfg(test)]
pub(crate) use refunded::{
    CANDIDATE as REFUNDED_ORDER, LIST as REFUNDED_ORDERS, SETTLE_MS as REFUND_SETTLE_MS,
};
pub use refunded::{RefundedOrders, run_refunded_orders};

const ORDERING: &str = "ordering";
/// The context each job opens beyond its own, for the payments.
pub const FURTHER: &[&str] = &["payments"];

/// The incumbent's `limit`.
pub(crate) const BATCH: i64 = 100;
/// No order but the first is taken up later in a pass than this
/// (`PAYMENT_DEADLINE_PASS_BUDGET_MS`).
pub(crate) const STARTING: Duration = Duration::from_secs(30);
/// How long an order whose payment Stripe is still handling is left alone
/// (`OPEN_PAYMENT_RECHECK_MS`).
pub(crate) const RECHECK: Duration = Duration::from_secs(15 * 60);

// Why an order stays that waits for more than an answer about its payment, as the
// incumbent's log says it.
pub(crate) const NOT_APPLIED: &str = "capture-not-applied";
pub(crate) const NOT_RECEIVED: &str = "capture-not-received";
pub(crate) const NOT_RECORDED: &str = "capture-not-recorded";
pub(crate) const OPEN: &str = "payment-open";
pub(crate) const UNREACHABLE: &str = "processor-unreachable";
pub(crate) const UNVERIFIED: &str = "payment-unverified";
pub(crate) const TIME_SPENT: &str = "time-spent";

/// Public so the host's registry reads its schedule.
pub struct PaymentDeadlines;

impl PaymentDeadlines {
    pub const SCHEDULE: Schedule = Schedule {
        name: "ordering.payment-deadline-sweep",
        target: ORDERING,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `pastDeadlineCandidateSelect`: the orders that wait to be paid and whose time for that is
/// over at `$1`, `$which` of them.
macro_rules! overdue {
    ($which:literal) => {
        concat!(
            "SELECT
       page.order_id,
       page.buyer_account_id,
       payment_deadline.payment_id,
       COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at)::text AS payment_deadline_at,
       EXISTS (
         SELECT 1 FROM ordering_payment_capture_inputs AS capture
         WHERE capture.buyer_account_id = page.buyer_account_id AND capture.order_ids ? page.order_id
       ) AS capture_received
     FROM ordering_order_pages AS page
     LEFT JOIN ordering_payment_deadline_inputs AS payment_deadline
       ON payment_deadline.order_id = page.order_id
     WHERE page.status = 'pending-payment'
       AND COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) <= $1::text::timestamptz
       AND ",
            $which
        )
    };
}

/// `listPendingPaymentOrdersPastDeadline`.
pub(crate) const LIST: &str = overdue!(
    "($3::text::timestamptz IS NULL OR
            (COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at), page.order_id)
              > ($3::text::timestamptz, $4::text))
     ORDER BY COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at), page.order_id
     LIMIT $2"
);
/// `getPendingPaymentOrderPastDeadline`: the order `$2` as it is now, if it still is one of
/// them.
pub(crate) const STILL: &str = overdue!("page.order_id = $2");
/// `releasePurchaseLimitClaimsForOrder` with what `getOrderPurchaseLimitReleaseInput` reads.
pub(crate) const RELEASE: &str = "UPDATE ordering_listing_purchase_limit_claims AS claim
       SET status = 'released',
           released_at = now(),
           usage_residue_upper_bound_units = NULL
       FROM ordering_order_pages AS page
       WHERE page.order_id = $1 AND page.source_reference_id <> ''
         AND claim.source_type = page.source_type
         AND claim.source_reference_id = page.source_reference_id
         AND claim.buyer_account_id = page.buyer_account_id
         AND claim.listing_id IN (
           SELECT line.listing_id FROM ordering_order_line_pages AS line WHERE line.order_id = page.order_id
         )
         AND claim.status = 'claimed'
       RETURNING claim.listing_id, claim.claimed_at::date::text, claim.quantity";
/// `decrementPurchaseLimitUsage`.
pub(crate) const GIVE_BACK: &str = "UPDATE ordering_listing_purchase_limit_usage
         SET day_quantity = CASE
               WHEN marketplace_day = $3::text::date THEN GREATEST(0, day_quantity - $4::int)
               ELSE day_quantity
             END,
             customer_account_quantity = GREATEST(0, customer_account_quantity - $4::int),
             updated_at = now()
         WHERE buyer_account_id = $1
           AND listing_id = $2";

/// The id of the order after which a job over a list of them goes on in its next pass, unless
/// the last one came to the end. A worker that starts begins with the first.
struct After(Mutex<Option<String>>);

impl After {
    const fn none() -> Self {
        Self(Mutex::new(None))
    }

    fn get(&self) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set(&self, order: Option<&str>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = order.map(str::to_owned);
    }
}

/// The deadline of an order, as the database writes it, and its id: its place in the list.
type Place = (String, String);

/// After which order the next pass goes on, unless the last one came to the end. A worker
/// that starts begins with the oldest, as the incumbent's does.
static PLACE: Mutex<Option<Place>> = Mutex::new(None);

fn place() -> Option<Place> {
    PLACE.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

fn go_on_after(next: Option<Place>) {
    *PLACE.lock().unwrap_or_else(PoisonError::into_inner) = next;
}

/// The orders whose payment Stripe is still handling: until when each is left alone, and the
/// payment and deadline that is about. A new payment or another deadline is looked into at
/// once.
static OPEN_PAYMENTS: Mutex<OpenPayments> = Mutex::new(OpenPayments(BTreeMap::new()));

#[derive(Default)]
pub(crate) struct OpenPayments(BTreeMap<String, (Instant, OpenPayment)>);

type OpenPayment = (Option<String>, String);

impl OpenPayments {
    pub fn leave(&mut self, order: &Order, now: Instant) {
        let until = now + RECHECK;
        self.0
            .insert(order.id.clone(), (until, order.payment_key()));
    }

    /// Whether `order` is still to be left alone. It forgets the ones that are not.
    pub fn left(&mut self, order: &Order, now: Instant) -> bool {
        self.0.retain(|_, (until, _)| *until > now);
        let left = self.0.get(&order.id);
        left.is_some_and(|(_, payment)| *payment == order.payment_key())
    }
}

fn open_payments<T>(with: impl FnOnce(&mut OpenPayments) -> T) -> T {
    with(&mut OPEN_PAYMENTS.lock().unwrap_or_else(PoisonError::into_inner))
}

/// One leased pass of `ordering.payment-deadline-sweep`. The host names the Stripe account
/// (`chase_sets_stripe::keep`) and Payments' database (`contexts::keep`) before the first.
///
/// Of the pass it returns, `due` counts the orders it listed, `ran` those it is done with
/// for now and `acted` those of them it cancelled. `failed` names each other one it took up
/// with what keeps it open.
pub async fn run_payment_deadlines(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let stripe = chase_sets_stripe::kept().ok_or(Error::Session)?;
    let sweep = async |steps: &mut Steps<'_>| {
        let at = now()?;
        let after = place();
        let listing =
            async |handler: &mut Handler<'_>| overdue(handler, &at, Which::After(after)).await;
        let mut orders = steps.on(ORDERING, listing).await?;
        let more = orders.len() > BATCH as usize;
        orders.truncate(BATCH as usize);
        let mut tally = Tally::of(orders.len());
        // The first one for which Stripe answered nobody. The next pass goes on after it.
        let mut unanswered = None;
        for (i, order) in orders.iter().enumerate() {
            if i > 0 && steps.elapsed() >= STARTING {
                return Ok(tally.into());
            }
            // Whatever becomes of this one, the others have their turn before it has another.
            let before = place();
            if unanswered.is_none() {
                go_on_after(Some((order.deadline.clone(), order.id.clone())));
            }
            if let Some(code) = waits(order, unanswered.is_some()) {
                tally.count(&order.id, Err(Fault::Failed(code.into())))?;
                continue;
            }
            let (id, buyer, payment) = (&order.id, &order.buyer, order.payment.as_deref());
            let found = reconcile_order_payment_before_deadline(steps, stripe, id, buyer, payment);
            let found = found.await?;
            match found {
                Err(Unverified::Unasked) if i > 0 => {
                    go_on_after(before);
                    return Ok(tally.into());
                }
                Ok(BeforeDeadline::Unreachable) => {
                    unanswered.get_or_insert(i);
                }
                Ok(BeforeDeadline::StillOpen) => {
                    open_payments(|open| open.leave(order, Instant::now()));
                }
                _ => {}
            }
            tally.count(id, settle(steps, order, found, &at).await)?;
        }
        if !more && unanswered.is_none_or(|i| i + 1 == orders.len()) {
            go_on_after(None);
        }
        Ok(tally.into())
    };
    run_steps_fenced(
        &PaymentDeadlines::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        sweep,
    )
    .await
}

/// An order that waits to be paid although its time for that is over.
pub(crate) struct Order {
    pub id: String,
    pub buyer: String,
    /// The payment that was begun for it last.
    pub payment: Option<String>,
    pub deadline: String,
    /// Whether Ordering has received a capture for it that it has not applied yet.
    pub captured: bool,
}

impl Order {
    fn payment_key(&self) -> OpenPayment {
        (self.payment.clone(), self.deadline.clone())
    }
}

/// Why `order` stays without anybody asking about its payment, if it does. Stripe is asked
/// nothing more once it is `unanswered`.
fn waits(order: &Order, unanswered: bool) -> Option<&'static str> {
    if order.captured {
        Some(NOT_APPLIED)
    } else if open_payments(|open| open.left(order, Instant::now())) {
        Some(OPEN)
    } else if unanswered && order.payment.is_some() {
        Some(UNREACHABLE)
    } else {
        None
    }
}

/// Which orders of `overdue` to read.
enum Which<'a> {
    /// Those whose turn it is, and one more if there is one.
    After(Option<Place>),
    One(&'a str),
}

async fn overdue(
    handler: &mut Handler<'_>,
    at: &str,
    which: Which<'_>,
) -> Result<Vec<Order>, Error> {
    let rows = match which {
        Which::After(place) => {
            let (deadline, id) = place.unzip();
            let list = handler.prepare(LIST).await?;
            handler
                .query(&list, &[&at, &(BATCH + 1), &deadline, &id])
                .await?
        }
        Which::One(id) => {
            let still = handler.prepare(STILL).await?;
            handler.query(&still, &[&at, &id]).await?
        }
    };
    let orders = rows.iter().map(|row| {
        let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
        let payment: Option<String> = row.try_get(2).map_err(|_| Error::State)?;
        Ok(Order {
            id: text(0)?,
            buyer: text(1)?,
            // One without a name is none.
            payment: payment.filter(|id| !id.is_empty()),
            deadline: text(3)?,
            captured: row.try_get(4).map_err(|_| Error::State)?,
        })
    });
    orders.collect()
}

/// Cancels an order that was not paid, by what was `found` out about it. Whether it did.
async fn settle(
    steps: &mut Steps<'_>,
    order: &Order,
    found: Result<BeforeDeadline, Unverified>,
    at: &str,
) -> Result<bool, Fault> {
    unpaid(found).map_err(|code| Fault::Failed(code.into()))?;
    let cancelling = async |handler: &mut Handler<'_>| give_up(handler, order, at).await;
    match steps.on(ORDERING, cancelling).await {
        Ok(given_up) => given_up.map_err(|code| Fault::Failed(code.into())),
        Err(error) => {
            steps.complete_as(Completion::Skip);
            Err(error.into())
        }
    }
}

/// Why an order is not to be cancelled, by what was `found` out about it. Only that nothing
/// was captured or still can be cancels one, however long it takes.
pub(crate) fn unpaid(found: Result<BeforeDeadline, Unverified>) -> Result<(), &'static str> {
    Err(match found {
        Ok(BeforeDeadline::NotCaptured) => return Ok(()),
        Ok(BeforeDeadline::Captured) => NOT_RECEIVED,
        Ok(BeforeDeadline::CaptureNotRecorded) => NOT_RECORDED,
        Ok(BeforeDeadline::StillOpen) => OPEN,
        Ok(BeforeDeadline::Unreachable) => UNREACHABLE,
        Err(Unverified::Unclear(code)) => code,
        Err(Unverified::Unasked) => TIME_SPENT,
    })
}

/// Cancels `order` and gives back what it took of its listings' purchase limits. Whether it
/// did: finding out about its payments takes time, so the order counts as it is now. One
/// whose buyer has more time by now, or that was settled, is no longer this job's. One that
/// was paid, or that has another payment, stays for that reason.
async fn give_up(
    handler: &mut Handler<'_>,
    order: &Order,
    at: &str,
) -> Result<Result<bool, &'static str>, Error> {
    let current = overdue(handler, at, Which::One(&order.id)).await?;
    let Some(current) = current.first() else {
        return Ok(Ok(false));
    };
    if current.captured {
        return Ok(Err(NOT_APPLIED));
    }
    if current.payment != order.payment {
        return Ok(Err(UNVERIFIED));
    }
    let stream = format!("ordering.order-{}", order.id);
    let history = handler.target_stream(&stream).await?;
    let Some(payload) = cancel(&history, at).map_err(|Refused| Error::Handler)? else {
        return Ok(Ok(false));
    };
    release_limits(handler, &order.id, &order.buyer).await?;
    let write = Write {
        stream,
        length: history.len(),
        events: vec![(CANCELLED, payload)],
    };
    handler.append_as_system(vec![write]).await.map(Ok)
}

/// `cancelOrderAndReleaseLimits`: cancels the order `id` as `decide` says of its complete
/// history, and gives back what it took of its listings' purchase limits. Whether it did.
async fn cancel_order(
    handler: &mut Handler<'_>,
    id: &str,
    buyer: &str,
    decide: impl FnOnce(&[Fact]) -> Result<Option<Value>, Refused>,
) -> Result<bool, Error> {
    release_limits(handler, id, buyer).await?;
    let stream = format!("ordering.order-{id}");
    let history = handler.target_stream(&stream).await?;
    let Some(payload) = decide(&history).map_err(|Refused| Error::Handler)? else {
        return Ok(false);
    };
    let write = Write {
        stream,
        length: history.len(),
        events: vec![(CANCELLED, payload)],
    };
    handler.append_as_system(vec![write]).await
}

/// The payment `id` as Payments' own facts leave it. None for one nobody has heard of.
async fn payment_of(handler: &mut Handler<'_>, id: &str) -> Result<Option<Payment>, Error> {
    let history = handler.target_stream(&payment::stream(id)).await?;
    payment::fold(&history).map_err(unreadable)
}

fn unreadable(_: Stop) -> Error {
    Error::Handler
}

/// Gives back what `order` took of the purchase limits of its listings for `buyer`.
async fn release_limits(handler: &mut Handler<'_>, order: &str, buyer: &str) -> Result<(), Error> {
    let release = handler.prepare(RELEASE).await?;
    let released = handler.query(&release, &[&order]).await?;
    let claims = released.iter().map(|row| {
        let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
        let quantity: i32 = row.try_get(2).map_err(|_| Error::State)?;
        Ok((text(0)?, text(1)?, quantity))
    });
    let mut claims = claims.collect::<Result<Vec<_>, Error>>()?;
    // Everybody takes these rows in this order.
    claims.sort();
    let give_back = handler.prepare(GIVE_BACK).await?;
    for (listing, day, quantity) in &claims {
        handler
            .execute(&give_back, &[&buyer, listing, day, quantity])
            .await?;
    }
    Ok(())
}
