//! What Stripe tells of refunds: the part of `processWebhook` for one that was paid out, and `refundFailedAtProcessor` for
//! one that did not reach its buyer. And the refund of a payment that Stripe warns was a fraud, as `prepareRefund`
//! reserves it.

use super::{
    DONE, IGNORED, Told, Trouble, Work,
    course::{Held, facts, history_is_of},
    effects::{Effect, Wanted},
};
use crate::{keeping::name_of, payments::MOST_EVENTS};
use chase_sets_api_mounts::money;
use chase_sets_event_store::{Param, Type, column, create_id, now, read_stream};
use chase_sets_payments_payment_outcome_runner::refund as outcome;
use chase_sets_payments_refund_effect_runner::{
    Event, Refusal, Stop,
    payment::{self as paid, Completed, Payment, Status},
    refund::{self, Refund, Standing, Terms},
};
use chase_sets_projection_runner::{Fact, js};
use chase_sets_stripe::events::{self, Happened};
use serde_json::{Value, json};

/// The same statement for each table of effects that reserve a refund. A refund belongs to one effect at most.
macro_rules! effects {
    ($after:literal) => {
        [
            concat!("UPDATE payments_order_cancellation_refund_effects", $after),
            concat!("UPDATE payments_support_refund_effects", $after),
        ]
    };
}

/// `recordRefundEffectAtProcessor`
const AT_STRIPE: [&str; 2] = effects!(
    "
SET requested_amount = $3::text::numeric,
    status = 'refund-requested',
    failure_message = NULL,
    updated_at = $4::text::timestamptz
WHERE order_id = $1
  AND refund_id = $2
  AND status IN ('processing', 'manual-review')"
);

/// `parkRefundEffectFailedAtProcessor`
const PARK_EFFECT: [&str; 2] = effects!(
    "
SET status = 'manual-review',
    failure_message = $3,
    updated_at = $4::text::timestamptz
WHERE order_id = $1
  AND refund_id = $2
  AND status IN ('processing', 'refund-requested')"
);

/// `getRefundEffectOperation`, held until the transaction ends.
const OPERATION: &str = "\
SELECT status, provider_object_reference
FROM payments_provider_operations
WHERE operation_key = $1
  AND operation_kind = 'refund-effect'
FOR UPDATE";

/// `getPaymentProviderOperationStatus`
const STANDING: &str = "SELECT status FROM payments_provider_operations WHERE operation_key = $1";

/// `completeRefundEffectOperation`
const COMPLETE: &str = "\
UPDATE payments_provider_operations
SET status = 'succeeded',
    provider_object_reference = $2,
    error_message = NULL,
    completed_at = $3::text::timestamptz,
    updated_at = $3::text::timestamptz
WHERE operation_key = $1
  AND operation_kind = 'refund-effect'
  AND status IN ('pending', 'failed')";

/// `parkSubmittedRefundEffectOperation`
const PARK: &str = "\
UPDATE payments_provider_operations
SET status = 'failed',
    provider_object_reference = $2,
    error_message = $3,
    completed_at = $4::text::timestamptz,
    updated_at = $4::text::timestamptz
WHERE operation_key = $1
  AND operation_kind = 'refund-effect'
  AND status = 'succeeded'";

/// `recordPaymentReconciliationRun` of what an operator has to look at.
const RUN: &str = "\
INSERT INTO payments_reconciliation_runs (
  reconciliation_run_id, kind, checked_count, attention_count, status, summary, started_at, completed_at
) VALUES (
  $1, $4, 1, 1, 'attention-required', $2::text::jsonb, $3::text::timestamptz, $3::text::timestamptz
)
ON CONFLICT (reconciliation_run_id) DO NOTHING";

/// `getPaymentById`, as far as a refund asks.
const PAGE: &str = "\
SELECT status, order_ids, amount::text, refunded_amount::text, currency_code, processor_name,
  processor_payment_reference, disputed_at IS NOT NULL
FROM payments_payment_pages
WHERE payment_id = $1";

/// `enqueueWebhookProviderOperation` of a refund for a fraud.
const ENQUEUE: &str = "\
INSERT INTO payments_provider_operations (
  operation_key, provider_name, operation_kind, account_id, payment_id, idempotency_key,
  provider_object_reference, status, created_at, updated_at, creation_protocol
) VALUES ($1, 'stripe', 'early-fraud-refund', $2, $3, $1, $4, 'pending', now(), now(), NULL)
ON CONFLICT (operation_key) DO NOTHING";

/// What a refund that goes back to a balance alone is recorded with.
const CREDITED: &str = "balance-credit-refunded";

/// `normalizeOrderIds`: each order once, in the order they are first named.
fn distinct<'a>(named: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut orders: Vec<String> = Vec::new();
    for order in named {
        let order = js::trim(order);
        if !order.is_empty() && !orders.iter().any(|of| of == order) {
            orders.push(order.to_owned());
        }
    }
    orders
}

fn key_of(refund: &str) -> String {
    format!("payments:refund:{refund}")
}

/// An amount Stripe tells, in cents.
fn whole(cents: f64) -> Result<i64, Trouble> {
    let is_whole = cents.fract() == 0.0 && cents.abs() < 9e15;
    let cents = is_whole.then_some(cents as i64);
    cents.ok_or_else(|| Trouble::of("a refund is of a part of a cent"))
}

impl From<Stop> for Trouble {
    fn from(stop: Stop) -> Self {
        Self::Other(format!(
            "what is recorded of a refund could not be read: {stop:?}"
        ))
    }
}

impl From<Refusal> for Trouble {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Rule(words) => Self::Rule(words),
            Refusal::DisputeOpen => Self::Refused(paid::DISPUTE_OPEN),
            Refusal::DisputeLost => Self::Refused(paid::DISPUTE_LOST),
            Refusal::Stop(stop) => stop.into(),
        }
    }
}

/// The page of a payment.
struct Page {
    status: String,
    orders: Vec<String>,
    cents: i64,
    refunded: i64,
    currency: String,
    processor: String,
    reference: Option<String>,
    was_disputed: bool,
}

fn length(history: &[Fact]) -> i64 {
    history.last().map_or(0, |fact| fact.version)
}

impl Work<'_> {
    /// A refund's history, which begins with its request and is of that refund alone.
    async fn refund(&mut self, id: &str) -> Result<Vec<Fact>, Trouble> {
        let history = read_stream(self.db, &refund::stream(id), MOST_EVENTS).await?;
        let begins = |event: &chase_sets_event_store::Stored| event.kind == refund::REQUESTED;
        if !history_is_of(&history, "refundId", id, begins) {
            return Err(Trouble::of("the history of a refund is inconsistent"));
        }
        Ok(facts(history))
    }

    async fn page(&mut self, payment: &str) -> Result<Option<Page>, Trouble> {
        let rows = self.db.query(PAGE, &[(&payment, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let cents = |at| {
            let amount: &str = column(row, at)?;
            money::cents(amount).ok_or_else(|| Trouble::of("a payment has no amount"))
        };
        let orders: Value = column(row, 1)?;
        let orders = orders.as_array().map(Vec::as_slice).unwrap_or_default();
        let orders = orders.iter().filter_map(Value::as_str);
        Ok(Some(Page {
            status: column(row, 0)?,
            orders: orders.map(str::to_owned).collect(),
            cents: cents(2)?,
            refunded: cents(3)?,
            currency: column(row, 4)?,
            processor: column(row, 5)?,
            reference: column(row, 6)?,
            was_disputed: column(row, 7)?,
        }))
    }

    async fn on_effect(
        &mut self,
        statements: [&str; 2],
        [order, refund, value, at]: [&str; 4],
    ) -> Result<(), Trouble> {
        for statement in statements {
            let of: [Param<'_>; 4] = [
                (&order, Type::TEXT),
                (&refund, Type::TEXT),
                (&value, Type::TEXT),
                (&at, Type::TEXT),
            ];
            self.db.execute(statement, &of).await?;
        }
        Ok(())
    }

    /// `refundFailedAtProcessor`: Stripe took a refund and then did not make it. Nothing is sent, and the refund keeps the
    /// amount it reserved. An operator is told.
    ///
    /// It counts only for what Stripe made of this refund. While that is not known, it is asked for again later.
    pub(super) async fn refund_undone(&mut self) -> Result<Told, Trouble> {
        let delivery = self.delivery;
        let event = &delivery.event;
        let outcome = match &*event.status {
            "failed" => "failed",
            "canceled" | "cancelled" => "cancelled",
            _ => return Ok(IGNORED),
        };
        let id = event
            .refund
            .as_ref()
            .and_then(|refund| refund.id.as_deref());
        let (Some(id), Some(reference)) = (id, event.object.as_deref()) else {
            return Ok(IGNORED);
        };
        let history = self.refund(id).await?;
        let own = |field| {
            let root = history.first().map(|fact| &fact.payload[field]);
            root.and_then(Value::as_str).unwrap_or_default().to_owned()
        };
        let (payment, processor) = (own("paymentId"), own("processorName"));
        let is_other = event
            .payment
            .as_ref()
            .is_some_and(|named| *named != payment);
        if payment.is_empty() || is_other {
            return Ok(IGNORED);
        }
        self.lock(&format!("payment:{payment}")).await?;
        let history = self.refund(id).await?;
        if processor != "stripe" {
            return Ok(IGNORED);
        }
        let refund = outcome::read(&history, id, &payment);
        let refund = refund.map_err(|reason| Trouble::Refused(reason.words))?;

        let key = key_of(id);
        let of: [Param<'_>; 1] = [(&key, Type::TEXT)];
        let rows = self.db.query(OPERATION, &of).await?;
        let operation: Option<(String, Option<String>)> = match rows.first() {
            Some(row) => Some((column(row, 0)?, column(row, 1)?)),
            None => None,
        };
        let standing = match &operation {
            Some((status, _)) => Some(status.clone()),
            None => {
                let rows = self.db.query(STANDING, &of).await?;
                rows.first().map(|row| column(row, 0)).transpose()?
            }
        };
        if standing.as_deref() == Some("pending") {
            return Err(Trouble::Early(
                "Refund submission has not settled, so the processor's report is taken once it has.",
            ));
        }
        let is_issued = refund.standing == outcome::Standing::Issued;
        let has_succeeded = |status: &str| status == "succeeded";
        let is_known = match (&operation, is_issued) {
            (operation, true) => {
                let is_open = operation.as_ref().is_some_and(|(of, _)| !has_succeeded(of));
                refund.reference() == Some(reference) && !is_open
            }
            (Some((status, made)), false) => {
                has_succeeded(status) && made.as_deref() == Some(reference)
            }
            (None, false) => refund.standing == outcome::Standing::Requested,
        };
        if !is_known {
            return Ok(IGNORED);
        }

        let at = now();
        let code = outcome::machine_code(event.failure_code.as_deref());
        let words = outcome::undone(id, outcome, code, is_issued);
        if !is_issued {
            let failed = refund.fail(&event.status, code, &words, &delivery.at);
            let failed = failed.map_err(|reason| Trouble::Refused(reason.words))?;
            let stream = outcome::stream(id);
            self.add(&stream, length(&history), failed.into_iter().collect())
                .await?;
        }
        if operation.is_some() {
            let first = history[0].payload["orderIds"][0].as_str();
            if let Some(order) = first.filter(|order| !order.is_empty()) {
                self.on_effect(PARK_EFFECT, [order, id, &words, &at])
                    .await?;
            }
            let page = self.page(&payment).await?.and_then(|page| page.reference);
            let target = page.unwrap_or_else(|| event.reference.clone());
            let of: [Param<'_>; 4] = [
                (&key, Type::TEXT),
                (&target, Type::TEXT),
                (&words, Type::TEXT),
                (&at, Type::TEXT),
            ];
            self.db.execute(PARK, &of).await?;
        }
        let summary = json!({
            "refund_id": id,
            "payment_id": payment,
            "processor_refund_reference": reference,
            "processor_status": event.status,
            "failure_reason": code,
            "recorded_as": if is_issued { "issued" } else { "failed" },
            "parked": operation.is_some(),
            "reason": words,
        });
        let of: [Param<'_>; 4] = [
            (&create_id("rec"), Type::TEXT),
            (&summary.to_string(), Type::TEXT),
            (&at, Type::TEXT),
            (&"refund-processor-failure", Type::TEXT),
        ];
        self.db.execute(RUN, &of).await?;
        Ok(DONE)
    }

    /// Records a refund that Stripe paid out: with the request it was made for, where it names one, and then with its
    /// payment. False for one that is known, or that is not what was asked for.
    pub(super) async fn refunded(&mut self, held: &mut Held) -> Result<bool, Trouble> {
        let delivery = self.delivery;
        let (event, at) = (&delivery.event, &*delivery.at);
        let told = event.refund.as_ref();
        let told = told.ok_or_else(|| Trouble::of("a refund without its terms"))?;
        let payment = held.paid()?;
        let (Some(reference), Some(amount)) = (event.object.as_deref(), told.amount) else {
            return Ok(false);
        };
        // Only the request can say which orders a list that is cut short leaves out.
        if (told.is_truncated && told.id.is_none()) || payment.is_issued_as(reference) {
            return Ok(false);
        }
        let amount = whole(amount)?;
        // Stripe tells of its own part alone. This is asked before anything is stored, so that it can come again.
        if let Some(total) = told.total
            && whole(total)? != payment.returned_by_processor() + amount
        {
            return Err(Trouble::Refused(
                "Cumulative refunded amount must match the refund delta.",
            ));
        }
        let (mut orders, mut credit) = (told.orders.clone(), 0);
        if let Some(id) = told.id.as_deref() {
            let history = self.refund(id).await?;
            let (asked, own) = match (payment.requested(id), refund::fold(&history)?) {
                // Stripe can tell of a refund before its request is recorded here.
                (None, None) => {
                    return Err(Trouble::Early(
                        "Payment webhook refund request was not found.",
                    ));
                }
                (Some(asked), Some(own)) => (asked, own),
                _ => return Ok(false),
            };
            // Stripe gave back all of it, or all but what goes back to a balance. Any other amount is not this refund.
            if amount != asked.cents {
                credit = asked.credit;
            }
            if told.is_truncated && asked.orders().starts_with(&orders) {
                orders = asked.orders().to_vec();
            }
            let cents = amount + credit;
            // The payment shares it among its orders in the order they are named.
            let is_it = asked.cents == cents
                && asked.orders() == orders
                && own.cents == cents
                && own.is_paid_out_of(held.id(), "stripe", "usd", &orders)
                && own.reference().is_none_or(|own| own == reference);
            if !is_it {
                return Ok(false);
            }
            let issued = own.issue(reference, &event.status, credit, at)?;
            self.add(
                &refund::stream(id),
                length(&history),
                issued.into_iter().collect(),
            )
            .await?;
            // Nothing waits any more for a refund that Stripe has made, whether it was being sent or was parked.
            let closed = now();
            if let Some(order) = orders.first() {
                let amount = money::amount(cents);
                self.on_effect(AT_STRIPE, [order, id, &amount, &closed])
                    .await?;
            }
            let of: [Param<'_>; 3] = [
                (&key_of(id), Type::TEXT),
                (&reference, Type::TEXT),
                (&closed, Type::TEXT),
            ];
            self.db.execute(COMPLETE, &of).await?;
        }
        let orders = distinct(orders.iter().map(String::as_str));
        let refunded = payment.refund(Completed {
            refund: told.id.as_deref(),
            orders: &orders,
            cents: amount + credit,
            credit,
            reference,
            status: &event.status,
            at,
        })?;
        self.store(held, refunded).await?;
        Ok(true)
    }

    /// The bank gave the money back in a dispute, so the refund is not made. When that was only a part of the payment, an
    /// operator decides on the rest.
    async fn lost(
        &mut self,
        payment: &Payment,
        terms: Terms<'_>,
        cents: i64,
        at: &str,
    ) -> Result<(), Trouble> {
        let left = payment.not_returned()?;
        if left == 0 {
            return Ok(());
        }
        let refund = terms.refund;
        let name = refund.strip_prefix("rfd_").unwrap_or(refund);
        let summary = json!({
            "refund_id": refund,
            "payment_id": terms.payment,
            "order_ids": terms.orders,
            "remedy_id": null,
            "requested_amount": money::amount(cents),
            "not_returned_amount": money::amount(left),
            "currency_code": terms.currency,
            "reason": "The bank returned only a part of this payment, so an operator decides what the buyer is still owed.",
        });
        let of: [Param<'_>; 4] = [
            (&format!("rec_lost_dispute_{name}"), Type::TEXT),
            (&summary.to_string(), Type::TEXT),
            (&at, Type::TEXT),
            (&"refund-after-lost-dispute", Type::TEXT),
        ];
        self.db.execute(RUN, &of).await?;
        Ok(())
    }

    /// Reserves what is left of a payment that Stripe warned was a fraud, so that it is given back before it is disputed.
    /// `is_by_history` says that the payment is known by its history, not by its page.
    pub(super) async fn give_back(
        &mut self,
        held: &mut Held,
        buyer: &str,
        is_by_history: bool,
    ) -> Result<(), Trouble> {
        let event = &self.delivery.event;
        let is_disputed = event.suspicion.as_ref().and_then(|of| of.is_disputed);
        if is_disputed != Some(false) {
            return Ok(());
        }
        let id = held.id().to_owned();
        let mut payment = held.paid()?;
        let page = self.page(&id).await?;
        let (is_open, cents) = match page.as_ref().filter(|_| !is_by_history) {
            Some(page) => {
                let is_paid = matches!(&*page.status, "captured" | "partially-refunded");
                (is_paid && !page.was_disputed, page.cents - page.refunded)
            }
            None => {
                let is_paid =
                    matches!(payment.status, Status::Captured | Status::PartiallyRefunded);
                (is_paid && !held.was_disputed(), payment.left())
            }
        };
        if !is_open || cents <= 0 {
            return Ok(());
        }

        // `prepareRefund`, which goes by the page.
        let page = page.ok_or(Trouble::Refused("Payment not found."))?;
        match &*page.status {
            "captured" | "partially-refunded" | "disputed" => {}
            "provider-pending" | "pending-confirmation" => {
                return Err(Trouble::Refused("Payment is not captured yet."));
            }
            _ => {
                return Err(Trouble::Refused("Only captured payments can be refunded."));
            }
        }
        let target = page.reference.as_deref();
        let target = target.ok_or(Trouble::Refused("Payment has no processor reference."))?;
        let orders = distinct(held.payment.orders());
        if orders.is_empty() {
            return Err(Trouble::Refused(
                "Refund must reference at least one order.",
            ));
        }
        if orders.iter().any(|order| !page.orders.contains(order)) {
            return Err(Trouble::Refused("Refund order must belong to the payment."));
        }
        let warning = event.object.as_deref().unwrap_or(&self.delivery.id);
        let refund = name_of("rfd_fraud", warning);
        let reason = format!("Stripe early fraud warning {warning}.");
        let terms = Terms {
            refund: &refund,
            payment: &id,
            orders: &orders,
            currency: &page.currency,
            reason: &reason,
            processor: &page.processor,
        };
        let history = self.refund(&refund).await?;
        let own = refund::fold(&history)?;
        let cents = match &own {
            Some(own) if own.standing == Standing::Issued => {
                own.issued_for(terms)?;
                return Ok(());
            }
            // One that was asked for before keeps the amount it was reserved with.
            Some(own) => own.cents,
            None if cents > page.cents - page.refunded => {
                return Err(Trouble::Refused(
                    "Refund amount cannot exceed the remaining refundable payment amount.",
                ));
            }
            None => cents,
        };
        let at = now();
        let asked = match payment.request(&refund, &orders, cents, &at) {
            Err(Refusal::DisputeLost) => return self.lost(&payment, terms, cents, &at).await,
            asked => asked?,
        };
        if let Some(asked) = asked {
            evolve(&mut payment, &asked)?;
            self.store(held, Some(asked)).await?;
        }
        let asked = refund::request(own.as_ref(), terms, cents, None, &at)?;
        let Some(asked) = asked else {
            return Ok(());
        };
        let own = Refund::begun(asked.1.as_object().ok_or(Stop::Data)?)?;
        let (stream, version) = (refund::stream(&refund), length(&history));
        self.add(&stream, version, vec![asked]).await?;

        let credit = payment.requested(&refund).map_or(0, |asked| asked.credit);
        if credit == cents {
            // Stripe has no part in it, so it is done as it is recorded.
            let reference = format!("balance-credit-refund:{refund}");
            let issued = own.issue(&reference, CREDITED, credit, &at)?;
            self.add(&stream, version + 1, issued.into_iter().collect())
                .await?;
            let refunded = payment.refund(Completed {
                refund: Some(&refund),
                orders: &orders,
                cents,
                credit,
                reference: &reference,
                status: CREDITED,
                at: &at,
            })?;
            return self.store(held, refunded).await;
        }
        let key = key_of(&refund);
        let of: [Param<'_>; 4] = [
            (&key, Type::TEXT),
            (&buyer, Type::TEXT),
            (&id, Type::TEXT),
            (&target, Type::TEXT),
        ];
        self.db.execute(ENQUEUE, &of).await?;
        self.effect = Some(Effect::Refund {
            key,
            wanted: Wanted {
                refund,
                payment: id,
                orders,
                cents: cents - credit,
                reason,
            },
        });
        Ok(())
    }
}

fn evolve(payment: &mut Payment, (kind, fact): &Event) -> Result<(), Trouble> {
    Ok(payment.evolve(kind, fact.as_object().ok_or(Stop::Data)?)?)
}

impl Held {
    /// The payment as a refund sees it.
    fn paid(&self) -> Result<Payment, Trouble> {
        let payment = paid::fold(&self.history)?;
        payment.ok_or(Trouble::Refused("Payment must be created first."))
    }

    fn was_disputed(&self) -> bool {
        self.history.iter().any(|fact| fact.kind == paid::DISPUTED)
    }

    /// Whether a refund that Stripe tells of can be one of this payment.
    pub(super) fn takes(&self, event: &events::Event) -> bool {
        let (Happened::Refunded, Some(told)) = (event.happened, &event.refund) else {
            return true;
        };
        let orders = self.payment.orders();
        let currency = self.payment.recorded("currencyCode");
        told.is_usd
            && currency.is_some_and(|currency| currency == "usd")
            && !told.orders.is_empty()
            && told.orders.iter().all(|order| orders.contains(&&**order))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_order_named_twice_is_refunded_once() {
        assert_eq!(
            distinct(["ord_2", " ord_1 ", "", "ord_2"]),
            ["ord_2", "ord_1"]
        );
    }

    #[test]
    fn stripe_s_amounts_are_whole_cents() {
        for (cents, read) in [(1.0, Some(1)), (0.5, None), (9e15, None), (f64::NAN, None)] {
            assert_eq!(whole(cents).ok(), read, "{cents}");
        }
    }
}
