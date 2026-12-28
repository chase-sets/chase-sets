//! Payments whose buyer has not finished, and those that failed, by what Stripe says of
//! them now (`listPaymentsNeedingReconciliation`, `applyProviderPaymentResult`).
use super::{
    Error, Fault, HELD_BY_ANOTHER, HOLD_AGAIN, Handler, Held, LOOKUP, PAYING, PAYMENTS, Reach,
    Tally, deadline, lock, now,
};
use crate::{Payment, Reason, Status, reason::*};
use chase_sets_stripe::payments::{self, Outcome};
use serde_json::{Value, json};

/// Three pending ones to each failed one, and of each the one that was looked at longest
/// ago. A failed one stays due, and so keeps none waiting.
pub(crate) const LIST: &str = "SELECT payment_id FROM (
       SELECT page.payment_id, page.status, row_number() OVER (
           PARTITION BY page.status ORDER BY claim.updated_at NULLS FIRST, page.updated_at, page.payment_id
         ) AS turn
       FROM payments_payment_pages AS page
       LEFT JOIN payments_work_claims AS claim ON claim.work_kind = 'payment-reconciliation'
         AND claim.entity_id = page.payment_id
       WHERE ((page.status = 'pending-confirmation' AND page.updated_at < now() - interval '15 minutes')
           OR (page.status = 'failed' AND page.processor_payment_kind <> 'balance-credit'))
         AND (claim.entity_id IS NULL OR claim.claim_expires_at <= now() OR claim.owner_id = $1)
     ) AS due
     ORDER BY CASE status WHEN 'failed' THEN turn * 3 ELSE turn END, status DESC, payment_id LIMIT 100";
/// The claim of one that is still due.
pub(crate) const CLAIM: &str = "INSERT INTO payments_work_claims (
       work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at
     )
     SELECT 'payment-reconciliation', payment_id, $2, now() + interval '120 seconds', 1, now()
     FROM payments_payment_pages
     WHERE payment_id = $1
       AND ((status = 'pending-confirmation' AND updated_at < now() - interval '15 minutes')
         OR (status = 'failed' AND processor_payment_kind <> 'balance-credit'))
     ON CONFLICT (work_kind, entity_id) DO UPDATE SET
       owner_id = EXCLUDED.owner_id,
       claim_expires_at = EXCLUDED.claim_expires_at,
       attempts = payments_work_claims.attempts + 1,
       updated_at = EXCLUDED.updated_at
     WHERE payments_work_claims.claim_expires_at <= now()
        OR payments_work_claims.owner_id = EXCLUDED.owner_id";

/// Wallet credit pays for all of it, so Stripe has nothing to say of it.
const BY_CREDIT: Reason = reason("credit-payment-pending", LOOKUP);
const NO_RESULT: Reason = reason(
    "no-result",
    "Provider payment lookup returned no support-safe result.",
);

pub(super) async fn settle(
    reach: &mut Reach<'_, '_>,
    owner: &str,
    tally: &mut Tally,
) -> Result<(), Error> {
    let list = async |handler: &mut Handler<'_>| {
        let list = handler.prepare(LIST).await?;
        let rows = handler.query(&list, &[&owner]).await?;
        rows.iter()
            .map(|row| row.try_get(0).map_err(|_| Error::State))
            .collect::<Result<Vec<String>, Error>>()
    };
    let due = reach.steps.on(PAYMENTS, list).await?;
    tally.due += due.len() as u64;
    for (started, id) in due.iter().enumerate() {
        if !reach.starts(started, PAYING) {
            break;
        }
        let claim = async |handler: &mut Handler<'_>| {
            let claim = handler.prepare(CLAIM).await?;
            handler.execute(&claim, &[&id, &owner]).await
        };
        // It is another's by now, or no longer due.
        if reach.steps.on(PAYMENTS, claim).await? == 0 {
            continue;
        }
        tally.payments.push(id.clone());
        let mut told = json!({ "kind": "payment", "payment_id": id });
        match reconcile(reach, id, &mut told).await {
            Ok(applied) => {
                tally.repaired += u64::from(applied.repaired);
                match applied.left {
                    None => tally.done(applied.repaired),
                    Some(reason) => tally.tell(id, told, reason),
                }
            }
            Err(Fault::Left(reason)) => tally.tell(id, told, reason),
            Err(Fault::Ends(error)) => return Err(error),
        }
    }
    Ok(())
}

/// `told` learns what the payment is at Stripe, and how it stands there.
async fn reconcile(
    reach: &mut Reach<'_, '_>,
    id: &str,
    told: &mut Value,
) -> Result<Applied, Fault> {
    let read = async |handler: &mut Handler<'_>| Held::read(handler, id).await;
    let held = reach.on(read).await?.ok_or(Fault::Left(NOT_CREATED))?;
    let payment = held.payment;
    // It is still being created, which is not this part's to find out.
    let Some(reference) = payment.reference() else {
        return Ok(Applied::default());
    };
    told["processor_payment_reference"] = reference.into();
    if payment.by_credit() {
        let left = (payment.status == Status::PendingConfirmation).then_some(BY_CREDIT);
        return Ok(Applied {
            left,
            ..Applied::default()
        });
    }
    let seen = reach.ask(async |stripe| stripe.standing(reference).await);
    let seen = seen.await?.ok_or(Fault::Left(NO_RESULT))?;
    told["provider_status"] = seen.status.as_str().into();
    let at = now()?;
    let record = async |handler: &mut Handler<'_>| apply(handler, id, &seen, &at).await.map(Ok);
    reach.on(record).await
}

/// What came of recording how a payment stands.
#[derive(Default)]
pub(super) struct Applied {
    /// Whether anything was recorded.
    pub repaired: bool,
    /// Whether what Stripe said is of another payment, or a capture that is not this one's.
    pub other: bool,
    /// Why an operator has to look at it, or that it still waits.
    pub left: Option<Reason>,
}

/// Records what Stripe said of the payment `id` at `at`, against the payment as it stands
/// now: somebody else can have recorded it since Stripe was asked.
pub(super) async fn apply(
    handler: &mut Handler<'_>,
    id: &str,
    seen: &payments::Payment,
    at: &str,
) -> Result<Applied, Error> {
    let left = |reason| Applied {
        left: Some(reason),
        ..Applied::default()
    };
    lock(handler, &format!("payment:{id}")).await?;
    let mut held = match Held::read(handler, id).await? {
        Ok(Some(held)) => held,
        Ok(None) => return Ok(left(NOT_CREATED)),
        Err(reason) => return Ok(left(reason)),
    };
    if held.payment.nothing_left(seen) {
        return Ok(Applied::default());
    }
    let mismatch = held.payment.mismatch(seen);
    if let Some(reason) = mismatch.or_else(|| held.payment.capture_mismatch(seen)) {
        return Ok(Applied {
            other: true,
            ..left(reason)
        });
    }
    if matches!(seen.outcome, Outcome::Pending | Outcome::Unknown) {
        return Ok(match held.payment.record(seen, at) {
            Ok(None) => Applied::default(),
            Ok(Some(reason)) | Err(reason) => left(reason),
        });
    }
    lock(handler, &format!("account:{}", held.payment.buyer())).await?;
    let again = seen.outcome == Outcome::Captured && held.payment.status == Status::Failed;
    if again && let Err(reason) = holds_alone(handler, &held.payment).await? {
        return Ok(left(reason));
    }
    if let Err(refused) = held.payment.record(seen, at) {
        return Ok(left(refused));
    }
    if again {
        let hold = handler.prepare(HOLD_AGAIN).await?;
        handler.execute(&hold, &[&id, &at]).await?;
    }
    let repaired = held.record(handler).await?;
    match seen.outcome {
        Outcome::Failed => held.free(handler, "failed", at).await?,
        Outcome::Cancelled => held.free(handler, "released", at).await?,
        _ => {}
    }
    Ok(Applied {
        repaired,
        ..Applied::default()
    })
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
