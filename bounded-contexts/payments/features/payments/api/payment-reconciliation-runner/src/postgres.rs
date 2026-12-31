//! One leased pass of the job: what it takes up, in what order, and for how long.
//!
//! Every transaction of it is on one database, and none is open while Stripe is asked.
//! What Stripe said is recorded only against the payment as it stands by then.
use crate::{Payment, Reason, reason::reason};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::{Schedule, Write},
    steps::{Steps, run_steps_fenced},
    sweeps::Failed,
};
use chase_sets_stripe::Stripe;
use serde_json::{Value, json};
use std::{num::NonZeroU32, time::Duration};

pub(crate) mod creations;
pub(crate) mod deadline;
pub(crate) mod operations;
mod payments;
pub(crate) mod refunds;
pub(crate) mod reservations;
mod wallet;

pub use deadline::{BeforeDeadline, Unverified, reconcile_order_payment_before_deadline};

const PAYMENTS: &str = "payments";
const SETTLEMENT: &str = "settlement";
/// The context this job opens beyond its own, for the wallet credit a payment uses.
pub const FURTHER: &[&str] = &[SETTLEMENT];

/// When what comes before a pass begins on nothing more, and when it is given up.
const LOOKING: Duration = Duration::from_secs(15);
const LOOKED: Duration = Duration::from_secs(35);
/// When each part of a pass starts on nothing more, so that the parts after it have their
/// turn. The first of each part starts even so.
pub(crate) const RESERVING: Duration = Duration::from_secs(10);
pub(crate) const CREATING: Duration = Duration::from_secs(15);
pub(crate) const PAYING: Duration = Duration::from_secs(35);
/// Nothing is asked of Stripe later than this, and no answer to a question is awaited
/// after `ANSWERED`. What Stripe is told to do takes at most `chase_sets_stripe::LIMIT`
/// and so is over by then, and is recorded before the pass ends.
pub(crate) const ASKING: Duration = Duration::from_secs(45);
pub const ANSWERED: Duration = Duration::from_secs(55);

/// Public so the host's registry reads its schedule.
pub struct PaymentReconciliation;

impl PaymentReconciliation {
    pub const SCHEDULE: Schedule = Schedule {
        name: "payments.reconciliation",
        target: PAYMENTS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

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
/// `recordPaymentProviderIdempotencyKey`.
pub(crate) const RECORD_KEY: &str = "INSERT INTO payments_provider_idempotency_keys (
       operation_key, provider_name, operation_kind, account_id, provider_object_reference,
       idempotency_key, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::text::timestamptz)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         provider_object_reference = EXCLUDED.provider_object_reference,
         idempotency_key = EXCLUDED.idempotency_key";
/// `recordPaymentReconciliationRun`.
pub(crate) const RECORD_RUN: &str = "INSERT INTO payments_reconciliation_runs (
       reconciliation_run_id, kind, checked_count, attention_count, status, summary,
       started_at, completed_at
     ) VALUES ($1, 'payments', $2::int, $3::int, $4, $5::text::jsonb,
       $6::text::timestamptz, $7::text::timestamptz)
     ON CONFLICT (reconciliation_run_id) DO NOTHING";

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

/// One leased pass of `payments.reconciliation`. The host names the Stripe account
/// (`chase_sets_stripe::keep`) and Settlement's database (`contexts::keep`) before the
/// first.
///
/// Of the pass it returns, `due` counts what it found unsettled, `ran` what it left
/// nothing to do about for now and `acted` those of them it recorded something of.
/// `failed` names each other one it reached with what keeps it open.
pub async fn run_payment_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let nothing = async |_: &Stripe, _: &dyn Fn() -> bool| Ok(First::default());
    run_payment_reconciliation_after(interval_ms, target, control, owner, nothing).await
}

/// What was done before a pass, counted with it.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct First {
    pub due: u64,
    pub ran: u64,
    pub acted: u64,
    /// Each thing that is left open, with why.
    pub left: Vec<(String, String)>,
}

/// `run_payment_reconciliation`, with work before it that has no transaction of the pass's own. `first` begins on nothing
/// more once what it is given says so, and must be safe to be dropped at any await and to be done again: it is given up
/// where it takes too long. An error of it ends the pass, and what it leaves open does not.
pub async fn run_payment_reconciliation_after(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    first: impl AsyncFnOnce(&Stripe, &dyn Fn() -> bool) -> Result<First, Error>,
) -> Result<Done, Error> {
    let stripe = chase_sets_stripe::kept().ok_or(Error::Session)?;
    let reconciliation = async |steps: &mut Steps<'_>| {
        let mut tally = Tally::default();
        let goes_on = || steps.active() && steps.elapsed() < LOOKING;
        let left = LOOKED.saturating_sub(steps.elapsed());
        match tokio::time::timeout(left, first(stripe, &goes_on)).await {
            Ok(done) => tally.begin(done?),
            Err(_) => {
                tally.due += 1;
                tally.left("first", TIME_SPENT);
            }
        }
        let started = now()?;
        let mut reach = Reach { steps, stripe };
        reservations::retire(&mut reach, &mut tally).await?;
        creations::settle(&mut reach, &mut tally).await?;
        payments::settle(&mut reach, owner, &mut tally).await?;
        let reported = operations::settle(&mut reach, owner, &mut tally).await?;
        refunds::report(&mut reach, &reported, &mut tally).await?;
        reach
            .steps
            .on(PAYMENTS, async |handler: &mut Handler<'_>| {
                tally.record(handler, &started).await
            })
            .await?;
        Ok(Done {
            pass: JobPass::Ran {
                due: tally.due,
                ran: tally.ran,
                acted: tally.acted,
            },
            failed: tally.failed,
            amounts: Vec::new(),
        })
    };
    run_steps_fenced(
        &PaymentReconciliation::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        reconciliation,
    )
    .await
}

/// What a pass did, as its run row and the worker's log tell it.
#[derive(Default)]
struct Tally {
    due: u64,
    ran: u64,
    acted: u64,
    failed: Vec<Failed>,
    /// The payments it looked at.
    payments: Vec<String>,
    /// Those of them, and of its operations, whose payment it recorded something of.
    repaired: u64,
    /// The operations it looked at, creations included, and those that are over.
    operations: u64,
    resolved: u64,
    /// `PaymentReconciliationAttentionItem`s.
    attention: Vec<Value>,
}

/// `item` as the worker can read it in a job's reply. An operation's key has colons.
pub(crate) fn named(item: &str) -> String {
    let read = |of: char| of.is_ascii_alphanumeric() || matches!(of, '.' | '_' | '-');
    item.chars()
        .map(|of| if read(of) { of } else { '.' })
        .take(96)
        .collect()
}

impl Tally {
    fn begin(&mut self, first: First) {
        self.due += first.due;
        self.ran += first.ran;
        self.acted += first.acted;
        let left = first.left.into_iter().map(|(item, code)| Failed {
            item: named(&item),
            code: Some(code),
        });
        self.failed.extend(left);
    }

    /// Nothing is left to do about one thing for now.
    fn done(&mut self, acted: bool) {
        self.ran += 1;
        self.acted += u64::from(acted);
    }

    /// Something keeps `item` open that nobody has to look at yet.
    fn left(&mut self, item: &str, reason: Reason) {
        self.failed.push(Failed {
            item: named(item),
            code: Some(reason.code.to_owned()),
        });
    }

    /// Something keeps `item` open that an operator is told of, in what `told` says.
    fn tell(&mut self, item: &str, told: Value, reason: Reason) {
        self.tell_in(item, told, reason, reason.words.to_owned());
    }

    /// `tell`, in other `words` than the reason's.
    fn tell_in(&mut self, item: &str, mut told: Value, reason: Reason, words: String) {
        self.left(item, reason);
        told["reason"] = words.into();
        self.attention.push(told);
    }

    async fn record(&self, handler: &mut Handler<'_>, started: &str) -> Result<(), Error> {
        let (checked, attention) = (self.payments.len() as i32, self.attention.len() as i32);
        let status = match attention {
            0 => "completed",
            _ => "attention-required",
        };
        let summary = json!({
            "checked": checked,
            "repaired": self.repaired,
            "attention": attention,
            "payment_ids": self.payments,
            "provider_operations_checked": self.operations,
            "provider_operations_resolved": self.resolved,
            "attention_items": self.attention,
        });
        let id = handler.mint("rec").await?;
        let record = handler.prepare(RECORD_RUN).await?;
        let (summary, completed) = (summary.to_string(), now()?);
        handler
            .execute(
                &record,
                &[
                    &id, &checked, &attention, &status, &summary, &started, &completed,
                ],
            )
            .await
            .map(drop)
    }
}

/// Why nothing more is done about one thing.
pub(crate) enum Fault {
    /// It is left to another pass.
    Left(Reason),
    /// The pass must end.
    Ends(Error),
}

impl Fault {
    /// The same, in other words when it is only this one thing that is left.
    fn said(self, words: &'static str) -> Self {
        match self {
            Self::Left(reason) => Self::Left(Reason { words, ..reason }),
            ends => ends,
        }
    }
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

/// What a pass reaches its databases and Stripe through.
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

    /// `on`, whether or not the lease is still held, for what Stripe has already done.
    async fn keep<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<Result<T, Reason>, Error>,
    ) -> Result<T, Fault> {
        self.steps
            .settle(PAYMENTS, work)
            .await?
            .map_err(Fault::Left)
    }

    /// Whether a part of the pass that ends at `end` starts on one thing more, having
    /// started on `started` so far.
    fn starts(&self, started: usize, end: Duration) -> bool {
        let elapsed = self.steps.elapsed();
        elapsed < end || (started == 0 && elapsed < ASKING)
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
    async fn order<T>(&self, request: impl AsyncFnOnce(&Stripe) -> T) -> Result<T, Fault> {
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

    /// Appends what was decided. Whether that was anything.
    async fn record(&mut self, handler: &mut Handler<'_>) -> Result<bool, Error> {
        let write = Write {
            stream: self.stream.clone(),
            length: self.length,
            events: std::mem::take(&mut self.payment.decided),
        };
        handler.append_as_system(vec![write]).await
    }

    /// Lets the orders of a payment that will not be made be paid with another.
    async fn free(&self, handler: &Handler<'_>, status: &str, at: &str) -> Result<(), Error> {
        let over = handler.prepare(RESERVATION_OVER).await?;
        let id = self.payment.id();
        handler.execute(&over, &[&id, &status, &at]).await.map(drop)
    }
}

/// Records what came of an operation, of a key and a kind, and the key Stripe knows it by.
async fn record_key(
    handler: &Handler<'_>,
    operation: [&str; 2],
    account: Option<&str>,
    reference: &str,
    idempotency_key: &str,
    at: &str,
) -> Result<(), Error> {
    let [key, kind] = operation;
    let record = handler.prepare(RECORD_KEY).await?;
    handler
        .execute(
            &record,
            &[
                &key,
                &crate::STRIPE,
                &kind,
                &account,
                &reference,
                &idempotency_key,
                &at,
            ],
        )
        .await
        .map(drop)
}
