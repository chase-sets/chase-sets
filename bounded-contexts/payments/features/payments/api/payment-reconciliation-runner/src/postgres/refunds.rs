//! The refunds that Stripe is asked for, and those nobody has seen the end of
//! (`submitRefundEffectOperation`, `submitWebhookProviderOperation`,
//! `unconfirmedRefundAttention`).
use super::{
    Error, Fault, Handler, Held, PAYMENTS, Reach, TIME_SPENT, Tally, Write,
    creations::clock,
    now,
    operations::{Left, NO_TARGET, Operation},
};
use crate::{
    Reason,
    reason::{EFFECT, NO_REFUND, OTHER_REFUND, reason},
    refund::{self, Refund, Standing, Unmade, Wanted},
};
use chase_sets_settlement_fulfillment_source_runner::wallet::signed_cents;
use chase_sets_stripe::refunds::{Made, NewRefund, Refusal, Status};
use serde_json::{Value, json};

/// The same statement for each table of effects that reserve a refund. A refund belongs to
/// one effect at most.
macro_rules! effects {
    ($before:literal, $after:literal) => {
        [
            concat!(
                $before,
                "payments_order_cancellation_refund_effects",
                $after
            ),
            concat!($before, "payments_support_refund_effects", $after),
        ]
    };
}

/// `recordRefundEffectSubmitted`.
pub(crate) const SUBMITTED: [&str; 2] = effects!(
    "UPDATE ",
    "
     SET requested_amount = $3::text::numeric,
         status = 'refund-requested',
         failure_message = NULL,
         updated_at = $4::text::timestamptz
     WHERE order_id = $1
       AND refund_id = $2
       AND status = 'processing'"
);
/// `recordRefundEffectAttemptFailed`.
pub(crate) const ATTEMPTED: [&str; 2] = effects!(
    "UPDATE ",
    "
     SET attempts = attempts + 1,
         failure_message = $3,
         updated_at = $4::text::timestamptz
     WHERE order_id = $1
       AND refund_id = $2
       AND status = 'processing'"
);
/// `parkRefundEffect`.
pub(crate) const PARKED: [&str; 2] = effects!(
    "UPDATE ",
    "
     SET status = 'manual-review',
         failure_message = $3,
         updated_at = $4::text::timestamptz
     WHERE order_id = $1
       AND refund_id = $2
       AND status = 'processing'"
);
/// The two statements of `deferWebhookProviderOperationRetry`.
pub(crate) const DEFER: &str = "UPDATE payments_work_claims
     SET claim_expires_at = now() + LEAST(
           interval '60 minutes',
           interval '5 minutes' * power(2, LEAST(GREATEST(attempts, 1), 8) - 1)
         ),
         last_error = $2,
         updated_at = now()
     WHERE work_kind = 'payment-webhook-effect'
       AND entity_id = $1";
pub(crate) const PUT_BACK: &str = "UPDATE payments_provider_operations
     SET updated_at = now()
     WHERE operation_key = $1
       AND status = 'pending'";

/// `listParkedRefundEffectOperations`.
pub(crate) const LIST_PARKED: &str =
    "SELECT operation_key, payment_id, error_message, count(*) OVER () AS total
     FROM payments_provider_operations
     WHERE status = 'failed'
       AND operation_kind = 'refund-effect'
     ORDER BY updated_at ASC, operation_key ASC
     LIMIT 100";
/// `listOverdueWaitingRefundEffects`. A bank may take months to decide a dispute.
pub(crate) const LIST_WAITING: [&str; 2] = effects!(
    "SELECT order_id, payment_id,
            waiting_events->0->>'reason' AS reason,
            waiting_events->0->>'since' AS since,
            count(*) OVER () AS total
     FROM ",
    "
     WHERE waiting_events IS NOT NULL
       AND waiting_events->0->>'awaits' IS DISTINCT FROM 'dispute-outcome'
       AND waiting_events->0->>'since' <= to_char(
         (now() - interval '10 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
     ORDER BY waiting_events->0->>'since' ASC, order_id ASC
     LIMIT 50"
);
/// `listUnconfirmedRefundEffectOperations`, and whether each has waited for a day.
pub(crate) const LIST_UNCONFIRMED: &str = "SELECT operation.operation_key,
            refund.refund_id,
            refund.payment_id,
            refund.amount::text AS amount,
            refund.currency_code,
            payment.processor_payment_reference,
            operation.completed_at <= now() - interval '24 hours',
            count(*) OVER () AS total
     FROM payments_provider_operations operation
     JOIN payments_refund_pages refund
       ON operation.operation_key = 'payments:refund:' || refund.refund_id
     LEFT JOIN payments_payment_pages payment
       ON payment.payment_id = refund.payment_id
     WHERE operation.operation_kind = 'refund-effect'
       AND operation.status = 'succeeded'
       AND operation.completed_at <= now() - interval '1 hour'
       AND refund.status = 'requested'
     ORDER BY operation.updated_at ASC, operation.operation_key ASC
     LIMIT 10";
/// `markRefundEffectOperationChecked`.
pub(crate) const CHECKED: &str = "UPDATE payments_provider_operations
     SET updated_at = now()
     WHERE operation_key = $1
       AND operation_kind = 'refund-effect'
       AND status = 'succeeded'";

const TOO_LATE: &str = "Refund submission is unresolved beyond the safe provider retry window.";
const WINDOW_OVER: Reason = reason("refund-window-over", EFFECT);
const REFUSED: Reason = reason("refund-refused", EFFECT);
const CONFLICTING: Reason = reason("refund-key-conflict", EFFECT);
const UNDONE: Reason = reason("refund-undone", EFFECT);

/// What the refund's part of a payment is, as the payment's own facts have it. None for one
/// that has recorded nothing of it.
type Part = Result<Option<i64>, Reason>;

async fn part(handler: &Handler<'_>, payment: &str, id: &str) -> Result<Part, Error> {
    let held = Held::read(handler, payment).await?;
    Ok(held.map(|held| held.and_then(|held| held.payment.refund_part(id))))
}

/// A refund that an operation has Stripe make, and what for.
struct Asked<'a> {
    id: &'a str,
    payment: &'a str,
    refund: Refund,
    part: Part,
}

impl Operation {
    async fn asked(&self, reach: &mut Reach<'_, '_>) -> Result<Asked<'_>, Fault> {
        let id = self.key.strip_prefix("payments:refund:");
        let (Some(id), Some(payment)) = (id, self.payment.as_deref()) else {
            return Err(Fault::Left(OTHER_REFUND));
        };
        let read = async |handler: &mut Handler<'_>| {
            let history = handler.target_stream(&refund::stream(id)).await?;
            Ok(match refund::read(&history, id, payment) {
                Ok(refund) => Ok((refund, part(handler, payment, id).await?)),
                Err(reason) => Err(reason),
            })
        };
        let (refund, part) = reach.on(read).await?;
        Ok(Asked {
            id,
            payment,
            refund,
            part,
        })
    }

    /// Asks Stripe for what the refund takes back of its payment `target`. The same key goes
    /// with it every time, so Stripe makes one refund at most.
    async fn send(
        &self,
        reach: &Reach<'_, '_>,
        target: &str,
        asked: &Asked<'_>,
        wanted: &Wanted<'_>,
        reason: &str,
    ) -> Result<Result<Made, Unmade>, Fault> {
        let amount = asked.part.map_err(Fault::Left)?.unwrap_or(wanted.cents);
        if amount <= 0 {
            return Ok(Err(Unmade::default()));
        }
        let intent = if target.starts_with("cs_") {
            let intent = reach.order(async |stripe| stripe.intent_of(target).await);
            match intent.await? {
                Ok(Some(intent)) => intent,
                Ok(None) => return Ok(Err(Unmade::default())),
                Err(error) => return Ok(Err(error.into())),
            }
        } else {
            target.to_owned()
        };
        let orders = wanted.orders.join(",");
        let new = NewRefund {
            intent: &intent,
            payment_id: asked.payment,
            refund_id: asked.id,
            order_ids: &orders,
            amount,
            reason,
            purpose: None,
            idempotency_key: &self.idempotency_key,
        };
        let answer = reach.order(async |stripe| stripe.refund(&new).await);
        Ok(answer.await?.map_err(Unmade::from))
    }

    /// Asks for the refund of a payment that Stripe warned was a fraud.
    pub(super) async fn refund(&self, reach: &mut Reach<'_, '_>) -> Result<Left, Fault> {
        let target = self.target.as_deref().ok_or(Fault::Left(NO_TARGET))?;
        let asked = self.asked(reach).await?;
        if let (Standing::Issued, Some(reference)) =
            (asked.refund.standing, asked.refund.reference())
        {
            self.succeed(reach, reference).await?;
            return Ok(Left::over(None));
        }
        if asked.refund.standing != Standing::Requested {
            return Err(Fault::Left(NO_REFUND));
        }
        let wanted = asked.refund.wanted().map_err(Fault::Left)?;
        if clock() - self.created_ms >= refund::WINDOW_MS {
            self.fail(reach, TOO_LATE).await?;
            return Ok(Left::parked(WINDOW_OVER, TOO_LATE.to_owned()));
        }
        let sent = self.send(reach, target, &asked, &wanted, wanted.reason);
        let made = sent
            .await?
            .map_err(|unmade| Fault::Left(reason(unmade.code(), EFFECT)))?;
        self.succeed(reach, &made.reference).await?;
        Ok(Left::over(None))
    }

    /// Asks for a refund that an order's cancellation or a support case reserved, or parks it
    /// for an operator when asking again is of no use or not safe.
    pub(super) async fn effect(&self, reach: &mut Reach<'_, '_>) -> Result<Left, Fault> {
        let target = self.target.as_deref().ok_or(Fault::Left(NO_TARGET))?;
        let asked = self.asked(reach).await?;
        let wanted = asked.refund.wanted().map_err(Fault::Left)?;
        match asked.refund.standing {
            Standing::Issued => {
                let reference = asked.refund.reference().unwrap_or(target);
                return self.submitted(reach, asked.id, &wanted, reference).await;
            }
            // It is sent again only under the key an operator resumed it with.
            Standing::Failed if self.idempotency_key == self.key => {
                let words = refund::refused(asked.id, asked.refund.failure());
                return self.park(reach, &asked, &wanted, REFUSED, words).await;
            }
            _ => {}
        }
        let keyed = refund::keyed_ms(&self.key, &self.idempotency_key, self.created_ms);
        if clock().saturating_sub(keyed) >= refund::WINDOW_MS {
            let words = refund::unresolved(asked.id);
            return self.park(reach, &asked, &wanted, WINDOW_OVER, words).await;
        }
        let reason = refund::told_reason(wanted.reason);
        let sent = self.send(reach, target, &asked, &wanted, &reason);
        let made = match sent.await? {
            Err(unmade) => return self.miss(reach, &asked, &wanted, &unmade).await,
            Ok(made) => made,
        };
        // It did not reach the buyer, and is not sent again until an operator resumes it.
        let outcome = match made.status {
            Status::Failed => "failed",
            Status::Cancelled => "cancelled",
            _ => {
                let reference = &made.reference;
                return self.submitted(reach, asked.id, &wanted, reference).await;
            }
        };
        let code = refund::machine_code(made.failure_reason.as_deref());
        let words = refund::undone(asked.id, outcome, code);
        let at = now()?;
        let keep = async |handler: &mut Handler<'_>| {
            if let Err(reason) = fail(handler, &asked, [&made.word, &words, &at], code).await? {
                return Ok(Err(reason));
            }
            self.set_aside(handler, &asked, &wanted, &words, &at)
                .await
                .map(Ok)
        };
        reach.keep(keep).await?;
        Ok(Left::parked(UNDONE, words))
    }

    /// Marks the effect as handed to Stripe, for the whole amount, and ends the operation.
    async fn submitted(
        &self,
        reach: &mut Reach<'_, '_>,
        id: &str,
        wanted: &Wanted<'_>,
        reference: &str,
    ) -> Result<Left, Fault> {
        let at = now()?;
        let submitted = async |handler: &mut Handler<'_>| {
            on_effect(handler, SUBMITTED, wanted, id, wanted.amount, &at).await?;
            self.close(handler, reference, &at).await.map(Ok)
        };
        reach.keep(submitted).await?;
        Ok(Left::over(None))
    }

    async fn park(
        &self,
        reach: &mut Reach<'_, '_>,
        asked: &Asked<'_>,
        wanted: &Wanted<'_>,
        why: Reason,
        words: String,
    ) -> Result<Left, Fault> {
        let at = now()?;
        let park = async |handler: &mut Handler<'_>| {
            self.set_aside(handler, asked, wanted, &words, &at)
                .await
                .map(Ok)
        };
        reach.on(park).await?;
        Ok(Left::parked(why, words))
    }

    async fn set_aside(
        &self,
        handler: &Handler<'_>,
        asked: &Asked<'_>,
        wanted: &Wanted<'_>,
        words: &str,
        at: &str,
    ) -> Result<(), Error> {
        on_effect(handler, PARKED, wanted, asked.id, words, at).await?;
        self.end(handler, words, at).await
    }

    /// Records a request that did not end in a refund. Only a refusal for good, or a key that
    /// Stripe holds for another request, ends the operation: after any other the refund may
    /// have been made, so it is asked for again later.
    async fn miss(
        &self,
        reach: &mut Reach<'_, '_>,
        asked: &Asked<'_>,
        wanted: &Wanted<'_>,
        unmade: &Unmade,
    ) -> Result<Left, Fault> {
        let (id, message, at) = (asked.id, unmade.message(), now()?);
        let parked = match unmade.refusal {
            Some(Refusal::KeyConflict) => Some((CONFLICTING, refund::conflicting(id))),
            Some(Refusal::Final) => Some((REFUSED, refund::refused(id, Some(&message)))),
            _ => None,
        };
        let miss = async |handler: &mut Handler<'_>| {
            on_effect(handler, ATTEMPTED, wanted, id, &message, &at).await?;
            let Some((_, words)) = &parked else {
                let defer = handler.prepare(DEFER).await?;
                handler.execute(&defer, &[&self.key, &message]).await?;
                let put_back = handler.prepare(PUT_BACK).await?;
                return handler
                    .execute(&put_back, &[&self.key])
                    .await
                    .map(|_| Ok(()));
            };
            if unmade.refusal == Some(Refusal::Final) {
                let code = unmade.processor.as_deref();
                if let Err(reason) = fail(handler, asked, ["failed", &message, &at], code).await? {
                    return Ok(Err(reason));
                }
            }
            self.set_aside(handler, asked, wanted, words, &at)
                .await
                .map(Ok)
        };
        reach.keep(miss).await?;
        match parked {
            Some((why, words)) => Ok(Left::parked(why, words)),
            None => Err(Fault::Left(reason(unmade.code(), EFFECT))),
        }
    }
}

/// Runs a statement on whichever effect waits for the refund `id`.
async fn on_effect(
    handler: &Handler<'_>,
    statements: [&'static str; 2],
    wanted: &Wanted<'_>,
    id: &str,
    value: &str,
    at: &str,
) -> Result<(), Error> {
    let order = wanted.orders.first().ok_or(Error::State)?;
    for statement in statements {
        let statement = handler.prepare(statement).await?;
        handler
            .execute(&statement, &[order, &id, &value, &at])
            .await?;
    }
    Ok(())
}

/// Records the refund as failed, as it stands by now: in Stripe's word, with a message, at a
/// time, and with Stripe's own code.
async fn fail(
    handler: &mut Handler<'_>,
    asked: &Asked<'_>,
    [word, message, at]: [&str; 3],
    code: Option<&str>,
) -> Result<Result<(), Reason>, Error> {
    let stream = refund::stream(asked.id);
    let history = handler.target_stream(&stream).await?;
    let failed = refund::read(&history, asked.id, asked.payment)
        .and_then(|refund| refund.fail(word, code, message, at));
    let events = match failed {
        Ok(event) => event.into_iter().collect(),
        Err(reason) => return Ok(Err(reason)),
    };
    let write = Write {
        stream,
        length: history.len(),
        events,
    };
    handler.append_as_system(vec![write]).await.map(|_| Ok(()))
}

/// Tells an operator of every refund that needs one, or whose end nobody recorded. `reported`
/// names the operations this pass has already told of.
pub(super) async fn report(
    reach: &mut Reach<'_, '_>,
    reported: &[String],
    tally: &mut Tally,
) -> Result<(), Error> {
    let listed = async |handler: &mut Handler<'_>| {
        let mut told = parked(handler, reported).await?;
        told.extend(waiting(handler).await?);
        Ok(told)
    };
    let listed = reach.steps.on(PAYMENTS, listed).await?;
    tally.attention.extend(listed);
    unconfirmed(reach, tally).await
}

/// How many rows a capped list left out, by the total that each of its rows has.
macro_rules! left_out {
    ($rows:expr) => {{
        let total = $rows.first().map(|row| row.try_get("total"));
        let total: Option<i64> = total.transpose().map_err(|_| Error::State)?;
        total.map_or(0, |total| total - $rows.len() as i64)
    }};
}

async fn parked(handler: &Handler<'_>, reported: &[String]) -> Result<Vec<Value>, Error> {
    let list = handler.prepare(LIST_PARKED).await?;
    let rows = handler.query(&list, &[]).await?;
    let mut told = Vec::new();
    for row in &rows {
        let of = |at| row.try_get::<_, Option<&str>>(at).map_err(|_| Error::State);
        let key = of(0)?.ok_or(Error::State)?;
        if reported.iter().any(|reported| reported == key) {
            continue;
        }
        told.push(json!({
            "kind": "provider-operation",
            "payment_id": of(1)?,
            "operation_key": key,
            "reason": of(2)?.unwrap_or("Refund is parked until an operator resumes it."),
        }));
    }
    let more = left_out!(rows);
    if more > 0 {
        let (refunds, are) = match more {
            1 => ("refund is", "is"),
            _ => ("refunds are", "are"),
        };
        told.push(json!({
            "kind": "provider-operation",
            "payment_id": null,
            "operation_key": null,
            "reason": format!("{more} more parked {refunds} waiting for an operator and {are} not listed here."),
        }));
    }
    Ok(told)
}

/// The refunds nobody has decided on yet, because what that needs to read is behind.
async fn waiting(handler: &Handler<'_>) -> Result<Vec<Value>, Error> {
    let mut told = Vec::new();
    let mut more = 0;
    for list in LIST_WAITING {
        let list = handler.prepare(list).await?;
        let rows = handler.query(&list, &[]).await?;
        more += left_out!(rows);
        for row in &rows {
            let of = |at| row.try_get::<_, Option<&str>>(at).map_err(|_| Error::State);
            let (order, since) = (of(0)?.ok_or(Error::State)?, of(3)?);
            let since = since.unwrap_or("an unknown time");
            let why = of(2)?.unwrap_or("no reason was recorded.");
            told.push(json!({
                "kind": "refund-effect",
                "order_id": order,
                "payment_id": of(1)?,
                "reason": format!("The refund decision for order {order} has been waiting since {since}: {why}"),
            }));
        }
    }
    if more > 0 {
        let (decisions, are) = match more {
            1 => ("decision is", "is"),
            _ => ("decisions are", "are"),
        };
        told.push(json!({
            "kind": "refund-effect",
            "order_id": null,
            "payment_id": null,
            "reason": format!("{more} more refund {decisions} waiting on a read model and {are} not listed here."),
        }));
    }
    Ok(told)
}

/// A refund that was handed to Stripe an hour ago or more, and is not recorded as issued.
struct Unconfirmed {
    key: String,
    id: String,
    payment: String,
    /// All of it, wallet credit included.
    amount: String,
    currency: String,
    /// What Stripe calls the payment.
    target: Option<String>,
    /// Whether that was a day ago or more.
    long: bool,
}

/// Asks Stripe about such refunds. Its report of one normally records it, and nothing is
/// recorded by this but that it was asked.
async fn unconfirmed(reach: &mut Reach<'_, '_>, tally: &mut Tally) -> Result<(), Error> {
    let list = async |handler: &mut Handler<'_>| {
        let list = handler.prepare(LIST_UNCONFIRMED).await?;
        let rows = handler.query(&list, &[]).await?;
        let due = rows.iter().map(|row| {
            let of = |at| row.try_get::<_, String>(at).map_err(|_| Error::State);
            Ok(Unconfirmed {
                key: of(0)?,
                id: of(1)?,
                payment: of(2)?,
                amount: of(3)?,
                currency: of(4)?,
                target: row.try_get(5).map_err(|_| Error::State)?,
                long: row.try_get(6).map_err(|_| Error::State)?,
            })
        });
        let due: Result<Vec<Unconfirmed>, Error> = due.collect();
        Ok((due?, left_out!(rows)))
    };
    let (due, mut more) = reach.steps.on(PAYMENTS, list).await?;
    for (at, refund) in due.iter().enumerate() {
        match refund.look_up(reach).await {
            Ok(None) => {}
            Ok(Some(reason)) => tally.attention.push(json!({
                "kind": "provider-operation",
                "payment_id": refund.payment,
                "operation_key": refund.key,
                "reason": reason,
            })),
            Err(Fault::Left(reason)) if reason.code == TIME_SPENT.code => {
                more += (due.len() - at) as i64;
                break;
            }
            Err(Fault::Left(reason)) => tally.attention.push(json!({
                "kind": "provider-operation",
                "payment_id": refund.payment,
                "operation_key": refund.key,
                "reason": reason.words,
            })),
            Err(Fault::Ends(error)) => return Err(error),
        }
    }
    if more > 0 {
        let (refunds, are, were) = match more {
            1 => ("refund", "is", "was"),
            _ => ("refunds", "are", "were"),
        };
        tally.attention.push(json!({
            "kind": "provider-operation",
            "reason": format!("{more} more {refunds} handed to the payment processor {are} not recorded as issued and {were} not checked in this pass."),
        }));
    }
    Ok(())
}

impl Unconfirmed {
    /// What an operator has to know of it, if anything.
    async fn look_up(&self, reach: &mut Reach<'_, '_>) -> Result<Option<String>, Fault> {
        let held = match self.held(reach).await {
            Err(Fault::Left(reason)) if reason.code != TIME_SPENT.code => None,
            held => held?,
        };
        let checked = async |handler: &mut Handler<'_>| {
            let checked = handler.prepare(CHECKED).await?;
            handler.execute(&checked, &[&self.key]).await?;
            part(handler, &self.payment, &self.id).await.map(Ok)
        };
        let part = reach.on(checked).await?.map_err(Fault::Left)?;
        let id = &self.id;
        let unanswered = |why| {
            Ok(self.long.then(|| format!(
                "Refund {id} was handed to the payment processor more than a day ago and is not recorded as issued. {why}; look it up there."
            )))
        };
        let refund = match held {
            None => return unanswered("The processor could not be asked about it"),
            // In another currency, or in none that can be read, it does not answer for this one.
            Some(Some(refund)) if refund.currency.as_deref() != Some(&*self.currency) => {
                return unanswered("The processor does not list it in the currency recorded here");
            }
            Some(refund) => refund,
        };
        Ok(match refund {
            None => Some(format!(
                "Refund {id} was handed to the payment processor, which no longer holds it, so it did not reach the buyer. It needs manual review."
            )),
            Some(refund) if Some(refund.amount) != part.or_else(|| signed_cents(&self.amount)) => {
                Some(format!(
                    "The payment processor holds refund {id} for an amount other than the one recorded here. It needs manual review."
                ))
            }
            Some(refund) if refund.status == Status::Succeeded => Some(format!(
                "Refund {id} is completed at the payment processor and is not recorded as issued here, because the processor's report of it has not been applied. Escalate to the Payments owner."
            )),
            Some(_) => None,
        })
    }

    /// The refund as Stripe holds it, if it holds one. None when it could not be asked.
    async fn held(
        &self,
        reach: &Reach<'_, '_>,
    ) -> Result<Option<Option<chase_sets_stripe::refunds::Refund>>, Fault> {
        let Some(target) = self.target.as_deref().filter(|target| !target.is_empty()) else {
            return Ok(None);
        };
        let intent = if target.starts_with("cs_") {
            let intent = reach.ask(async |stripe| stripe.intent_of(target).await);
            let Some(intent) = intent.await? else {
                return Ok(None);
            };
            intent
        } else {
            target.to_owned()
        };
        let (payment, id) = (&self.payment, &self.id);
        let held = reach.ask(async |stripe| stripe.held_refund(payment, id, &intent).await);
        held.await.map(Some)
    }
}
