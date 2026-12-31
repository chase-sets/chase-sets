//! Payments that Stripe was, or was about to be, asked to create, and whose answer nobody
//! has recorded (`createPaymentCreationRecovery`).
//!
//! Stripe is sent the request again, with the key and the body that were first sent, while
//! it still knows the key. Then, or when that does not say what became of the payment, it is
//! looked for.
use super::{
    Error, Fault, Handler, Held, PAYMENTS, Reach, TIME_SPENT, Tally, lock, now, record_key,
    wallet::{Need, acknowledge},
};
use crate::{
    Branch, Credit, ON_ITS_WAY_MS, Payment, RESENDING_MS, Reason, SEARCH_BEHIND_MS, Status,
    reason::reason, replay,
};
use chase_sets_stripe::{
    creation::{Created, Request},
    payments::{self, Outcome},
};
use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};

/// `claimPaymentCreations`, for the next one alone, and none of those this pass had already.
pub(crate) const CLAIM: &str = "WITH candidates AS (
       SELECT operation.operation_key
       FROM payments_provider_operations AS operation
       JOIN payments_work_claims AS claim ON claim.entity_id = operation.operation_key
         AND claim.work_kind = 'payment-creation'
       WHERE operation.creation_protocol = 'record-before-send' AND operation.status = 'pending'
         AND claim.claim_expires_at <= clock_timestamp()
         AND operation.operation_key <> ALL($2::text[])
       ORDER BY claim.claim_expires_at, operation.operation_key
       LIMIT 1 FOR UPDATE OF claim SKIP LOCKED
     ), claimed AS (
       UPDATE payments_work_claims AS claim
       SET owner_id = $1, claim_expires_at = clock_timestamp() + interval '120 seconds',
           attempts = attempts + 1, updated_at = clock_timestamp()
       FROM candidates WHERE claim.work_kind = 'payment-creation' AND claim.entity_id = candidates.operation_key
       RETURNING claim.entity_id
     )
     SELECT operation_key, payment_id FROM payments_provider_operations
     WHERE operation_key IN (SELECT entity_id FROM claimed)";
/// `lockPaymentCreationClaim`.
pub(crate) const HOLD: &str =
    "SELECT operation.provider_name, operation.operation_kind, operation.idempotency_key,
       floor(extract(epoch FROM operation.creation_replay_blocked_at) * 1000)::bigint,
       floor(extract(epoch FROM claim.claim_expires_at) * 1000)::bigint,
       operation.inline_dispatched_at IS NOT NULL
     FROM payments_provider_operations AS operation
     JOIN payments_work_claims AS claim ON claim.entity_id = operation.operation_key
       AND claim.work_kind = 'payment-creation'
     WHERE operation.operation_key = $1 AND operation.payment_id = $2 AND claim.owner_id = $3
       AND claim.claim_expires_at > clock_timestamp()
       AND operation.creation_protocol = 'record-before-send' AND operation.status = 'pending'
     FOR UPDATE OF claim";
/// The saved payment method is still what it was when the payment was asked for, and may
/// still be used (`dispatch`).
pub(crate) const USABLE: &str = "SELECT EXISTS (
       SELECT FROM payments_saved_checkout_instruments
       WHERE account_id = $1 AND instrument_id = $2 AND removed_at IS NULL AND readiness = 'ready'
         AND consent_id IS NOT DISTINCT FROM $3 AND agent_grant_id IS NOT DISTINCT FROM $4)
     AND NOT EXISTS (
       SELECT FROM payments_revoked_agent_grants WHERE account_id = $1 AND agent_grant_id = $4)";
/// `blockPaymentCreationReplay`.
pub(crate) const BLOCK: &str = "UPDATE payments_provider_operations SET creation_replay_blocked_at = clock_timestamp()
     WHERE operation_key = $1 AND payment_id = $2 AND idempotency_key = $3
       AND creation_protocol = 'record-before-send' AND status = 'pending' AND creation_replay_blocked_at IS NULL";
/// The two statements of `finishPaymentCreationRun`.
pub(crate) const FINISH: &str = "UPDATE payments_provider_operations SET
       status = CASE WHEN $2 = 'retry' THEN status ELSE $2 END,
       provider_object_reference = $3,
       creation_failures = CASE WHEN $2 = 'retry' THEN LEAST(3, creation_failures + 1) ELSE creation_failures END,
       completed_at = CASE WHEN $2 = 'retry' THEN NULL ELSE clock_timestamp() END,
       updated_at = clock_timestamp()
     WHERE operation_key = $1 AND status = 'pending' RETURNING creation_failures";
pub(crate) const LET_GO: &str =
    "UPDATE payments_work_claims SET claim_expires_at = clock_timestamp()
     WHERE work_kind = 'payment-creation' AND entity_id = $1";
const GIVE_UP: &str =
    "Payment creation or wallet acknowledgement is unresolved after three reconciliation attempts.";
const UNACKNOWLEDGED: &str = "Payment creation reconciliation did not acknowledge its local work.";
const NOT_FOUND: Reason = reason("creation-not-found", GIVE_UP);
const NOT_REPEATED: Reason = reason("creation-not-repeatable", GIVE_UP);
const UNCLEAR: Reason = reason("creation-unclear", GIVE_UP);
const UNCERTAIN: Reason = reason("creation-uncertain", GIVE_UP);
const BLOCKED: Reason = reason("creation-refused", GIVE_UP);
const WINDOW: Reason = reason("evidence-window-open", GIVE_UP);
const CREDIT: Reason = reason("credit-unclear", GIVE_UP);

/// Room for a clock at Stripe that differs from this one, and for a last request at the end
/// of the time for it, in seconds (`CREATED_CLOCK_MARGIN_MS`).
const MARGIN: i64 = 5 * 60;

/// A creation this pass has claimed.
struct Work {
    key: String,
    payment: String,
    owner: String,
}

/// How a creation was left.
struct Left {
    /// Whether it is over.
    over: bool,
    /// Whether this did anything about its payment.
    acted: bool,
    /// How often it was left open, once that is counted.
    failures: i32,
    why: Option<Reason>,
}

pub(super) async fn settle(reach: &mut Reach<'_, '_>, tally: &mut Tally) -> Result<(), Error> {
    let mint = async |handler: &mut Handler<'_>| handler.mint("claim").await;
    let owner = reach.steps.on(PAYMENTS, mint).await?;
    let mut had: Vec<String> = Vec::new();
    for started in 0..100 {
        if !reach.starts(started, super::CREATING) {
            break;
        }
        let claim = async |handler: &mut Handler<'_>| {
            let claim = handler.prepare(CLAIM).await?;
            let rows = handler.query(&claim, &[&owner, &had]).await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            Ok(Some(Work {
                key: row.try_get(0).map_err(|_| Error::State)?,
                payment: row.try_get(1).map_err(|_| Error::State)?,
                owner: owner.clone(),
            }))
        };
        let Some(work) = reach.steps.on(PAYMENTS, claim).await? else {
            break;
        };
        had.push(work.key.clone());
        tally.due += 1;
        tally.operations += 1;
        let (key, payment) = (&work.key, &work.payment);
        let told = json!({
            "kind": "provider-operation",
            "payment_id": payment,
            "operation_key": key,
        });
        match reconcile(reach, &work).await {
            // It is another's by now.
            Ok(None) => {}
            Ok(Some(left)) => {
                tally.resolved += u64::from(left.over);
                match left.why {
                    None => tally.done(left.acted),
                    Some(reason) if left.failures == 3 => tally.tell(payment, told, reason),
                    Some(reason) => tally.left(payment, reason),
                }
            }
            Err(fault) => match fault.said(UNACKNOWLEDGED) {
                Fault::Left(reason) => tally.tell(payment, told, reason),
                Fault::Ends(error) => return Err(error),
            },
        }
    }
    Ok(())
}

/// The payment of a claimed creation, which nobody else can touch until the transaction
/// ends (`withClaim`).
struct Claimed {
    held: Held,
    /// Since when it may not be asked for again, in milliseconds.
    blocked: Option<i64>,
    /// Until when it is this pass's, in milliseconds.
    until: i64,
    /// Whether a new card's request was marked as sent, which happens before it is.
    sent: bool,
}

impl Claimed {
    /// A new card is sent once, by the request that holds the claim, after it marked it as sent. One that is
    /// not marked was therefore never sent, and nobody but this pass may mark it now.
    fn never_sent(&self) -> bool {
        self.held.payment.branch == Some(Branch::Inline) && !self.sent
    }
}

impl Work {
    /// None when it is no longer this pass's, is over, or is not of its payment.
    async fn hold(&self, handler: &Handler<'_>) -> Result<Result<Option<Claimed>, Reason>, Error> {
        lock(handler, &format!("payment:{}", self.payment)).await?;
        let hold = handler.prepare(HOLD).await?;
        let rows = handler
            .query(&hold, &[&self.key, &self.payment, &self.owner])
            .await?;
        let Some(row) = rows.first() else {
            return Ok(Ok(None));
        };
        let of = |at| row.try_get::<_, &str>(at).map_err(|_| Error::State);
        let (provider, kind, wire) = (of(0)?, of(1)?, of(2)?);
        let held = match Held::read(handler, &self.payment).await? {
            Ok(held) => held,
            Err(reason) => return Ok(Err(reason)),
        };
        let own = |held: &Held| held.payment.created_by(&self.key, provider, kind, wire);
        let Some(held) = held.filter(own) else {
            return Ok(Ok(None));
        };
        Ok(Ok(Some(Claimed {
            held,
            blocked: row.try_get(3).map_err(|_| Error::State)?,
            until: row.try_get(4).map_err(|_| Error::State)?,
            sent: row.try_get(5).map_err(|_| Error::State)?,
        })))
    }

    /// Ends this pass's work on it (`finishPaymentCreationRun`). How often it was left.
    async fn finish(
        &self,
        handler: &Handler<'_>,
        outcome: &str,
        reference: Option<&str>,
    ) -> Result<i32, Error> {
        let finish = handler.prepare(FINISH).await?;
        let rows = handler
            .query(&finish, &[&self.key, &outcome, &reference])
            .await?;
        let let_go = handler.prepare(LET_GO).await?;
        handler.execute(&let_go, &[&self.key]).await?;
        let failures = rows.first().map_or(Ok(0), |row| row.try_get(0));
        failures.map_err(|_| Error::State)
    }
}

async fn reconcile(reach: &mut Reach<'_, '_>, work: &Work) -> Result<Option<Left>, Fault> {
    let read = async |handler: &mut Handler<'_>| work.hold(handler).await;
    let Some(claimed) = reach.on(read).await? else {
        return Ok(None);
    };
    let (never_sent, blocked) = (claimed.never_sent(), claimed.blocked);
    let payment = claimed.held.payment;
    let mut acted = false;
    let mut why = None;
    if payment.status == Status::ProviderPending {
        let made = match payment.branch {
            Some(Branch::Balance) => attach(reach, work, None).await,
            _ if never_sent => reject(reach, work, Ended::NeverSent).await,
            _ => find_out(reach, work, &payment, blocked).await,
        };
        match made {
            Ok(()) => acted = true,
            // The claim runs out by itself, and nothing is known to have failed.
            Err(Fault::Left(reason)) if reason.code == TIME_SPENT.code => {
                return Ok(Some(Left {
                    over: false,
                    acted,
                    failures: 0,
                    why: Some(reason),
                }));
            }
            Err(fault) => match fault.said(GIVE_UP) {
                Fault::Left(reason) => why = Some(reason),
                ends => return Err(ends),
            },
        }
    }
    conclude(reach, work, acted, why).await
}

/// Has Stripe make a payment or say what it made of it, and records that. Otherwise a
/// reason why nobody knows.
///
/// A payment with a saved method that Stripe refused and that is not there never will be, and
/// ends. That is known at once from a request that Stripe calls invalid, for it repeats the
/// first answer to a key, and otherwise once its search cannot be behind any more.
async fn find_out(
    reach: &mut Reach<'_, '_>,
    work: &Work,
    payment: &Payment,
    blocked: Option<i64>,
) -> Result<(), Fault> {
    let mut refused = blocked.is_some_and(|since| clock() >= since + SEARCH_BEHIND_MS);
    let why = match send(reach, work, payment, &mut refused).await {
        Err(Fault::Left(reason)) if reason.code != TIME_SPENT.code => reason,
        sent => return sent,
    };
    let Some(seen) = look_up(reach, payment).await? else {
        // A look for a session also finds none when it is not sure.
        return match payment.branch {
            Some(Branch::Saved) if refused => reject(reach, work, Ended::Invalid).await,
            _ => Err(Fault::Left(why)),
        };
    };
    if payment.made(&seen) && payment.amount_mismatch(&seen).is_none() {
        attach(reach, work, Some(&seen)).await
    } else {
        Err(Fault::Left(UNCLEAR))
    }
}

/// Sends the request for a payment again and records what came of it. A reason when that
/// may not be done, or does not say what became of the payment. `refused` is set when Stripe
/// has now said that it made none.
async fn send(
    reach: &mut Reach<'_, '_>,
    work: &Work,
    payment: &Payment,
    refused: &mut bool,
) -> Result<(), Fault> {
    let (request, until) = reach
        .on(async |handler: &mut Handler<'_>| permit(handler, work).await)
        .await?;
    if reach.steps.evidence_window_open().await? {
        return Err(Fault::Left(WINDOW));
    }
    let key = payment.key();
    if clock() >= until {
        return Err(Fault::Left(NOT_REPEATED));
    }
    let answer = reach.order(async |stripe| stripe.create(&request, key).await);
    match answer.await? {
        Ok(Created::Made(made)) if payment.made(&made) && !payment.other_money(&made) => {
            attach(reach, work, Some(&made)).await
        }
        Ok(Created::Made(_)) => Err(Fault::Left(UNCLEAR)),
        Ok(Created::Declined(reference)) => reject(reach, work, Ended::Declined(&reference)).await,
        // An earlier one may have been taken.
        Ok(Created::NotTaken { invalid }) => {
            let block = async |handler: &mut Handler<'_>| {
                lock(handler, &format!("payment:{}", work.payment)).await?;
                let block = handler.prepare(BLOCK).await?;
                handler
                    .execute(&block, &[&work.key, &work.payment, &key])
                    .await
                    .map(|_| Ok(()))
            };
            reach.keep(block).await?;
            // Until then the first request may not have reached Stripe.
            let arrived = |asked| clock() >= asked + ON_ITS_WAY_MS;
            *refused = invalid && payment.asked_ms().is_some_and(arrived);
            Err(Fault::Left(BLOCKED))
        }
        // It may have made the payment.
        Err(_) => Err(Fault::Left(UNCERTAIN)),
    }
}

/// What Stripe has of a payment whose creation nobody has recorded, as it stands now
/// (`findCreated`). It is recorded without the secret that a buyer confirms it with, which
/// only the answer to the request itself gives.
async fn look_up(
    reach: &Reach<'_, '_>,
    payment: &Payment,
) -> Result<Option<payments::Payment>, Fault> {
    let id = payment.id();
    if payment.branch != Some(Branch::Session) {
        let seen = reach.ask(async |stripe| stripe.standing_for(id).await);
        return Ok(seen.await?.map(|mut seen| {
            seen.client_secret = None;
            seen
        }));
    }
    // While it may still be sent again, one that is not there yet proves nothing.
    let asked = payment.asked_ms().ok_or(Fault::Left(UNCLEAR))?;
    if clock() < asked + RESENDING_MS {
        return Ok(None);
    }
    // Whole seconds, with every part of the time in them.
    let (from, until) = (
        asked / 1000 - MARGIN,
        (asked + RESENDING_MS + 999) / 1000 + MARGIN,
    );
    let found = reach.ask(async |stripe| stripe.session_for(id, from, until).await);
    let Some(session) = found.await? else {
        return Ok(None);
    };
    let seen = reach.ask(async |stripe| stripe.standing(&session.reference).await);
    // One that has ended is recorded as waiting. The look at the payment that follows
    // records how it ended.
    Ok(seen.await?.map(|mut seen| {
        (seen.client_secret, seen.redirect_url) = (None, None);
        if matches!(seen.outcome, Outcome::Failed | Outcome::Cancelled) {
            seen.outcome = Outcome::Pending;
        }
        seen
    }))
}

/// The request to send again, and until when it may be (`dispatch`). A reason when it may
/// not be, and then no more is known of the payment than that Stripe was asked.
async fn permit(
    handler: &mut Handler<'_>,
    work: &Work,
) -> Result<Result<(Request, i64), Reason>, Error> {
    let claimed = match work.hold(handler).await? {
        Ok(Some(claimed)) if claimed.blocked.is_none() => claimed,
        Ok(_) => return Ok(Err(NOT_REPEATED)),
        Err(reason) => return Ok(Err(reason)),
    };
    let payment = &claimed.held.payment;
    let Some(request) = replay::request(payment) else {
        return Ok(Err(NOT_REPEATED));
    };
    let until = payment.repeatable_until(&replay::digest(&request));
    let until = until.map(|until| until.min(claimed.until));
    let Some(until) = until.filter(|until| clock() < *until) else {
        return Ok(Err(NOT_REPEATED));
    };
    if let Some(saved) = payment.instrument() {
        let usable = handler.prepare(USABLE).await?;
        let (buyer, id) = (payment.buyer(), saved.id);
        let rows = handler
            .query(&usable, &[&buyer, &id, &saved.consent, &saved.grant])
            .await?;
        let row = rows.first().ok_or(Error::State)?;
        if !row.try_get(0).map_err(|_| Error::State)? {
            return Ok(Err(NOT_REPEATED));
        }
    }
    Ok(Ok((request, until)))
}

/// Records what Stripe made (`attachPaymentCreation`), or that wallet credit pays for all
/// of it. Somebody else may have done so by now, which is as good.
async fn attach(
    reach: &mut Reach<'_, '_>,
    work: &Work,
    made: Option<&payments::Payment>,
) -> Result<(), Fault> {
    let at = now()?;
    let attach = async |handler: &mut Handler<'_>| {
        let mut held = match work.hold(handler).await? {
            Ok(Some(claimed)) => claimed.held,
            Ok(None) => return Ok(Err(NOT_FOUND)),
            Err(reason) => return Ok(Err(reason)),
        };
        let payment = &mut held.payment;
        if payment.status != Status::ProviderPending {
            return Ok(Ok(()));
        }
        let attached = match made {
            Some(made) => payment.attach(made, &at),
            None => payment.attach_credit(&at),
        };
        if let Err(reason) = attached {
            return Ok(Err(reason));
        }
        held.record(handler).await?;
        match held.payment.status {
            Status::Failed => held.free(handler, "failed", &at).await?,
            Status::Cancelled => held.free(handler, "released", &at).await?,
            _ => {}
        }
        let payment = &held.payment;
        let kind = payment.branch.map_or("", Branch::operation);
        let reference = payment.reference().unwrap_or_default();
        record_key(
            handler,
            [&work.key, kind],
            Some(payment.buyer()),
            reference,
            payment.key(),
            payment.created_at(),
        )
        .await
        .map(Ok)
    };
    reach.keep(attach).await
}

/// Why there is no payment.
#[derive(Clone, Copy)]
enum Ended<'a> {
    /// Nothing was ever sent.
    NeverSent,
    /// The card was declined, and Stripe kept this of it.
    Declined(&'a str),
    /// Stripe refused the request for a saved method, and has no payment.
    Invalid,
}

/// Records that there is no payment.
async fn reject(reach: &mut Reach<'_, '_>, work: &Work, ended: Ended<'_>) -> Result<(), Fault> {
    let at = now()?;
    let reject = async |handler: &mut Handler<'_>| {
        let claimed = match work.hold(handler).await? {
            Ok(Some(claimed)) => claimed,
            Ok(None) => return Ok(Err(NOT_FOUND)),
            Err(reason) => return Ok(Err(reason)),
        };
        if claimed.held.payment.status != Status::ProviderPending {
            return Ok(Ok(()));
        }
        let never_sent = claimed.never_sent();
        let mut held = claimed.held;
        let payment = &mut held.payment;
        let rejected = match ended {
            Ended::Declined(reference) => payment.reject(Some(reference), &at),
            Ended::NeverSent if never_sent => payment.reject(None, &at),
            Ended::Invalid
                if payment.branch == Some(Branch::Saved) && payment.reference().is_none() =>
            {
                payment.reject_invalid(&at)
            }
            // What may have been sent is never taken for what was not.
            _ => Err(UNCERTAIN),
        };
        if let Err(reason) = rejected {
            return Ok(Err(reason));
        }
        held.record(handler).await?;
        held.free(handler, "failed", &at).await.map(Ok)
    };
    reach.keep(reject).await
}

/// Has Settlement acknowledge what became of the payment, then ends the work on it
/// (`settleWallet`). Payments' part of that is read again once Settlement has answered,
/// for the payment can have moved on meanwhile. `open` says why nobody knows what Stripe
/// made of it, if that is so.
async fn conclude(
    reach: &mut Reach<'_, '_>,
    work: &Work,
    acted: bool,
    open: Option<Reason>,
) -> Result<Option<Left>, Fault> {
    let mut acknowledged = None;
    let mut refused = None;
    for round in 0..3 {
        let end = async |handler: &mut Handler<'_>| {
            let held = match work.hold(handler).await? {
                Ok(Some(claimed)) => claimed.held,
                Ok(None) => return Ok(Ok(Step::Lost)),
                Err(reason) => return Ok(Err(reason)),
            };
            let payment = &held.payment;
            let pending = payment.status == Status::ProviderPending;
            let credit = match payment.credit() {
                _ if pending => Credit::Unclear,
                Ok(credit) => credit,
                Err(reason) => return Ok(Err(reason)),
            };
            let over = credit == Credit::Unused || acknowledged == Some(credit);
            let need = match credit {
                Credit::Release => Some(Need::Release),
                Credit::Expire => Some(Need::Expire),
                Credit::Ended(reason) => Some(Need::Ended(reason)),
                Credit::Unused | Credit::Unclear => None,
            };
            if let (Some(need), false, true) = (need, over, refused.is_none() && round < 2) {
                return Ok(Ok(Step::Ask(credit, need, payment.buyer().to_owned())));
            }
            let outcome = match (over, payment.rejected()) {
                (true, true) => "failed",
                (true, false) => "succeeded",
                (false, _) => "retry",
            };
            let finished = work.finish(handler, outcome, payment.reference());
            Ok(Ok(Step::Over(over, finished.await?)))
        };
        match reach.keep(end).await? {
            Step::Lost => return Ok(None),
            Step::Over(over, failures) => {
                let why = (!over).then(|| refused.or(open).unwrap_or(CREDIT));
                return Ok(Some(Left {
                    over,
                    acted,
                    failures,
                    why,
                }));
            }
            Step::Ask(credit, need, buyer) => {
                match acknowledge(reach, &work.payment, &buyer, need).await {
                    Ok(()) => acknowledged = Some(credit),
                    Err(fault) => match fault.said(GIVE_UP) {
                        Fault::Left(reason) => refused = Some(reason),
                        ends => return Err(ends),
                    },
                }
            }
        }
    }
    Err(Fault::Left(CREDIT))
}

/// What is left of a creation once its payment is read.
enum Step {
    /// It is another's by now.
    Lost,
    /// Settlement has yet to do something about the credit of this buyer.
    Ask(Credit, Need, String),
    /// The work on it ended, with nothing left to do or as often as it says.
    Over(bool, i32),
}

/// `Date.now()`.
pub(super) fn clock() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(i64::MAX, |since| since.as_millis() as i64)
}
