//! Recording what Stripe says of a payment (`applyProviderPaymentResult`).
use super::{Error, HELD_BY_ANOTHER, HOLD_AGAIN, Handler, Held, deadline, lock};
use crate::{Payment, Reason, Status, reason::*};
use chase_sets_stripe::payments::{self, Outcome};

/// Records what Stripe said of the payment `id` at `at`, against the payment as it stands
/// now: somebody else can have recorded it since Stripe was asked. A reason says why it
/// still waits, or why a person has to look at it.
pub(super) async fn apply(
    handler: &mut Handler<'_>,
    id: &str,
    seen: &payments::Payment,
    at: &str,
) -> Result<Option<Reason>, Error> {
    lock(handler, &format!("payment:{id}")).await?;
    let mut held = match Held::read(handler, id).await? {
        Ok(Some(held)) => held,
        Ok(None) => return Ok(Some(NOT_CREATED)),
        Err(reason) => return Ok(Some(reason)),
    };
    if held.payment.nothing_left(seen) {
        return Ok(None);
    }
    let mismatch = held.payment.mismatch(seen);
    if let Some(reason) = mismatch.or_else(|| held.payment.capture_mismatch(seen)) {
        return Ok(Some(reason));
    }
    if matches!(seen.outcome, Outcome::Pending | Outcome::Unknown) {
        return Ok(held.payment.record(seen, at).unwrap_or_else(Some));
    }
    lock(handler, &format!("account:{}", held.payment.buyer())).await?;
    let again = seen.outcome == Outcome::Captured && held.payment.status == Status::Failed;
    if again && let Err(reason) = holds_alone(handler, &held.payment).await? {
        return Ok(Some(reason));
    }
    if let Err(refused) = held.payment.record(seen, at) {
        return Ok(Some(refused));
    }
    if again {
        let hold = handler.prepare(HOLD_AGAIN).await?;
        handler.execute(&hold, &[&id, &at]).await?;
    }
    held.record(handler).await?;
    match seen.outcome {
        Outcome::Failed => held.free(handler, "failed", at).await?,
        Outcome::Cancelled => held.free(handler, "released", at).await?,
        _ => {}
    }
    Ok(None)
}

/// Whether no other payment can collect for the orders of a payment that failed, so that it
/// can be recorded as captured (`holdOrdersAgain`): an order takes one captured payment, and
/// its buyer can have begun another since.
async fn holds_alone(
    handler: &Handler<'_>,
    payment: &Payment,
) -> Result<Result<(), Reason>, Error> {
    let list = handler.prepare(deadline::LIST).await?;
    for order in payment.orders() {
        let rows = handler.query(&list, &[&order, &payment.buyer()]).await?;
        for row in &rows {
            let id: String = row.try_get(0).map_err(|_| Error::State)?;
            if id == payment.id() {
                continue;
            }
            let ended =
                |held: &Held| matches!(held.payment.status, Status::Failed | Status::Cancelled);
            match Held::read(handler, &id).await? {
                Ok(held) if held.as_ref().is_some_and(ended) => {}
                Ok(_) => return Ok(Err(PAID_OTHERWISE)),
                Err(reason) => return Ok(Err(reason)),
            }
        }
    }
    // One that began since then has reserved the orders.
    let another = handler.prepare(HELD_BY_ANOTHER).await?;
    let another = handler.query(&another, &[&payment.id()]).await?;
    Ok(if another.is_empty() {
        Ok(())
    } else {
        Err(PAID_OTHERWISE)
    })
}
