use crate::{
    Answer, Funding, Refused, Seen,
    refund::{
        How, NO_AUTHORITY, Next, REFUSED_BY_AUTHORITY, UNKNOWN_AT_PROVIDER, UNPROVEN, definite,
    },
};
use chase_sets_payments_wallet_funding_runner::{FUNDING_STREAM, REFUND_FAILED, REFUNDED};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::{Schedule, Write},
    steps::{Fault, Steps, Tally, run_steps_fenced},
};
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    postgres::stopped,
    wallet::{
        self, Wallet,
        refund::{Evidence, Failure, Refund, Report},
    },
};
use chase_sets_stripe::{
    Stripe,
    payments::{Outcome, Payment},
    refunds::{Lookup, NewRefund, NotMade},
};
use serde_json::Value;
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};

const PAYMENTS: &str = "payments";
const SETTLEMENT: &str = "settlement";
/// The contexts the job works on beside Payments.
pub const FURTHER: &[&str] = &[SETTLEMENT];

/// No funding starts later in a pass than this, and nothing is asked of Stripe about a
/// refund later than `REFUNDING`, so that one whose every request takes its longest is
/// still recorded before the pass ends.
pub(crate) const STARTING: Duration = Duration::from_secs(20);
pub(crate) const REFUNDING: Duration = Duration::from_secs(30);
/// How often something is asked of Settlement that another writer got in the way of.
const ATTEMPTS: usize = 5;

/// Public so the host's registry reads its schedule.
pub struct WalletFundingReconciliation;

impl WalletFundingReconciliation {
    pub const SCHEDULE: Schedule = Schedule {
        name: "payments.wallet-funding-reconciliation",
        target: PAYMENTS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

static PREPAID: OnceLock<bool> = OnceLock::new();

/// Says, once, whether Settlement holds added funds
/// (`SETTLEMENT_PREPAID_BALANCE_ENABLED`). Whether this was the first time.
pub fn prepaid_balance(on: bool) -> bool {
    PREPAID.set(on).is_ok()
}

/// The fundings, and those with a refund, that are not settled.
pub(crate) const UNSETTLED: &str = "SELECT c.funding_id FROM payments_wallet_funding_creation_reservations c
         LEFT JOIN payments_wallet_funding_pages p ON p.funding_id = c.funding_id
         WHERE p.funding_id IS NULL OR
           (p.state->>'capturedAt' IS NULL AND p.status NOT IN ('failed', 'cancelled')) OR
           (NOT c.released AND p.status IN ('failed', 'cancelled')) OR
           EXISTS (SELECT 1 FROM jsonb_each(p.state->'refunds') r WHERE (r.value->>'status' NOT IN ('committed', 'released', 'credited', 'refused')
             AND NOT (r.value->>'status' = 'intent' AND r.value->>'exception' IS NOT DISTINCT FROM 'authority-refused'))
             OR jsonb_typeof(r.value->'unverifiedSuccess') = 'object')
         ORDER BY reconciled_at NULLS FIRST, created_at LIMIT 100";
/// `releaseWalletFundingCreation`.
pub(crate) const RELEASE: &str = "UPDATE payments_wallet_funding_creation_reservations SET released = true WHERE funding_id = $1";
pub(crate) const RECONCILED: &str = "UPDATE payments_wallet_funding_creation_reservations SET reconciled_at = now() WHERE funding_id = $1";
/// The two totals the incumbent's operator read counts for this job's warning: the refund
/// matters nobody took on (`listWalletFundingRefundAttention`), and the refunds Stripe
/// refused to make in the last day (`countRefusedRefundCreations`).
pub(crate) const ATTENTION: &str = "SELECT
           (SELECT count(*) FROM payments_wallet_funding_pages p,
              jsonb_array_elements(COALESCE(p.state->'refundAttention', '[]'::jsonb)) a
              WHERE jsonb_typeof(a.value->'acknowledgement') IS DISTINCT FROM 'object') +
           (SELECT count(*) FROM payments_wallet_funding_pages p,
              jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r
              WHERE jsonb_typeof(r.value->'unverifiedSuccess') IS NOT DISTINCT FROM 'object' OR
                (r.value->>'exception' = 'create-rejected-unknown-live-refund' AND NOT
                  (jsonb_typeof(r.value->'recheck') IS NOT DISTINCT FROM 'object' AND COALESCE(
                    r.value->'recheck'->>'at' >= COALESCE(r.value->'otherRefunds'->>'at', r.value->>'updatedAt'), false)))),
           (SELECT count(*) FROM payments_wallet_funding_pages p,
              jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r
              WHERE jsonb_typeof(r.value->'rejection') = 'object' AND r.value->>'rejectedAt' >=
                to_char((now() - interval '24 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";
/// Keeps everybody else from recording a fact of the funding until the transaction ends.
const LOCK: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";

/// One leased pass of `payments.wallet-funding-reconciliation`. The host names the
/// Stripe account (`chase_sets_stripe::keep`) and says whether Settlement holds added
/// funds (`prepaid_balance`) before the first.
///
/// Of the pass it returns, `due` counts the unsettled fundings it read, `ran` those it
/// left nothing to find out about and `acted` those of them it recorded something of.
/// `failed` names each other one it reached with the first thing still open. The amounts
/// are how many refund matters wait for a person and how many refunds Stripe refused to
/// make in the last day.
pub async fn run_wallet_funding_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let stripe = chase_sets_stripe::kept().ok_or(Error::Session)?;
    let prepaid = *PREPAID.get().ok_or(Error::Session)?;
    let reconciliation = async |steps: &mut Steps<'_>| {
        let unsettled = steps
            .on(PAYMENTS, async |handler: &mut Handler<'_>| {
                let unsettled = handler.prepare(UNSETTLED).await?;
                let rows = handler.query(&unsettled, &[]).await?;
                rows.iter()
                    .map(|row| row.try_get(0).map_err(|_| Error::State))
                    .collect::<Result<Vec<String>, Error>>()
            })
            .await?;
        let mut tally = Tally::of(unsettled.len());
        for id in &unsettled {
            if steps.elapsed() >= STARTING {
                break;
            }
            let mut item = Item {
                steps,
                stripe,
                prepaid,
                id,
                funding: Funding::read(&[]).map_err(|_| Error::State)?,
                acted: false,
                open: None,
            };
            let settled = item.reconcile().await;
            let settled = match (settled, item.open) {
                (Err(Fault::Ends(error)), _) => Err(Fault::Ends(error)),
                (_, Some(open)) => Err(Fault::Failed(open)),
                (settled, None) => settled.map(|()| item.acted),
            };
            tally.count(id, settled)?;
            // Whatever came of it, the others go first next time.
            steps
                .on(PAYMENTS, async |handler: &mut Handler<'_>| {
                    let reconciled = handler.prepare(RECONCILED).await?;
                    handler.execute(&reconciled, &[id]).await.map(drop)
                })
                .await?;
        }
        let mut done = Done::from(tally);
        done.amounts = steps.on(PAYMENTS, attention).await?;
        Ok(done)
    };
    run_steps_fenced(
        &WalletFundingReconciliation::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        reconciliation,
    )
    .await
}

/// What the incumbent warns of (`payments.wallet-funding-refund-attention`), which the
/// worker does when either is above zero.
async fn attention(handler: &mut Handler<'_>) -> Result<Vec<(&'static str, String)>, Error> {
    let statement = handler.prepare(ATTENTION).await?;
    let rows = handler.query(&statement, &[]).await?;
    let row = rows.first().ok_or(Error::State)?;
    ["operatorAttentionAmount", "refusedCreationsAmount"]
        .into_iter()
        .enumerate()
        .map(|(column, name)| {
            let count: i64 = row.try_get(column).map_err(|_| Error::State)?;
            Ok((name, format!("{count}.00")))
        })
        .collect()
}

impl From<Refused> for Fault {
    fn from(_: Refused) -> Self {
        Error::Handler.into()
    }
}

/// Why Stripe did not say how a payment stands.
fn unread(error: chase_sets_stripe::Error) -> Fault {
    use chase_sets_stripe::Error;
    Fault::Failed(match error {
        Error::Unreachable => "stripe-unreachable".into(),
        Error::Refused(status) => format!("stripe-refused-{status}"),
        Error::Unreadable => "stripe-unreadable".into(),
    })
}

/// A funding, as far as this pass got with it.
struct Item<'a, 'b> {
    steps: &'a mut Steps<'b>,
    stripe: &'a Stripe,
    prepaid: bool,
    id: &'a str,
    /// As the last transaction left it.
    funding: Funding,
    /// Whether anything was recorded of it.
    acted: bool,
    /// The first thing about it that is not settled, in words that are short and safe
    /// to log.
    open: Option<String>,
}

/// How a reason is named in the worker's log, which takes at most four words. What is on
/// record keeps its whole name.
pub(crate) fn logged(code: &str) -> &str {
    match code {
        "create-rejected-unknown-live-refund" => "unknown-live-refund",
        "refund-success-after-failure-unverified" => "success-after-failure-unverified",
        _ => code,
    }
}

impl Item<'_, '_> {
    fn note(&mut self, code: &str) {
        self.open.get_or_insert_with(|| logged(code).to_owned());
    }

    /// One transaction that reads the funding and records what `decide` makes of it, and
    /// that its amount stops counting against its account's limit if it does. Nobody else
    /// can record a fact of it meanwhile.
    ///
    /// Unless `held`, it does not matter whether this worker still has the lease: what
    /// Stripe already did must be recorded.
    async fn record<T>(
        &mut self,
        held: bool,
        decide: impl FnOnce(&mut Funding) -> Result<T, Refused>,
    ) -> Result<T, Fault> {
        let id = self.id;
        let stream = format!("{FUNDING_STREAM}{id}");
        let work = async |handler: &mut Handler<'_>| {
            let refused = |_: Refused| Error::Handler;
            let lock = handler.prepare(LOCK).await?;
            handler.query(&lock, &[&stream]).await?;
            let history = handler.target_stream(&stream).await?;
            let mut funding = Funding::read(&history).map_err(refused)?;
            let next = decide(&mut funding).map_err(refused)?;
            let write = Write {
                stream,
                length: history.len(),
                events: std::mem::take(&mut funding.decided),
            };
            let recorded = handler.append_as_system(vec![write]).await?;
            if funding.freed {
                let release = handler.prepare(RELEASE).await?;
                handler.execute(&release, &[&id]).await?;
            }
            Ok((funding, next, recorded))
        };
        let (funding, next, recorded) = if held {
            self.steps.on(PAYMENTS, work).await?
        } else {
            self.steps.settle(PAYMENTS, work).await?
        };
        self.acted |= recorded || funding.freed;
        self.funding = funding;
        Ok(next)
    }

    /// One funding of `reconcile`: its payment first, then each of its refunds.
    async fn reconcile(&mut self) -> Result<(), Fault> {
        let (at, prepaid) = (now()?, self.prepaid);
        let begun = self.record(true, |funding| funding.begin(&at, prepaid));
        let Some(stale) = begun.await? else {
            self.note("funding-intent-missing");
            return Ok(());
        };
        if self.funding.open() {
            self.find_out(stale).await?;
        }
        for refund in self.funding.refunds().to_vec() {
            self.refund(&refund).await?;
        }
        Ok(())
    }

    /// Asks Stripe what became of the funding's payment and records it. One that can still
    /// be paid is cancelled first if it is `stale`.
    async fn find_out(&mut self, stale: bool) -> Result<(), Fault> {
        let found = match self.funding.reference() {
            Some(reference) => self.stripe.standing(reference).await,
            None => self.stripe.standing_for(self.id).await,
        };
        let found = found.map_err(unread)?;
        let at = now()?;
        let Some(payment) = found else {
            if !self
                .record(true, |funding| funding.never_created(&at))
                .await?
            {
                self.note("funding-provider-outcome-unknown");
            }
            return Ok(());
        };
        let late = stale && matches!(payment.outcome, Outcome::Pending | Outcome::Failed);
        let seen = seen(payment.outcome).filter(|_| !late);
        self.observe(true, &payment, seen).await?;
        // Someone may have recorded how it ended while Stripe was asked.
        if !late || !self.funding.open() {
            return Ok(());
        }
        if self.steps.evidence_window_open().await? {
            return Err(Fault::Failed("evidence-window-open".into()));
        }
        let cancelled = self.stripe.cancel(&payment.reference).await;
        let cancelled = cancelled.map_err(unread)?;
        let ended = match cancelled.outcome {
            Outcome::Cancelled => Some(Seen::Expired),
            outcome => self::seen(outcome),
        };
        let cancelled = Payment {
            reference: payment.reference,
            ..cancelled
        };
        self.observe(false, &cancelled, ended).await
    }

    async fn observe(
        &mut self,
        held: bool,
        payment: &Payment,
        seen: Option<Seen>,
    ) -> Result<(), Fault> {
        let answer = Answer {
            reference: &payment.reference,
            seen,
            amount: payment.amount,
            currency: payment.currency.as_deref(),
            returned: payment.returned.is_some(),
        };
        let at = now()?;
        let observed = self.record(held, |funding| funding.observe(&answer, &at));
        if let Some(uncounted) = observed.await? {
            self.note(uncounted);
        }
        Ok(())
    }

    /// Whether anything may still be asked of Stripe about a refund in this pass.
    fn in_time(&self) -> Result<(), Fault> {
        if self.steps.elapsed() >= REFUNDING {
            return Err(Fault::Failed("time-spent".into()));
        }
        Ok(())
    }

    /// Finds out how one refund stands, or asks for one that nobody asked for yet, and has
    /// Settlement do what it then owes.
    async fn refund(&mut self, id: &str) -> Result<(), Fault> {
        let next = self.funding.next(id)?;
        if next == Next::Nothing {
            return Ok(());
        }
        self.in_time()?;
        if let Some((reference, report)) = self.funding.unverified(id)? {
            let closed = match self.look(id, Some(&reference)).await? {
                Lookup::Found(refund) => {
                    let at = now()?;
                    let checked =
                        |funding: &mut Funding| funding.checked(id, &report, &refund, &at);
                    self.record(true, checked).await?
                }
                _ => false,
            };
            if !closed {
                self.note("refund-success-after-failure-unverified");
            }
        }
        match next {
            Next::Nothing | Next::Settle => {}
            Next::Prove => self.prove(id).await?,
            Next::Ask { reference } => match self.look(id, reference.as_deref()).await? {
                Lookup::Found(refund) => {
                    let at = now()?;
                    self.record(true, |funding| funding.looked_up(id, &refund, &at))
                        .await?;
                }
                _ => self.note("refund-provider-outcome-unknown"),
            },
            Next::Reserve => {
                if let Some(reservation) = self.set_aside(id).await? {
                    self.submit(id, Some(&reservation)).await?;
                }
            }
            Next::Submit => self.submit(id, None).await?,
        }
        self.settle(id).await?;
        if let Some(exception) = self.funding.exception(id)? {
            self.note(exception);
        }
        Ok(())
    }

    async fn look(&self, id: &str, reference: Option<&str>) -> Result<Lookup, Fault> {
        let intent = self.funding.reference().ok_or(Refused)?;
        let found = self.stripe.wallet_refund(self.id, id, intent, reference);
        Ok(found.await)
    }

    /// `proveRefundNotMade`: after Stripe refused to make the refund, only its whole list
    /// without it frees its money. It is never asked for again.
    async fn prove(&mut self, id: &str) -> Result<(), Fault> {
        let found = self.look(id, None).await?;
        let at = now()?;
        let proved = |funding: &mut Funding| {
            match &found {
                Lookup::Absent { evidence, refunds } => {
                    return funding.not_made(id, evidence, refunds, &at);
                }
                // It is there after all, and how it stands decides, once that is known.
                Lookup::Found(refund) => {
                    funding.looked_up(id, refund, &at)?;
                    if !funding.unknown(id)? {
                        return Ok(());
                    }
                }
                Lookup::Unclear => {}
            }
            funding.except(id, UNPROVEN, &at)
        };
        self.record(true, proved).await
    }

    /// Has Settlement set a refund's money aside. The reservation, or None once it is
    /// recorded why there is none.
    async fn set_aside(&mut self, id: &str) -> Result<Option<String>, Fault> {
        let money = self.funding.money(id)?;
        let refund = Refund {
            funding: self.id,
            refund: id,
            cents: money.cents,
        };
        let answer = if self.prepaid {
            self.settlement(
                &money.account,
                |wallet, at| wallet.reserve_refund(&refund, at),
                |wallet| wallet.refund_reserved(&refund),
            )
            .await?
            .map(Result::ok)
        } else {
            Some(None)
        };
        let exception = match answer {
            Some(Some(reservation)) => return Ok(Some(reservation)),
            Some(None) => REFUSED_BY_AUTHORITY,
            None => NO_AUTHORITY,
        };
        let at = now()?;
        self.record(true, |funding| funding.except(id, exception, &at))
            .await?;
        Ok(None)
    }

    /// Asks Stripe for a refund whose money is set aside, once: that it is asked for is
    /// recorded before.
    async fn submit(&mut self, id: &str, reservation: Option<&str>) -> Result<(), Fault> {
        self.in_time()?;
        let at = now()?;
        let claimed = self.record(true, |funding| {
            if let Some(reservation) = reservation {
                funding.reserve(id, reservation, &at)?;
            }
            funding.claim(id, &at)
        });
        let Some(submission) = claimed.await? else {
            return Ok(());
        };
        let refund = NewRefund {
            intent: &submission.intent,
            payment_id: self.id,
            refund_id: id,
            order_ids: &[],
            amount: submission.cents,
            reason: "Wallet Funding Refund",
            purpose: Some("wallet-funding"),
            idempotency_key: &submission.key,
        };
        let answer = self.stripe.refund(&refund).await;
        let at = now()?;
        let rejected = self.record(false, |funding| match &answer {
            Ok(made) => {
                funding.answered(id, &made.reference, made.status, &at)?;
                Ok(false)
            }
            Err(NotMade::Rejected(rejection)) if definite(rejection) => {
                funding.reject(id, rejection, &at)?;
                Ok(funding.next(id)? == Next::Prove)
            }
            Err(_) => {
                funding.except(id, UNKNOWN_AT_PROVIDER, &at)?;
                Ok(false)
            }
        });
        // Without the time to read the list now, the next pass does.
        if rejected.await? && self.in_time().is_ok() {
            self.prove(id).await?;
        }
        Ok(())
    }

    /// `settle`: has Settlement take a paid refund's money, give back that of one that
    /// failed since, or free that of one that never happened.
    async fn settle(&mut self, id: &str) -> Result<(), Fault> {
        let Some(owed) = self.record(true, |funding| funding.owed(id)).await? else {
            return Ok(());
        };
        let refund = Refund {
            funding: self.id,
            refund: id,
            cents: owed.money.cents,
        };
        let account = &owed.money.account;
        let done = match &owed.how {
            _ if !self.prepaid => false,
            How::Commit { reference } => {
                self.commit(account, &refund, &owed.reservation, reference)
                    .await?
            }
            // The failure may have arrived before the success was committed, and only what
            // was taken is given back.
            How::Credit {
                reference,
                reason,
                transaction,
            } => {
                let fact = format!("{REFUND_FAILED}:{}:{id}", self.id);
                let report = Report {
                    refund,
                    reservation: &owed.reservation,
                    reference,
                    fact: &fact,
                };
                let failure = Failure {
                    reason: reason.as_deref(),
                    transaction: transaction.as_deref(),
                };
                self.commit(account, &refund, &owed.reservation, reference)
                    .await?
                    && self
                        .settlement(
                            account,
                            |wallet, at| wallet.credit_refund(account, &report, &failure, at),
                            |wallet| wallet.refund_credited(&report),
                        )
                        .await?
                        .is_some_and(|answer| answer.is_ok())
            }
            How::ReleaseEnded {
                cancelled,
                evidence,
            } => {
                let evidence = Evidence::Ended {
                    cancelled: *cancelled,
                    evidence,
                };
                self.release(account, &refund, &owed.reservation, &evidence)
                    .await?
            }
            How::ReleaseRejected {
                request,
                code,
                absence,
            } => {
                let evidence = Evidence::CreateRejected {
                    request,
                    code,
                    absence,
                };
                self.release(account, &refund, &owed.reservation, &evidence)
                    .await?
            }
        };
        let at = now()?;
        self.record(true, |funding| {
            if done {
                funding.paid_up(id, &owed.how, &at)
            } else {
                funding.except(id, NO_AUTHORITY, &at)
            }
        })
        .await
    }

    async fn commit(
        &mut self,
        account: &str,
        refund: &Refund<'_>,
        reservation: &str,
        reference: &str,
    ) -> Result<bool, Fault> {
        let fact = format!("{REFUNDED}:{}:{}", refund.funding, refund.refund);
        let report = Report {
            refund: *refund,
            reservation,
            reference,
            fact: &fact,
        };
        let committed = self.settlement(
            account,
            |wallet, at| wallet.commit_refund(account, &report, at),
            |wallet| wallet.refund_committed(&report),
        );
        Ok(committed.await?.is_some_and(|answer| answer.is_ok()))
    }

    async fn release(
        &mut self,
        account: &str,
        refund: &Refund<'_>,
        reservation: &str,
        evidence: &Evidence<'_>,
    ) -> Result<bool, Fault> {
        let released = self.settlement(
            account,
            |wallet, at| wallet.release_refund(refund, reservation, evidence, at),
            |_| Ok(()),
        );
        Ok(released.await?.is_some())
    }

    /// One command on the account's wallet, and Settlement's answer read from the wallet
    /// after it. None when Settlement could not be asked or refuses to answer. Everything
    /// asked of it here is done once however often it is asked, so one whose end is not
    /// confirmed is asked again.
    async fn settlement<T>(
        &mut self,
        account: &str,
        decide: impl Fn(&Wallet, Option<&Value>) -> Result<Vec<wallet::Event>, Stop>,
        answer: impl Fn(&Wallet) -> Result<T, Stop>,
    ) -> Result<Option<T>, Fault> {
        for _ in 0..ATTEMPTS {
            let work = async |handler: &mut Handler<'_>| {
                let stream = wallet::stream(account);
                let history = handler.target_stream(&stream).await?;
                let mut wallet = Wallet::fold(&history).map_err(stopped)?;
                let at = Value::from(now()?);
                let events = decide(&wallet, Some(&at)).map_err(stopped)?;
                wallet.record(&events).map_err(stopped)?;
                let answer = answer(&wallet).map_err(stopped)?;
                let write = Write {
                    stream,
                    length: history.len(),
                    events,
                };
                handler
                    .append_as("usr_identity_system", account, vec![write])
                    .await?;
                Ok(answer)
            };
            match self.steps.on(SETTLEMENT, work).await {
                Ok(answer) => return Ok(Some(answer)),
                Err(error @ (Error::Lease | Error::Drain)) => return Err(Fault::Ends(error)),
                Err(Error::Database) if self.steps.elapsed() < REFUNDING => {}
                Err(_) => break,
            }
        }
        Ok(None)
    }
}

/// What an answer says for certain. One still under way, or that this does not know,
/// says nothing.
fn seen(outcome: Outcome) -> Option<Seen> {
    match outcome {
        Outcome::Authorized => Some(Seen::Authorized),
        Outcome::Captured => Some(Seen::Captured),
        Outcome::Failed => Some(Seen::Failed),
        Outcome::Cancelled => Some(Seen::Cancelled),
        Outcome::Pending | Outcome::Unknown => None,
    }
}
