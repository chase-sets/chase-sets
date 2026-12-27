//! Whether an order whose time to be paid is over was paid after all, or can still be
//! (`reconcileOrderPaymentBeforeDeadline`). Ordering's own job asks this of every such
//! order before it cancels it.
use super::{
    BUSY, Error, Fault, GARBLED, Handler, Held, Reach, Steps, Stripe, TIME_SPENT, UNAVAILABLE,
    UNREACHABLE, now, payments::apply,
};
use crate::{Payment, Reason, Status, ms, reason::reason};
use chase_sets_stripe::payments::{self, Outcome};
use std::time::{SystemTime, UNIX_EPOCH};

/// `listPaymentIdsForOrderDeadline`, without the ended ones.
pub(crate) const LIST: &str = "SELECT payment_id
     FROM payments_payment_creation_reservations
     WHERE status = 'active' AND buyer_account_id = $2 AND order_ids ? $1
     UNION
     SELECT payment.payment_id
     FROM payments_payment_orders AS link
     JOIN payments_payment_pages AS payment ON payment.payment_id = link.payment_id
     WHERE link.order_id = $1 AND payment.buyer_account_id = $2
       AND (
         payment.status IN ('provider-pending', 'pending-confirmation', 'captured', 'partially-refunded', 'refunded', 'disputed')
         OR (payment.status = 'failed' AND payment.failure_code IS DISTINCT FROM 'payment_creation_rejected')
       )";

/// How long a new payment may take to reach Ordering before the deadline decides without it
/// (`PAYMENT_UNSEEN_BY_ORDERING_MS`).
pub(crate) const UNSEEN_MS: i64 = 15 * 60 * 1000;

/// What the incumbent says of an order for whatever reason.
const WORDS: &str = "Payment for the order deadline is not yet verifiable.";
const OTHER_ORDER: Reason = reason("payment-not-of-order", WORDS);
const CREATING: Reason = reason("payment-being-created", WORDS);
const CREDIT: Reason = reason("credit-payment-pending", WORDS);
const UNSEEN: Reason = reason("payment-not-seen", WORDS);
const BEGUN: Reason = reason("payment-begun", WORDS);
pub(crate) const NO_RESULT: Reason = reason("no-result", WORDS);
pub(crate) const OTHER_KIND: Reason = reason("kind-mismatch", WORDS);

/// What became of an order's payments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BeforeDeadline {
    /// One was captured, and Payments has recorded it.
    Captured,
    /// Stripe captured one, and Payments cannot record that.
    CaptureNotRecorded,
    /// Stripe is still handling one, and nothing can end it.
    StillOpen,
    /// Stripe does not answer anybody now, so nothing more was asked of it.
    Unreachable,
    /// None was captured, and none can be any more.
    NotCaptured,
}

/// Why nothing is certain of an order's payments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unverified {
    /// This, for the log, is the first thing that kept one uncertain.
    Unclear(&'static str),
    /// The pass had no time left to look into all of them.
    Unasked,
}

/// Finds out what became of the payments of `order`, of which Ordering knows `payment`, and
/// has Stripe end those that nobody has paid yet. The order stays as it is until all are
/// certain, and may be asked about again.
///
/// `steps` is of the pass that asks, which may take longer than `ANSWERED` and whose host
/// has named Payments' database.
pub async fn reconcile_order_payment_before_deadline(
    steps: &mut Steps<'_>,
    stripe: &Stripe,
    order: &str,
    buyer: &str,
    payment: Option<&str>,
) -> Result<Result<BeforeDeadline, Unverified>, Error> {
    let mut reach = Reach { steps, stripe };
    let mut doubt = Doubt::default();
    let known = find_out(&mut reach, order, buyer, payment, &mut doubt).await?;
    Ok(known.map_or_else(|| doubt.end(), Ok))
}

/// What keeps an order's payments from being over, if there is anything.
#[derive(Default, Clone, Copy)]
pub(crate) struct Doubt {
    pub first: Option<&'static str>,
    pub open: bool,
    pub unreachable: bool,
    pub unasked: bool,
}

impl Doubt {
    /// What is certain when none was found captured.
    pub fn end(self) -> Result<BeforeDeadline, Unverified> {
        if self.unreachable {
            Ok(BeforeDeadline::Unreachable)
        } else if self.unasked {
            Err(Unverified::Unasked)
        } else if let Some(code) = self.first {
            Err(Unverified::Unclear(code))
        } else if self.open {
            Ok(BeforeDeadline::StillOpen)
        } else {
            Ok(BeforeDeadline::NotCaptured)
        }
    }

    pub fn leave(&mut self, reason: Reason) {
        match reason {
            TIME_SPENT => self.unasked = true,
            UNREACHABLE | BUSY | UNAVAILABLE | GARBLED => self.unreachable = true,
            _ => {
                self.first.get_or_insert(reason.code);
            }
        }
    }

    /// The answer, if there is one. Only the end of the pass is not a reason.
    fn keep<T>(&mut self, answer: Result<T, Fault>) -> Result<Option<T>, Error> {
        match answer {
            Ok(answer) => Ok(Some(answer)),
            Err(Fault::Left(reason)) => {
                self.leave(reason);
                Ok(None)
            }
            Err(Fault::Ends(error)) => Err(error),
        }
    }

    /// The payment `id`, if it can be read and there is one.
    async fn payment(
        &mut self,
        reach: &mut Reach<'_, '_>,
        id: &str,
    ) -> Result<Option<Option<Payment>>, Error> {
        let read = async |handler: &mut Handler<'_>| Held::read(handler, id).await;
        let held = self.keep(reach.on(read).await)?;
        Ok(held.map(|held| held.map(|held| held.payment)))
    }

    /// Whether `payment` was captured by now.
    async fn captured(
        &mut self,
        reach: &mut Reach<'_, '_>,
        payment: &Payment,
    ) -> Result<bool, Error> {
        let current = self.payment(reach, payment.id()).await?.flatten();
        Ok(current.is_some_and(|current| current.captured()))
    }

    /// The payments that hold `order`, if Payments' database says which.
    async fn list(
        &mut self,
        reach: &mut Reach<'_, '_>,
        order: &str,
        buyer: &str,
    ) -> Result<Option<Vec<String>>, Error> {
        let list = async |handler: &mut Handler<'_>| {
            let list = handler.prepare(LIST).await?;
            let rows = handler.query(&list, &[&order, &buyer]).await?;
            let ids = rows.iter().map(|row| row.try_get(0));
            let ids: Result<Vec<String>, _> = ids.collect();
            ids.map(Ok).map_err(|_| Error::State)
        };
        let listed = reach.on(list).await;
        self.keep(listed)
    }
}

/// How a payment that nobody has recorded as captured stands at Stripe.
enum Stands {
    /// It failed here, and Stripe has returned all it collected.
    NothingLeft,
    Collected(payments::Payment),
    /// It can no longer be completed.
    Over(payments::Payment),
    Open,
}

/// What Stripe says of `payment`, if that is of this one and certain
/// (`verifiedProviderResult`).
pub(crate) fn verified(
    payment: &Payment,
    seen: Option<payments::Payment>,
) -> Result<payments::Payment, Reason> {
    let seen = seen.filter(|seen| seen.outcome != Outcome::Unknown);
    let seen = seen.ok_or(NO_RESULT)?;
    if !payment.same_kind(&seen) {
        return Err(OTHER_KIND);
    }
    payment.mismatch(&seen).map_or(Ok(seen), Err)
}

/// Asks Stripe how `payment` stands, and has it end one that can still be completed. Of one
/// that Ordering may not have heard of yet it only asks, because its deadline can still
/// move.
async fn stand(
    reach: &mut Reach<'_, '_>,
    payment: &Payment,
    reference: &str,
    unseen: bool,
) -> Result<Stands, Fault> {
    let settled = |seen: payments::Payment| match seen.outcome {
        _ if payment.nothing_left(&seen) => Ok(Stands::NothingLeft),
        Outcome::Captured => Ok(Stands::Collected(seen)),
        _ => Err(Box::new(seen)),
    };
    let own = |seen| verified(payment, seen).map_err(Fault::Left);
    let asked = reach.ask(async |stripe| stripe.standing(reference).await);
    if let Ok(settled) = settled(own(asked.await?)?) {
        return Ok(settled);
    }
    if unseen {
        return Err(Fault::Left(UNSEEN));
    }
    let asked = reach.ask(async |stripe| stripe.closure(reference).await);
    let mut closure = asked.await?.ok_or(Fault::Left(NO_RESULT))?;
    if closure.closable && !reach.steps.evidence_window_open().await? {
        // Whatever this answers, only what Stripe has afterwards says whether it ended.
        let _ = reach
            .order(async |stripe| stripe.close(&closure).await)
            .await?;
        let asked = reach.ask(async |stripe| stripe.closure(reference).await);
        closure = asked.await?.ok_or(Fault::Left(NO_RESULT))?;
    }
    Ok(match settled(own(Some(closure.payment))?) {
        Ok(settled) => settled,
        Err(seen) if closure.closed => Stands::Over(*seen),
        Err(_) => Stands::Open,
    })
}

/// None when nothing was captured, or `doubt` says why that is not certain.
async fn find_out(
    reach: &mut Reach<'_, '_>,
    order: &str,
    buyer: &str,
    known: Option<&str>,
    doubt: &mut Doubt,
) -> Result<Option<BeforeDeadline>, Error> {
    let mut ids = doubt.list(reach, order, buyer).await?.unwrap_or_default();
    if let Some(known) = known.filter(|known| !ids.iter().any(|id| id == known)) {
        ids.push(known.to_owned());
    }
    // One that is known to be captured settles it, whatever nobody knows of the others.
    let mut payments = Vec::new();
    for id in &ids {
        match doubt.payment(reach, id).await? {
            Some(Some(payment)) if payment.pays(order, buyer) => {
                if payment.captured() {
                    return Ok(Some(BeforeDeadline::Captured));
                }
                // Stripe has nothing to collect for these.
                if payment.status != Status::Cancelled && !payment.rejected() {
                    payments.push(payment);
                }
            }
            Some(_) => doubt.leave(OTHER_ORDER),
            None => {}
        }
    }
    // The capture of one that failed is recorded only when no other is open for its orders.
    payments.sort_by_key(|payment| payment.status == Status::Failed);
    for payment in &payments {
        if doubt.unreachable {
            break;
        }
        let Some(reference) = payment.reference() else {
            doubt.leave(CREATING);
            continue;
        };
        if payment.by_credit() {
            if payment.status == Status::PendingConfirmation {
                doubt.leave(CREDIT);
            }
            continue;
        }
        let young = |began| clock() - began < UNSEEN_MS;
        let unseen = known != Some(payment.id()) && ms(payment.created_at()).is_some_and(young);
        let stands = stand(reach, payment, reference, unseen).await;
        let mut unrecorded = false;
        let seen = match doubt.keep(stands)? {
            Some(Stands::NothingLeft) => continue,
            Some(Stands::Collected(seen)) => {
                unrecorded = true;
                Some(seen)
            }
            Some(Stands::Over(seen)) => Some(seen),
            Some(Stands::Open) => {
                doubt.open = true;
                None
            }
            None => None,
        };
        if let Some(seen) = &seen {
            let (id, at) = (payment.id(), now()?);
            let record =
                async |handler: &mut Handler<'_>| apply(handler, id, seen, &at).await.map(Ok);
            let recorded = reach.on(record).await;
            if let Some(left) = doubt.keep(recorded)? {
                match left {
                    None if unrecorded => return Ok(Some(BeforeDeadline::Captured)),
                    None => {}
                    Some(reason) => doubt.leave(reason),
                }
            }
        }
        // Somebody else can have recorded a capture while Stripe was asked.
        if doubt.captured(reach, payment).await? {
            return Ok(Some(BeforeDeadline::Captured));
        }
        if unrecorded {
            return Ok(Some(BeforeDeadline::CaptureNotRecorded));
        }
    }
    // One can have begun, or an earlier one been captured, while the others were looked into.
    if let Some(now) = doubt.list(reach, order, buyer).await?
        && now.iter().any(|id| !ids.contains(id))
    {
        doubt.leave(BEGUN);
    }
    for payment in &payments {
        if doubt.captured(reach, payment).await? {
            return Ok(Some(BeforeDeadline::Captured));
        }
    }
    Ok(None)
}

fn clock() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(i64::MAX, |since| since.as_millis() as i64)
}
