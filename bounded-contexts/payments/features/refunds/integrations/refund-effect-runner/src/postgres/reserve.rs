//! Reserves the refund a decision asks for (`prepareRefund`, and `issueRefund` without its call
//! to Stripe): the payment's hold on the amount, the request, and the operation that
//! `payments.reconciliation` submits.
use super::{Halt, first, lock, run, submission, with};
use crate::{
    Data, Event, Refusal, Stop, cents, money, optional,
    payment::{self, Completed, Payment},
    refund::{self, Refund, Standing, Terms},
    release::Release,
    text,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Error, Handler,
        append::{Context, Decided, now},
    },
};
use serde_json::{Value, json};

/// `getPaymentById`, as far as a refund reads it.
const PAGE: &str = "SELECT status, order_ids, amount::text AS amount,
       refunded_amount::text AS refunded_amount, buyer_account_id, currency_code,
       processor_name, processor_payment_reference
     FROM payments_payment_pages
     WHERE payment_id = $1";
/// `enqueueWebhookProviderOperation` of a refund that is reserved before it is sent.
const ENQUEUE: &str = "INSERT INTO payments_provider_operations (
       operation_key, provider_name, operation_kind, account_id, payment_id, idempotency_key,
       provider_object_reference, status, created_at, updated_at, creation_protocol
     ) VALUES ($1, $2, 'refund-effect', $3, $4, $1, $5, 'pending', now(), now(), 'reserve-before-send')
     ON CONFLICT (operation_key) DO NOTHING";
/// `getPaymentProviderOperationStatus`.
const OPERATION: &str = "SELECT status FROM payments_provider_operations WHERE operation_key = $1";

/// `recordPaymentReconciliationRun`: what an operator has to look at. A second one of the
/// same name adds nothing.
pub(super) const RUN: &str = "INSERT INTO payments_reconciliation_runs (
       reconciliation_run_id,
       kind,
       checked_count,
       attention_count,
       status,
       summary,
       started_at,
       completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
     ON CONFLICT (reconciliation_run_id) DO NOTHING";

/// What a refund that goes back to wallet balance alone is recorded with.
const CREDITED: &str = "balance-credit-refunded";

/// The refund a decision asks for.
pub struct Ask<'a> {
    pub refund: &'a str,
    pub payment: &'a str,
    pub order: &'a str,
    pub cents: i64,
    pub reason: &'a str,
    pub release: Option<&'a Release>,
    /// `capToRemainingRefundable`: held to what is left of the order, not refused over it.
    pub capped: bool,
}

/// `IssueRefundOutcome`, with the amount reserved, in cents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Stripe has it, or has no part in it.
    Requested(i64),
    /// It waits to be submitted.
    Reserved(i64),
    /// It waits for an operator to resume it.
    Parked(i64, String),
    NotRefundable(String),
}

/// `REFUND_PAYMENT_NOT_READY`, as `reserveRefundForEffect` puts the decision off.
fn late(words: &str) -> Halt {
    Halt::Waits(format!(
        "payments-payment-projection has not caught up with this refund: {words}"
    ))
}

fn refused(words: &str) -> Halt {
    Halt::Refused(words.to_owned())
}

/// A stream and the version a command loaded it at.
struct Loaded {
    stream: String,
    version: i64,
}

impl Loaded {
    async fn append(
        &mut self,
        handler: &mut Handler<'_>,
        context: &Context,
        (kind, payload): Event,
    ) -> Result<(), Error> {
        let event = Decided { kind, payload };
        handler
            .append(context, &self.stream, self.version, &[event])
            .await?;
        self.version += 1;
        Ok(())
    }
}

fn object(fact: &Value) -> Result<&Data, Stop> {
    fact.as_object().ok_or(Stop::Data)
}

pub async fn reserve(
    handler: &mut Handler<'_>,
    context: &Context,
    ask: &Ask<'_>,
) -> Result<Outcome, Halt> {
    lock(handler, &format!("payments:payment:{}", ask.payment)).await?;
    let page = first(handler, &with(PAGE, [ask.payment])).await?;
    let page = page.ok_or_else(|| late("Payment not found."))?;
    match text(&page, "status")? {
        "provider-pending" | "pending-confirmation" => {
            return Err(late("Payment is not captured yet."));
        }
        "captured" | "partially-refunded" | "disputed" => {}
        "refunded" if ask.capped => {}
        _ => return Err(refused("Only captured payments can be refunded.")),
    }
    let reference = optional(&page, "processor_payment_reference")?;
    let reference = reference.ok_or_else(|| refused("Payment has no processor reference."))?;
    let at = now()?;
    let order = js::trim(ask.order);
    if order.is_empty() {
        return Err(refused("Refund must reference at least one order."));
    }
    let of_page = page.get("order_ids").and_then(Value::as_array);
    if !of_page.is_some_and(|orders| orders.iter().any(|id| id.as_str() == Some(order))) {
        return Err(refused("Refund order must belong to the payment."));
    }
    let orders = [order.to_owned()];
    let terms = Terms {
        refund: ask.refund,
        payment: ask.payment,
        orders: &orders,
        currency: text(&page, "currency_code")?,
        reason: js::trim(ask.reason),
        processor: text(&page, "processor_name")?,
    };
    if terms.reason.is_empty() {
        return Err(refused("Refund reason is required."));
    }

    let stream = refund::stream(ask.refund);
    let history = handler.target_stream(&stream).await?;
    let existing = refund::fold(&history)?;
    let mut requests = Loaded {
        stream,
        version: history.last().map_or(0, |event| event.version),
    };
    if let Some(issued) = existing
        .as_ref()
        .filter(|of| of.standing == Standing::Issued)
    {
        issued.issued_for(terms)?;
        return Ok(Outcome::Requested(issued.cents));
    }
    let stream = payment::stream(ask.payment);
    let history = handler.target_stream(&stream).await?;
    let mut payment = payment::fold(&history)?.ok_or(Stop::Data)?;
    let mut paid = Loaded {
        stream,
        version: history.last().map_or(0, |event| event.version),
    };
    let amount = match &existing {
        // One that is asked for again keeps the amount it was reserved with.
        Some(refund) => refund.cents,
        None if ask.capped => {
            let left = payment.remaining(&orders, ask.refund);
            if left <= 0 {
                return Ok(Outcome::NotRefundable(nothing_left(
                    &payment.holding(&orders, ask.refund),
                )));
            }
            ask.cents.min(left)
        }
        None => {
            let read = |field| cents(text(&page, field)?).ok_or(Stop::Poison);
            if ask.cents > read("amount")? - read("refunded_amount")? {
                return Err(refused(
                    "Refund amount cannot exceed the remaining refundable payment amount.",
                ));
            }
            ask.cents
        }
    };

    let held = match payment.request(ask.refund, &orders, amount, &at) {
        // Another refund took what was left between the two reads.
        Err(Refusal::Rule(words)) if ask.capped && exhausted(&words) => {
            return Ok(Outcome::NotRefundable(words));
        }
        Err(Refusal::DisputeLost) => {
            let lost = lost(ask, order, amount, &payment, terms.currency)?;
            if let Some(summary) = lost {
                let id = ask.refund.strip_prefix("rfd_").unwrap_or(ask.refund);
                let id = format!("rec_lost_dispute_{id}");
                attention(handler, &id, "refund-after-lost-dispute", &summary, &at).await?;
            }
            return Ok(Outcome::NotRefundable(payment::DISPUTE_LOST.to_owned()));
        }
        held => held?,
    };
    if let Some(event) = held {
        payment.evolve(event.0, object(&event.1)?)?;
        paid.append(handler, context, event).await?;
    }
    let asked = refund::request(existing.as_ref(), terms, amount, ask.release, &at)?;
    let new = asked.is_some();
    let refund = match asked {
        Some(event) => {
            let refund = Refund::begun(object(&event.1)?)?;
            requests.append(handler, context, event).await?;
            refund
        }
        None => existing.ok_or(Stop::Data)?,
    };

    let split = payment.requested(ask.refund);
    let credit = split
        .filter(|held| held.credit == held.cents)
        .map(|held| held.credit);
    if let Some(credit) = credit {
        let reference = format!("balance-credit-refund:{}", ask.refund);
        if let Some(event) = refund.issue(&reference, CREDITED, credit, &at)? {
            requests.append(handler, context, event).await?;
        }
        let done = Completed {
            refund: Some(ask.refund),
            orders: &orders,
            cents: amount,
            credit,
            reference: &reference,
            status: CREDITED,
            at: &at,
        };
        if let Some(event) = payment.refund(done)? {
            paid.append(handler, context, event).await?;
        }
        return Ok(Outcome::Requested(amount));
    }

    let key = format!("payments:refund:{}", ask.refund);
    if new {
        let buyer = text(&page, "buyer_account_id")?;
        let values = [&*key, terms.processor, buyer, ask.payment, reference];
        run(handler, &with(ENQUEUE, values)).await?;
        submission::reserved();
        return Ok(Outcome::Reserved(amount));
    }
    let operation = first(handler, &with(OPERATION, [&key])).await?;
    let status = operation.as_ref().map(|row| text(row, "status"));
    Ok(standing(
        ask.refund,
        amount,
        status.transpose()?,
        refund.standing,
    ))
}

/// What an operator is told of a refund that a lost dispute ended: that the bank gave back
/// only a part of the payment, or that a remedy's own amount is not paid. Otherwise nothing.
fn lost(
    ask: &Ask<'_>,
    order: &str,
    amount: i64,
    payment: &Payment,
    currency: &str,
) -> Result<Option<Value>, Stop> {
    let left = payment.not_returned()?;
    let remedy = ask.release.map(|release| &*release.remedy);
    if left == 0 && remedy.is_none() {
        return Ok(None);
    }
    let reason = match left {
        0 => "The bank already returned this payment, so the remedy's refund was not made.",
        _ => {
            "The bank returned only a part of this payment, so an operator decides what the buyer is still owed."
        }
    };
    Ok(Some(json!({
        "refund_id": ask.refund,
        "payment_id": ask.payment,
        "order_ids": [order],
        "remedy_id": remedy,
        "requested_amount": money(amount)?,
        "not_returned_amount": money(left)?,
        "currency_code": currency,
        "reason": reason,
    })))
}

/// Puts one thing in front of an operator.
pub(super) async fn attention(
    handler: &Handler<'_>,
    id: &str,
    kind: &str,
    summary: &Value,
    at: &str,
) -> Result<(), Error> {
    let summary = summary.to_string();
    let values = [id, kind, "1", "1", "attention-required", &summary, at, at];
    run(handler, &with(RUN, values)).await.map(drop)
}

fn exhausted(words: &str) -> bool {
    words.to_lowercase().contains("remaining refundable")
}

fn nothing_left(holding: &[&str]) -> String {
    match holding {
        [] => "Order has no remaining refundable amount.".into(),
        _ => format!(
            "Order has no remaining refundable amount while refund {} has not completed.",
            holding.join(", ")
        ),
    }
}

/// What came of a refund that was reserved before, by its operation.
fn standing(refund: &str, amount: i64, operation: Option<&str>, of: Standing) -> Outcome {
    match operation {
        Some("failed") => Outcome::Parked(
            amount,
            format!("Refund {refund} is parked until an operator resumes it."),
        ),
        None if of == Standing::Failed => Outcome::Parked(
            amount,
            format!(
                "Refund {refund} failed and has no recorded submission to resume. It needs manual review."
            ),
        ),
        Some("pending") => Outcome::Reserved(amount),
        _ => Outcome::Requested(amount),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refund_reserved_before_stands_as_its_operation_says() {
        let of = |operation, refund| standing("rfd_1", 500, operation, refund);
        let requested = Standing::Requested;
        assert_eq!(of(Some("pending"), requested), Outcome::Reserved(500));
        assert_eq!(of(Some("succeeded"), requested), Outcome::Requested(500));
        assert_eq!(of(None, requested), Outcome::Requested(500));
        assert!(matches!(
            of(Some("failed"), requested),
            Outcome::Parked(500, _)
        ));
        assert!(matches!(
            of(None, Standing::Failed),
            Outcome::Parked(500, _)
        ));
        assert_eq!(
            of(Some("succeeded"), Standing::Failed),
            Outcome::Requested(500)
        );
    }

    #[test]
    fn an_order_with_nothing_left_names_the_refunds_that_hold_it() {
        assert_eq!(
            nothing_left(&[]),
            "Order has no remaining refundable amount."
        );
        assert_eq!(
            nothing_left(&["rfd_1", "rfd_2"]),
            "Order has no remaining refundable amount while refund rfd_1, rfd_2 has not completed."
        );
        assert!(exhausted(&nothing_left(&[])));
        assert!(!exhausted("Only captured payments can be refunded."));
    }
}
