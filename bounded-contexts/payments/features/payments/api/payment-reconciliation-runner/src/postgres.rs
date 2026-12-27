//! What another context's pass asks Payments and Stripe about a payment.
//!
//! Every transaction is on Payments' database, and none is open while Stripe is asked.
//! What Stripe said is recorded only against the payment as it stands by then.
use crate::{Payment, Reason, reason::reason};
use chase_sets_projection_runner::postgres::{
    Error, Handler, append::now, job::Write, steps::Steps,
};
use chase_sets_stripe::Stripe;
use std::time::Duration;

pub(crate) mod deadline;
mod payments;

pub use deadline::{BeforeDeadline, Unverified, reconcile_order_payment_before_deadline};

const PAYMENTS: &str = "payments";

/// Nothing is asked of Stripe later than this, and no answer to a question is awaited
/// after `ANSWERED`. What Stripe is told to do takes at most `chase_sets_stripe::LIMIT`
/// and so is over by then, and is recorded before the pass ends.
pub(crate) const ASKING: Duration = Duration::from_secs(45);
pub const ANSWERED: Duration = Duration::from_secs(55);

/// `transactionLock`: keeps everybody else from what the key names until the transaction
/// ends.
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))";
/// `markPaymentCreationReservationInactive`.
pub(crate) const RESERVATION_OVER: &str = "UPDATE payments_payment_creation_reservations
     SET status = $2::text, updated_at = $3::text::timestamptz
     WHERE payment_id = $1 AND status = 'active'";
/// Another payment that holds an order of the payment `$1`, or what it was made for, and
/// what lets `$1` hold them again (`restorePaymentCreationReservation`).
pub(crate) const HELD_BY_ANOTHER: &str = "SELECT other.payment_id
     FROM payments_payment_creation_reservations AS reservation
     JOIN payments_payment_creation_reservations AS other
       ON (other.buyer_account_id = reservation.buyer_account_id
           AND other.order_ids ?| ARRAY(SELECT jsonb_array_elements_text(reservation.order_ids)))
       OR (other.source_context = reservation.source_context
           AND other.source_reference_id = reservation.source_reference_id)
     WHERE reservation.payment_id = $1 AND other.payment_id <> $1 AND other.status = 'active'
     LIMIT 1";
pub(crate) const HOLD_AGAIN: &str = "UPDATE payments_payment_creation_reservations
     SET status = 'active', updated_at = $2::text::timestamptz
     WHERE payment_id = $1 AND status = 'failed'";
/// What is said of a payment that Stripe could not be asked about.
const LOOKUP: &str = "Provider payment lookup failed.";
pub(crate) const TIME_SPENT: Reason = reason("time-spent", LOOKUP);
/// Stripe did not answer, or answers nobody now (`isProcessorUnreachable`).
const UNREACHABLE: Reason = reason("stripe-unreachable", LOOKUP);
const BUSY: Reason = reason("stripe-busy", LOOKUP);
const UNAVAILABLE: Reason = reason("stripe-unavailable", LOOKUP);
/// The incumbent takes such an answer for none (`isProcessorUnreachable`'s `TypeError`).
const GARBLED: Reason = reason("stripe-unreadable", LOOKUP);
/// What is said of a record that no rule of the payment refused.
const COMMAND: &str = "Payment reconciliation command failed.";
const RECORD_REFUSED: Reason = reason("record-refused", COMMAND);
const RECORD_UNAVAILABLE: Reason = reason("record-unavailable", COMMAND);

/// Why nothing more is done about one thing.
pub(crate) enum Fault {
    /// It stays as it is for now.
    Left(Reason),
    /// The pass must end.
    Ends(Error),
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error {
            Error::Lease | Error::Drain => Self::Ends(error),
            Error::Handler | Error::State => Self::Left(RECORD_REFUSED),
            _ => Self::Left(RECORD_UNAVAILABLE),
        }
    }
}

impl From<chase_sets_stripe::Error> for Fault {
    fn from(error: chase_sets_stripe::Error) -> Self {
        use chase_sets_stripe::Error;
        let of = |code| reason(code, LOOKUP);
        Self::Left(match error {
            Error::Unreachable => UNREACHABLE,
            Error::Unreadable => GARBLED,
            Error::Refused(401 | 403) => of("stripe-refused-key"),
            Error::Refused(404) => of("missing-at-stripe"),
            Error::Refused(429) => BUSY,
            Error::Refused(500..) => UNAVAILABLE,
            Error::Refused(_) => of("stripe-refused"),
        })
    }
}

/// What a pass reaches Payments' database and Stripe through.
struct Reach<'p, 's> {
    steps: &'p mut Steps<'s>,
    stripe: &'p Stripe,
}

impl Reach<'_, '_> {
    /// One transaction on Payments' database, while this worker holds the job's lease.
    /// One that ends with a reason has written nothing.
    async fn on<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<Result<T, Reason>, Error>,
    ) -> Result<T, Fault> {
        self.steps.on(PAYMENTS, work).await?.map_err(Fault::Left)
    }

    fn may_ask(&self) -> Result<(), Fault> {
        if !self.steps.active() {
            Err(Fault::Ends(Error::Lease))
        } else if self.steps.elapsed() >= ASKING {
            Err(Fault::Left(TIME_SPENT))
        } else {
            Ok(())
        }
    }

    /// Asks Stripe something.
    async fn ask<T>(
        &self,
        question: impl AsyncFnOnce(&Stripe) -> Result<T, chase_sets_stripe::Error>,
    ) -> Result<T, Fault> {
        self.may_ask()?;
        let left = ANSWERED.saturating_sub(self.steps.elapsed());
        match tokio::time::timeout(left, question(self.stripe)).await {
            Ok(answer) => Ok(answer?),
            Err(_) => Err(Fault::Left(TIME_SPENT)),
        }
    }

    /// Has Stripe do something, and always waits for what came of it.
    async fn order<T>(
        &self,
        request: impl AsyncFnOnce(&Stripe) -> Result<T, chase_sets_stripe::Error>,
    ) -> Result<Result<T, chase_sets_stripe::Error>, Fault> {
        self.may_ask()?;
        Ok(request(self.stripe).await)
    }
}

async fn lock(handler: &Handler<'_>, key: &str) -> Result<(), Error> {
    let lock = handler.prepare(LOCK).await?;
    let key = format!("payments:{key}");
    handler.query(&lock, &[&key]).await.map(drop)
}

/// A payment, as its stream has it.
struct Held {
    stream: String,
    length: usize,
    payment: Payment,
}

impl Held {
    /// The payment `id`, or a reason when its facts make none. None if nobody has recorded
    /// anything of it. Only under its `lock` does it stay so.
    async fn read(handler: &Handler<'_>, id: &str) -> Result<Result<Option<Self>, Reason>, Error> {
        let stream = format!("payments.payment-{id}");
        let history = handler.target_stream(&stream).await?;
        Ok(Payment::read(&history).map(|payment| {
            payment.map(|payment| Self {
                stream,
                length: history.len(),
                payment,
            })
        }))
    }

    /// Appends what was decided, if that was anything.
    async fn record(&mut self, handler: &mut Handler<'_>) -> Result<(), Error> {
        let write = Write {
            stream: self.stream.clone(),
            length: self.length,
            events: std::mem::take(&mut self.payment.decided),
        };
        handler.append_as_system(vec![write]).await.map(drop)
    }

    /// Lets the orders of a payment that will not be made be paid with another.
    async fn free(&self, handler: &Handler<'_>, status: &str, at: &str) -> Result<(), Error> {
        let over = handler.prepare(RESERVATION_OVER).await?;
        let id = self.payment.id();
        handler.execute(&over, &[&id, &status, &at]).await.map(drop)
    }
}
