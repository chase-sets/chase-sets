//! How a payment went, by what Stripe tells of it: the part of `processWebhook` that finds the payment and gives it a
//! command, with `attachPaymentCreation` and `holdOrdersAgain`.

use super::{
    DONE, Delivery, FUNDED, IGNORED, OF_ANOTHER, Told, Trouble, Work,
    asides::{Asides, Source},
    context,
    intents::FIND,
    is_named_by_intent, is_of_a_funding,
};
use crate::{
    keeping::{CONSENT, Saving},
    payments::MOST_EVENTS,
};
use chase_sets_api_mounts::reports::Class;
use chase_sets_event_store::{
    Append, DbError, Expected, NewEvent, Param, Session, Stored, Type, append, column, read_stream,
};
use chase_sets_payments_payment_outcome_runner::{
    ATTACHED, Branch, CREATED, Event, Payment, RECORDED, Reason, Status,
};
use chase_sets_payments_refund_effect_runner::payment as paid;
use chase_sets_projection_runner::Fact;
use chase_sets_stripe::{
    events::Happened,
    payments::{self, Kind, Outcome, Returned},
};
use serde_json::Value;

const AUTHORIZE: &str = "RecordPaymentAuthorization:validation_failed";
const CAPTURE: &str = "RecordPaymentCapture:validation_failed";
const FAIL: &str = "RecordPaymentFailure:validation_failed";
const CANCEL: &str = "CancelPayment:validation_failed";
const WARN: &str = "RecordPaymentEarlyFraudWarning:validation_failed";
const OPEN: &str = "RecordPaymentFraudReviewOpened:validation_failed";
const CLOSE: &str = "RecordPaymentFraudReviewClosed:validation_failed";
const BEAR: &str = "RecordPaymentLiabilityShiftOutcome:validation_failed";

const BEING_MADE: Trouble = Trouble::Early("Payment webhook target is still being created.");
const NO_INTENT: Trouble =
    Trouble::Early("Payment webhook session did not name its payment intent.");

/// What is read of a payment that was recorded only once Stripe had made it.
const PAGE: &str = "\
SELECT buyer_account_id, captured_at IS NOT NULL, processor_payment_kind, processor_payment_reference,
  processor_name = 'stripe', status = 'cancelled'
FROM payments_payment_pages
WHERE payment_id = $1";

/// `markPaymentCreationReservationInactive`
const FREE: &str = "\
UPDATE payments_payment_creation_reservations
SET status = $2, updated_at = $3::text::timestamptz
WHERE payment_id = $1
  AND status = 'active'";

/// `recordPaymentProviderIdempotencyKey`
const KEY: &str = "\
INSERT INTO payments_provider_idempotency_keys (
  operation_key, provider_name, operation_kind, account_id, provider_object_reference, idempotency_key, created_at
) VALUES ($1, 'stripe', $2, $3, $4, $5, $6::text::timestamptz)
ON CONFLICT (operation_key) DO UPDATE
SET provider_name = EXCLUDED.provider_name,
    operation_kind = EXCLUDED.operation_kind,
    account_id = EXCLUDED.account_id,
    provider_object_reference = EXCLUDED.provider_object_reference,
    idempotency_key = EXCLUDED.idempotency_key";

/// `getProviderCustomer`
const CUSTOMER: &str = "\
SELECT provider_customer_reference
FROM payments_provider_customers
WHERE account_id = $1
  AND provider = 'stripe'";

/// `listPaymentIdsForOrderDeadline`, without the ones that have ended.
const OF_ORDER: &str = "\
SELECT payment_id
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

/// `restorePaymentCreationReservation`: first whether another payment holds one of its orders.
const HELD: &str = "\
SELECT other.payment_id
FROM payments_payment_creation_reservations AS reservation
JOIN payments_payment_creation_reservations AS other
  ON (other.buyer_account_id = reservation.buyer_account_id
      AND other.order_ids ?| ARRAY(SELECT jsonb_array_elements_text(reservation.order_ids)))
  OR (other.source_context = reservation.source_context
      AND other.source_reference_id = reservation.source_reference_id)
WHERE reservation.payment_id = $1 AND other.payment_id <> $1 AND other.status = 'active'
LIMIT 1";

const HOLD_AGAIN: &str = "\
UPDATE payments_payment_creation_reservations
SET status = 'active', updated_at = $2::text::timestamptz
WHERE payment_id = $1 AND status = 'failed'";

fn stream(id: &str) -> String {
    format!("payments.payment-{id}")
}

/// What `readStream` of the webhook's transaction asks of a payment's history: it begins once, and is of this payment.
fn is_whole(history: &[Stored], id: &str) -> bool {
    let is_attached = history
        .iter()
        .any(|event| event.version == 2 && event.kind == ATTACHED);
    history_is_of(history, "paymentId", id, |event| {
        let repeats = event.version == 3 && is_attached;
        match event.kind.as_str() {
            CREATED => !repeats,
            kind => kind == RECORDED,
        }
    })
}

/// Whether it begins once, where `begins` says, and tells of nothing but the one that `field` names.
pub(super) fn history_is_of(
    history: &[Stored],
    field: &str,
    id: &str,
    begins: impl Fn(&Stored) -> bool,
) -> bool {
    history.iter().all(|event| {
        let is_first = begins(event);
        let own = event.payload.get(field);
        let is_of_it = own.is_some_and(|own| own == id);
        (event.version == 1) == is_first && (is_of_it || own.is_none() && !is_first)
    })
}

pub(crate) fn facts(history: Vec<Stored>) -> Vec<Fact> {
    let fact = |event: Stored| Fact {
        id: event.id,
        stream: String::new(),
        version: event.version,
        position: event.position,
        kind: event.kind,
        payload: event.payload,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    };
    history.into_iter().map(fact).collect()
}

/// What Stripe made for a payment, as far as it is on record.
struct Made {
    /// Whether Stripe made it at all.
    is_stripes: bool,
    reference: Option<String>,
    kind: Option<String>,
}

impl Made {
    fn of(payment: &Payment) -> Self {
        Self {
            is_stripes: payment.is_attached() && payment.processor() == "stripe",
            reference: payment.reference().map(str::to_owned),
            kind: payment.kind().map(str::to_owned),
        }
    }
}

/// A payment that is being changed.
pub(super) struct Held {
    pub payment: Payment,
    asides: Asides,
    /// What was recorded of it before this delivery.
    pub history: Vec<Fact>,
    version: i64,
}

impl Held {
    pub fn id(&self) -> &str {
        self.payment.id()
    }
}

impl Delivery {
    fn source(&self) -> Source<'_> {
        Source {
            id: &self.id,
            at: &self.at,
            status: &self.event.status,
        }
    }

    /// The same as Stripe would tell it when asked: `CreationEvidence` of a delivery.
    fn seen(&self, outcome: Outcome) -> payments::Payment {
        let event = &self.event;
        payments::Payment {
            kind: event.kind,
            reference: event.reference.clone(),
            outcome,
            status: event.status.clone(),
            payment_id: event.payment.clone(),
            amount: event.money.and_then(|money| money.cents),
            currency: event
                .money
                .filter(|money| money.is_usd)
                .map(|_| "usd".to_owned()),
            failure_code: event.failure_code.clone(),
            failure_message: event.failure_message.clone(),
            redirect_url: None,
            client_secret: None,
            declined: false,
            liability: None,
            returned: None,
        }
    }
}

/// `attachingWebhookOutcomes`
fn outcome(happened: Happened) -> Option<Outcome> {
    Some(match happened {
        Happened::Authorized => Outcome::Authorized,
        Happened::Captured => Outcome::Captured,
        Happened::Failed => Outcome::Failed,
        Happened::Cancelled => Outcome::Cancelled,
        _ => return None,
    })
}

/// The end of a command that is never let in again once it was refused.
fn permanent(
    payment: &Payment,
    done: Result<(), Reason>,
    status: Option<&str>,
    rule: &'static str,
) -> Result<(), Trouble> {
    let has_no_word = status == Some("") && !payment.decided.is_empty();
    match done {
        Ok(()) if !has_no_word => Ok(()),
        _ => Err(Trouble::Never(rule)),
    }
}

/// The payment of this id as its own events tell it.
pub(super) async fn held(db: &mut Session, id: &str) -> Result<Option<Held>, Trouble> {
    let history = read_stream(db, &stream(id), MOST_EVENTS).await?;
    if !is_whole(&history, id) {
        return Err(Trouble::of("the history of a payment is inconsistent"));
    }
    let version = history.last().map_or(0, |event| event.version);
    let history = facts(history);
    let payment = Payment::read(&history);
    let payment = payment.map_err(|reason| Trouble::Refused(reason.words))?;
    Ok(payment.map(|payment| Held {
        payment,
        asides: Asides::read(&history),
        history,
        version,
    }))
}

impl Work<'_> {
    /// Stores what was decided of a payment.
    pub(super) async fn store(
        &mut self,
        held: &mut Held,
        more: Option<Event>,
    ) -> Result<(), Trouble> {
        let decided = held.payment.decided.drain(..).chain(more);
        let decided: Vec<Event> = decided.collect();
        let count = decided.len() as i64;
        self.add(&stream(held.payment.id()), held.version, decided)
            .await?;
        held.version += count;
        Ok(())
    }

    /// Adds what was decided to a stream that is `version` long.
    pub(super) async fn add(
        &mut self,
        stream: &str,
        version: i64,
        decided: Vec<Event>,
    ) -> Result<(), Trouble> {
        if decided.is_empty() {
            return Ok(());
        }
        let events = decided.into_iter().map(|(kind, payload)| NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        });
        let events: Vec<NewEvent> = events.collect();
        let decided = Append {
            stream,
            expected: Expected::Version(version),
            context: &context(),
            events: &events,
        };
        let stored = append(self.db, decided).await?;
        self.stored.extend(stored);
        Ok(())
    }

    /// The payment it is of. None for one that nothing here has made.
    async fn payment(&mut self) -> Result<Option<String>, Trouble> {
        let event = &self.delivery.event;
        if let Some(id) = &event.payment {
            return Ok(Some(id.clone()));
        }
        let of: [Param<'_>; 1] = [(&event.reference, Type::TEXT)];
        if let Some(row) = self.db.query(FIND, &of).await?.first() {
            return Ok(Some(column(row, 0)?));
        }
        if let Some(id) = &self.named.payment {
            return Ok(Some(id.clone()));
        }
        // A payment into a balance can have got its name since it was looked for. It is taken in when it comes again.
        let is_funding = is_of_a_funding(self.db, &event.reference).await?;
        if !is_funding && event.happened == Happened::Captured && event.kind == Kind::Intent {
            return Ok(None);
        }
        Err(Trouble::Unknown)
    }

    pub(super) async fn go_on(&mut self) -> Result<Told, Trouble> {
        if let Some(id) = self.funding().await? {
            return self.funding_told(&id).await;
        }
        let event = &self.delivery.event;
        if event.happened == Happened::Refunded && event.status != "succeeded" {
            return self.refund_undone().await;
        }
        let Some(id) = self.payment().await? else {
            return Ok(Told::classed(Class::Unknown));
        };
        // Only Stripe said that it is of money for a balance.
        if event.payment.is_none() && id.starts_with(FUNDED) {
            return self.funding_told(&id).await;
        }
        self.lock(&format!("payment:{id}")).await?;
        let mut held = held(self.db, &id).await?;
        let is_recorded_first = held.as_ref().is_some_and(|it| it.payment.branch.is_some());
        let (buyer, was_captured, was_cancelled, mut made) =
            match held.as_ref().filter(|_| is_recorded_first) {
                Some(Held { payment, .. }) => {
                    let buyer = payment.buyer().to_owned();
                    let was_cancelled = payment.status == Status::Cancelled;
                    (buyer, payment.captured(), was_cancelled, Made::of(payment))
                }
                None => {
                    let rows = self.db.query(PAGE, &[(&id, Type::TEXT)]).await?;
                    let row = rows.first().ok_or(Trouble::Unknown)?;
                    let made = Made {
                        is_stripes: column(row, 4)?,
                        reference: column(row, 3)?,
                        kind: column(row, 2)?,
                    };
                    (column(row, 0)?, column(row, 1)?, column(row, 5)?, made)
                }
            };
        if held.as_ref().is_some_and(|held| !held.takes(event)) {
            return Ok(IGNORED);
        }
        self.lock(&format!("account:{buyer}")).await?;
        let is_named_by_intent = is_named_by_intent(event.happened);
        if is_named_by_intent && !is_recorded_first && !self.is_of(&made)? {
            return Ok(OF_ANOTHER);
        }
        let Some(held) = held.as_mut() else {
            return self.unbegun(made.kind.as_deref());
        };
        let has_failed = held.payment.status == Status::Failed;
        if event.happened == Happened::Captured && !was_captured {
            // Part of it can be in dispute, which needs the capture on record. All of it, or a payment that had failed,
            // is as if nothing was paid.
            let has_nothing = match event.returned {
                Some(Returned::All) => true,
                Some(Returned::Some) => has_failed,
                None => false,
            };
            if has_nothing {
                return Err(Trouble::Never(CAPTURE));
            }
        }
        let is_news = match event.happened {
            Happened::Captured => !was_captured,
            Happened::Cancelled => !was_cancelled,
            _ => false,
        };
        if is_news {
            self.is_of_its_money(&held.payment)?;
        }
        if is_recorded_first && held.payment.status == Status::ProviderPending {
            // Money moved on a payment that is not yet known to be made, so this has to come again.
            if is_named_by_intent {
                return Err(BEING_MADE);
            }
            if !self.attach(held).await? {
                return Ok(IGNORED);
            }
            made = Made::of(&held.payment);
        } else if is_recorded_first && !self.is_of(&made)? {
            return Ok(if is_named_by_intent {
                OF_ANOTHER
            } else {
                IGNORED
            });
        }
        if !self.told(held, has_failed, made.kind.as_deref()).await? {
            return Ok(IGNORED);
        }
        if event.happened == Happened::FraudWarning {
            self.give_back(held, &buyer, is_recorded_first).await?;
        }
        if let Some(liability) = &event.liability {
            let borne = held
                .asides
                .bear(&held.payment, self.delivery.source(), liability);
            let borne = borne.map_err(|()| Trouble::Never(BEAR))?;
            self.store(held, borne).await?;
        }
        Ok(DONE)
    }

    /// Refuses a payment that was captured or cancelled for other money than was asked for, which the reconciliation
    /// reports.
    fn is_of_its_money(&self, payment: &Payment) -> Result<(), Trouble> {
        let event = &self.delivery.event;
        let seen = outcome(event.happened).filter(|_| event.money.is_some());
        if !seen.is_some_and(|seen| payment.other_money(&self.delivery.seen(seen))) {
            return Ok(());
        }
        let is_capture = event.happened == Happened::Captured;
        Err(Trouble::Never(if is_capture { CAPTURE } else { CANCEL }))
    }

    /// What becomes of it where the payment has a page and no history, which no payment has: no command begins one.
    fn unbegun(&self, kind: Option<&str>) -> Result<Told, Trouble> {
        let event = &self.delivery.event;
        let intent = Kind::Intent.as_str();
        let rule = match event.happened {
            Happened::Authorized => AUTHORIZE,
            Happened::Captured => CAPTURE,
            Happened::Failed => FAIL,
            Happened::Cancelled if event.kind != Kind::Intent || kind != Some(intent) => {
                return Ok(IGNORED);
            }
            Happened::Cancelled => CANCEL,
            Happened::FraudWarning => WARN,
            Happened::ReviewOpened => OPEN,
            Happened::ReviewClosed => CLOSE,
            _ => return Err(Trouble::Refused("Payment must be created first.")),
        };
        Err(Trouble::Never(rule))
    }

    /// Whether it is of what Stripe made for the payment. What Stripe tells with the payment intent alone can be of a
    /// payment that is known by its Checkout Session, and then it is the intent that session names.
    fn is_of(&self, made: &Made) -> Result<bool, Trouble> {
        let event = &self.delivery.event;
        let (reference, kind) = (made.reference.as_deref(), made.kind.as_deref());
        if !made.is_stripes {
            return Ok(false);
        }
        if reference == Some(&event.reference) && kind == Some(event.kind.as_str()) {
            return Ok(true);
        }
        let may_be = is_named_by_intent(event.happened) && event.kind == Kind::Intent;
        let is_session = kind == Some(Kind::Session.as_str());
        let session = reference.filter(|of| may_be && is_session && !of.is_empty());
        let Some(session) = session else {
            return Ok(false);
        };
        // A session that names none says nothing of this one, nor does the answer about another session than the one the
        // payment has now.
        let asked = self.named.session.as_ref();
        let asked = asked.filter(|(asked, _)| asked == session);
        let intent = asked.and_then(|(_, intent)| intent.as_deref());
        Ok(intent.ok_or(NO_INTENT)? == event.reference)
    }

    /// Records that Stripe made what this tells of for the payment (`attachPaymentCreation`). False where it did not.
    async fn attach(&mut self, held: &mut Held) -> Result<bool, Trouble> {
        let delivery = self.delivery;
        let event = &delivery.event;
        let Some(outcome) = outcome(event.happened) else {
            return Ok(false);
        };
        let seen = delivery.seen(outcome);
        if !held.payment.made(&seen) {
            return Ok(false);
        }
        if seen.status.is_empty() {
            return Err(Trouble::Refused("Processor status is required."));
        }
        let attached = held.payment.attach(&seen, &delivery.at);
        attached.map_err(|reason| Trouble::Refused(reason.words))?;
        self.store(held, None).await?;
        let payment = &held.payment;
        let_go(self.db, payment, outcome, &delivery.at).await?;
        keep_name(self.db, payment, &seen.reference).await?;
        Ok(true)
    }

    /// Gives the payment the command for what happened. False where that is not for it.
    async fn told(
        &mut self,
        held: &mut Held,
        has_failed: bool,
        kind: Option<&str>,
    ) -> Result<bool, Trouble> {
        let delivery = self.delivery;
        let (event, at) = (&delivery.event, &*delivery.at);
        let status = Some(&*event.status);
        let named = (event.object.as_deref(), event.charge.as_deref());
        let mut more = None;
        match event.happened {
            Happened::Authorized => {
                let done = held.payment.authorize(&event.status, at);
                permanent(&held.payment, done, status, AUTHORIZE)?;
            }
            Happened::Captured => {
                if has_failed && !hold_again(self.db, &held.payment, at).await? {
                    return Err(Trouble::Never(CAPTURE));
                }
                self.keep_method(held.payment.buyer()).await?;
                let done = held.payment.capture(&event.status, at);
                permanent(&held.payment, done, status, CAPTURE)?;
            }
            Happened::Failed => {
                let done = held.payment.fail(&delivery.seen(Outcome::Failed), at);
                permanent(&held.payment, done, status, FAIL)?;
            }
            Happened::Cancelled => {
                let intent = Kind::Intent.as_str();
                if event.kind != Kind::Intent || kind != Some(intent) {
                    return Ok(false);
                }
                let done = held.payment.cancel(at);
                permanent(&held.payment, done, None, CANCEL)?;
            }
            Happened::Disputed => {
                let dispute = event.dispute.as_ref();
                let dispute = dispute.ok_or_else(|| Trouble::of("a dispute without its terms"))?;
                let told = event.failure_code.as_deref();
                let source = delivery.source();
                more = held
                    .asides
                    .dispute(&held.payment, source, named, dispute, told)?;
                let is_inquiry = dispute.status.as_deref().is_some_and(paid::is_inquiry);
                if let Some((_, fact)) = &mut more
                    && dispute.withdrew == Some(false)
                    && !is_inquiry
                {
                    let id = fact["providerDisputeId"].as_str().unwrap_or_default();
                    // Its sellers paid for the refund, so nothing more is taken from them.
                    if held.paid()?.was_refunded_before(id) {
                        fact["fundsWithdrawn"] = false.into();
                    }
                }
            }
            Happened::Refunded => return self.refunded(held).await,
            Happened::FraudWarning => {
                let suspicion = event.suspicion.as_ref();
                let suspicion =
                    suspicion.ok_or_else(|| Trouble::of("a warning without a reason"))?;
                let source = delivery.source();
                let warned = held.asides.warn(&held.payment, source, named, suspicion);
                more = warned.map_err(|()| Trouble::Never(WARN))?;
            }
            Happened::ReviewOpened | Happened::ReviewClosed => {
                let suspicion = event.suspicion.as_ref();
                let suspicion =
                    suspicion.ok_or_else(|| Trouble::of("a review without a reason"))?;
                let source = delivery.source();
                let review =
                    held.asides
                        .review(&held.payment, source, event.happened, named, suspicion);
                let rule = if event.happened == Happened::ReviewOpened {
                    OPEN
                } else {
                    CLOSE
                };
                more = review.map_err(|()| Trouble::Never(rule))?;
            }
            _ => return Err(Trouble::of("nobody takes in this kind here")),
        }
        self.store(held, more).await?;
        if let Some(outcome) = outcome(event.happened) {
            let_go(self.db, &held.payment, outcome, at).await?;
        }
        Ok(true)
    }

    /// Saves the method it was paid with, where its buyer agreed to that. What everybody is told of it is stored before
    /// the capture is, as there.
    async fn keep_method(&mut self, buyer: &str) -> Result<(), Trouble> {
        let event = &self.delivery.event;
        let Some(method) = &event.method else {
            return Ok(());
        };
        let customer = match &method.customer {
            Some(customer) => Some(customer.clone()),
            None => {
                let rows = self.db.query(CUSTOMER, &[(&buyer, Type::TEXT)]).await?;
                rows.first().map(|row| column(row, 0)).transpose()?
            }
        };
        let Some(customer) = customer.filter(|customer: &String| !customer.is_empty()) else {
            return Ok(());
        };
        let saving = Saving {
            account: buyer,
            customer: &customer,
            grant: None,
            consent: event.consent.as_deref(),
            consent_text: Some(event.consent_text.as_deref().unwrap_or(CONSENT)),
            action: "payment-consent-saved",
        };
        self.save(method, saving).await?;
        self.publish(buyer).await
    }
}

/// The orders of a payment that ended can be paid for by another one.
pub(crate) async fn let_go(
    db: &mut Session,
    payment: &Payment,
    outcome: Outcome,
    at: &str,
) -> Result<(), DbError> {
    let status = match outcome {
        Outcome::Failed => "failed",
        Outcome::Cancelled => "released",
        _ => return Ok(()),
    };
    let of: [Param<'_>; 3] = [
        (&payment.id(), Type::TEXT),
        (&status, Type::TEXT),
        (&at, Type::TEXT),
    ];
    db.execute(FREE, &of).await?;
    Ok(())
}

/// Keeps the key that a payment was created under with the name Stripe gave it.
pub(crate) async fn keep_name(
    db: &mut Session,
    payment: &Payment,
    reference: &str,
) -> Result<(), DbError> {
    let operation = payment.branch.map(Branch::operation);
    let key = payment.recorded("operationKey").and_then(Value::as_str);
    let of: [Param<'_>; 6] = [
        (&key, Type::TEXT),
        (&operation, Type::TEXT),
        (&payment.buyer(), Type::TEXT),
        (&reference, Type::TEXT),
        (&payment.key(), Type::TEXT),
        (&payment.created_at(), Type::TEXT),
    ];
    db.execute(KEY, &of).await?;
    Ok(())
}

/// `holdOrdersAgain`: a payment that failed can be recorded as captured only while no other can collect for its
/// orders. False where one can.
pub(crate) async fn hold_again(
    db: &mut Session,
    payment: &Payment,
    at: &str,
) -> Result<bool, Trouble> {
    for order in payment.orders() {
        let of: [Param<'_>; 2] = [(&order, Type::TEXT), (&payment.buyer(), Type::TEXT)];
        for row in db.query(OF_ORDER, &of).await? {
            let id: String = column(&row, 0)?;
            if id == payment.id() {
                continue;
            }
            let other = match held(db, &id).await {
                Err(Trouble::Refused(_)) => None,
                other => other?,
            };
            let has_ended =
                |it: &Held| matches!(it.payment.status, Status::Failed | Status::Cancelled);
            if !other.as_ref().is_some_and(has_ended) {
                return Ok(false);
            }
        }
    }
    // One that began since then has reserved the orders.
    let own: Param<'_> = (&payment.id(), Type::TEXT);
    if !db.query(HELD, &[own]).await?.is_empty() {
        return Ok(false);
    }
    let of: [Param<'_>; 2] = [(&payment.id(), Type::TEXT), (&at, Type::TEXT)];
    db.execute(HOLD_AGAIN, &of).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(version: i64, kind: &str, payload: Value) -> Stored {
        Stored {
            id: format!("evt_{version}"),
            version,
            position: version,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    #[test]
    fn a_history_begins_once_and_is_of_one_payment() {
        let own = || json!({ "paymentId": "pay_1" });
        let captured = "payments.payment-captured";
        for (history, is_right) in [
            (vec![], true),
            (vec![(CREATED, own()), (captured, own())], true),
            (
                vec![(RECORDED, own()), (ATTACHED, own()), (CREATED, own())],
                true,
            ),
            // What has no payment's id is not looked at, but for the first.
            (vec![(CREATED, own()), (captured, json!({}))], true),
            (vec![(CREATED, json!({}))], false),
            (vec![(captured, own())], false),
            (vec![(CREATED, own()), (CREATED, own())], false),
            (vec![(RECORDED, own()), (CREATED, own())], false),
            (
                vec![
                    (CREATED, own()),
                    (captured, json!({ "paymentId": "pay_2" })),
                ],
                false,
            ),
            (
                vec![(CREATED, own()), (captured, json!({ "paymentId": null }))],
                false,
            ),
        ] {
            let kinds: Vec<&str> = history.iter().map(|(kind, _)| *kind).collect();
            let events = history.iter().zip(1..);
            let events: Vec<Stored> = events
                .map(|((kind, payload), version)| event(version, kind, payload.clone()))
                .collect();
            assert_eq!(is_whole(&events, "pay_1"), is_right, "{kinds:?}");
        }
    }
}
