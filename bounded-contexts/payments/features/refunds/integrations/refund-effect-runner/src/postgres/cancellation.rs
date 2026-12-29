//! The refund of a cancelled order, decided on its cancellation or on the capture of its
//! payment, whichever comes second.
use super::{
    Captured, Error, Group, Halt, Input, captured_payment,
    delivery::{self, Target, Told},
    first, input, inputs, order_behind,
    reserve::{Ask, Outcome, reserve},
    run, stopped, with,
};
use crate::{
    CANCELLED, CAPTURED, Data, Statement, Stop, amounts, cancelled_refund, cents, data, money,
    text, texts,
};
use chase_sets_projection_runner::{
    Fact, js,
    postgres::{
        Handler,
        append::{Context, now},
    },
};
use std::collections::HashSet;

/// `ordersWithCancellationEffect`.
const DECIDED: &str = "SELECT order_id
     FROM payments_order_cancellation_refund_effects
     WHERE order_id = ANY($1::text[])";
/// `claimCancellationRefundEffect`.
const CLAIM: &str = "INSERT INTO payments_order_cancellation_refund_effects (
       order_id, payment_id, refund_id, requested_amount, status, failure_message, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (order_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         refund_id = COALESCE(payments_order_cancellation_refund_effects.refund_id, EXCLUDED.refund_id),
         requested_amount = EXCLUDED.requested_amount,
         status = EXCLUDED.status,
         failure_message = EXCLUDED.failure_message,
         updated_at = EXCLUDED.updated_at
     WHERE (payments_order_cancellation_refund_effects.status IN ('skipped', 'failed')
            AND EXCLUDED.status = 'processing')
        OR payments_order_cancellation_refund_effects.status = 'awaiting-source'
     RETURNING order_id, refund_id";
const SKIPPED: &str = "UPDATE payments_order_cancellation_refund_effects
     SET status = 'skipped',
         failure_message = $2,
         updated_at = $3
     WHERE order_id = $1
       AND status = 'processing'";
const PARKED: &str = "UPDATE payments_order_cancellation_refund_effects
     SET status = 'manual-review',
         refund_id = $2,
         requested_amount = $3,
         failure_message = $4,
         updated_at = $5
     WHERE order_id = $1
       AND status = 'processing'";
const RESERVED: &str = "UPDATE payments_order_cancellation_refund_effects
     SET refund_id = $2,
         requested_amount = $3,
         updated_at = $4
     WHERE order_id = $1
       AND status = 'processing'";
const REQUESTED: &str = "UPDATE payments_order_cancellation_refund_effects
     SET refund_id = $2,
         requested_amount = $3,
         status = 'refund-requested',
         failure_message = NULL,
         updated_at = $4
     WHERE order_id = $1
       AND status = 'processing'";

pub async fn cancelled(handler: &mut Handler<'_>, fact: &Fact) -> Result<(), Error> {
    let order = data(fact).and_then(|data| text(data, "orderId"));
    decide_for(handler, order.map_err(stopped)?, fact).await
}

/// A capture is decided for each order of the payment that is known to be cancelled: its
/// cancellation is read, or was decided on already, since the read can be cleared for a
/// while. An order whose cancellation is read later is refunded on that cancellation.
pub async fn captured(handler: &mut Handler<'_>, fact: &Fact) -> Result<(), Error> {
    let data = data(fact).map_err(stopped)?;
    let orders = texts(data.get("orderIds")).map_err(stopped)?;
    let mut turns = orders.clone();
    js::sort(&mut turns);
    turns.dedup();
    for order in &turns {
        delivery::in_turn(handler, Group::Cancellation, order).await?;
    }
    if orders.is_empty() {
        return Ok(());
    }
    let read = inputs(handler, &orders).await?;
    let read = read.into_iter().filter(|input| input.cancelled);
    let mut cancelled: HashSet<String> = read.map(|input| input.order).collect();
    for row in handler.rows(DECIDED, &[&orders]).await? {
        cancelled.insert(row.try_get(0).map_err(|_| Error::State)?);
    }
    for order in &orders {
        // Each once, in the payment's own order.
        if cancelled.remove(order) {
            decide_for(handler, order, fact).await?;
        }
    }
    Ok(())
}

async fn decide_for(handler: &mut Handler<'_>, order: &str, fact: &Fact) -> Result<(), Error> {
    let target = Target {
        group: Group::Cancellation,
        key: order,
        placeholder: None,
    };
    delivery::deliver(handler, target, fact).await
}

pub async fn decide(handler: &mut Handler<'_>, order: &str, told: &Told) -> Result<(), Halt> {
    let data = told.data.as_object().ok_or(Stop::Data)?;
    match &*told.kind {
        CANCELLED => of_cancellation(handler, data, &told.context).await,
        CAPTURED => of_capture(handler, order, data, &told.context).await,
        _ => Err(Error::State.into()),
    }
}

async fn of_cancellation(
    handler: &mut Handler<'_>,
    data: &Data,
    context: &Context,
) -> Result<(), Halt> {
    let (order, at) = (text(data, "orderId")?, text(data, "cancelledAt")?);
    let read = input(handler, order).await?;
    let read = read.filter(|input| input.cancelled);
    let read = read.ok_or_else(|| order_behind(order, "the cancellation"))?;
    let Some(captured) = captured_payment(handler, order, Some(&read.buyer)).await? else {
        // A capture recorded later finds the order cancelled and takes this claim over.
        let words = "Captured payment was not found for self-service cancellation.";
        return skip(handler, order, None, words, at).await;
    };
    issue(handler, &captured, &read, at, context).await
}

async fn of_capture(
    handler: &mut Handler<'_>,
    order: &str,
    data: &Data,
    context: &Context,
) -> Result<(), Halt> {
    let read = input(handler, order).await?;
    let read = read.ok_or_else(|| order_behind(order, "the creation"))?;
    let captured = Captured {
        payment: text(data, "paymentId")?.to_owned(),
        orders: texts(data.get("orderIds"))?,
        fee: text(data, "marketplaceCheckoutFeeAmount")?.to_owned(),
        caps: amounts::of_capture(data.get("orderRefundCaps"))?,
        refunded: Vec::new(),
    };
    issue(
        handler,
        &captured,
        &read,
        text(data, "capturedAt")?,
        context,
    )
    .await
}

/// `issueCancellationRefund`: the order's total and its part of the checkout fee.
async fn issue(
    handler: &mut Handler<'_>,
    captured: &Captured,
    read: &Input,
    at: &str,
    context: &Context,
) -> Result<(), Halt> {
    let order = &*read.order;
    let totals = inputs(handler, &captured.orders).await?;
    let totals: Vec<_> = totals.into_iter().map(|of| (of.order, of.total)).collect();
    let fee = cents(&captured.fee).ok_or(Stop::Poison)?;
    let amount = read.total + amounts::fee_share(order, &captured.orders, &totals, fee);
    let left = amounts::remaining(&captured.caps, &captured.refunded, order, amount)?;
    let amount = amount.min(left);
    if amount <= 0 {
        let words = "Order has no remaining refundable amount.";
        return skip(handler, order, Some(&captured.payment), words, at).await;
    }
    let claim = Statement {
        sql: CLAIM,
        values: vec![
            Some(order.to_owned()),
            Some(captured.payment.clone()),
            Some(cancelled_refund(order)?),
            Some(money(amount)?),
            Some("processing".into()),
            None,
            Some(at.to_owned()),
        ],
    };
    let claimed = first(handler, &claim).await?;
    let Some(claimed) = claimed.filter(|row| !row["refund_id"].is_null()) else {
        return Ok(());
    };
    let refund = text(&claimed, "refund_id")?;
    let reason = format!("Self-service purchase cancellation for order {order}.");
    let ask = Ask {
        refund,
        payment: &captured.payment,
        order,
        cents: amount,
        reason: &reason,
        release: None,
        capped: true,
    };
    let outcome = reserve(handler, context, &ask).await?;
    let now = now()?;
    let recorded = match &outcome {
        Outcome::NotRefundable(words) => with(SKIPPED, [order, words, &now]),
        Outcome::Parked(amount, words) => {
            with(PARKED, [order, refund, &money(*amount)?, words, &now])
        }
        // It stays in progress until Stripe has it, so a redelivery never reserves again.
        Outcome::Reserved(amount) => with(RESERVED, [order, refund, &money(*amount)?, &now]),
        Outcome::Requested(amount) => with(REQUESTED, [order, refund, &money(*amount)?, &now]),
    };
    run(handler, &recorded).await?;
    Ok(())
}

async fn skip(
    handler: &Handler<'_>,
    order: &str,
    payment: Option<&str>,
    words: &str,
    at: &str,
) -> Result<(), Halt> {
    let skipped = Statement {
        sql: CLAIM,
        values: vec![
            Some(order.to_owned()),
            payment.map(str::to_owned),
            None,
            None,
            Some("skipped".into()),
            Some(words.to_owned()),
            Some(at.to_owned()),
        ],
    };
    run(handler, &skipped).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::flat;

    #[test]
    fn the_statements_are_the_incumbent_s() {
        let source =
            include_str!("../../../ordering/order-cancellation-refund-effect-projection.ts");
        let source = flat(source);
        for sql in [DECIDED, CLAIM, SKIPPED, PARKED, RESERVED, REQUESTED] {
            assert!(source.contains(&flat(sql)), "{sql}");
        }
    }
}
