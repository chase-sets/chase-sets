//! A pass: which payouts it settles, and what the run's record says came of them.
use crate::Refused;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Handler,
        append::{Context, now},
        steps::{self, Steps, run_steps_fenced},
    },
};
use chase_sets_settlement_wallet_funding_source_runner::postgres::{CaughtUp, catch_up_kept};
use serde_json::{Value, json};
use std::{num::NonZeroU32, time::Duration};

pub(crate) mod payout;
pub(crate) mod requested;
pub(crate) mod sql;

pub use requested::{RequestedPayouts, run_requested_payouts};

const SETTLEMENT: &str = "settlement";
/// Where a funding's history says whether its failed refund may be given back.
pub const FURTHER: &[&str] = &["payments"];

/// The incumbent's `limit`.
const BATCH: i64 = 100;
/// The part of it kept for payouts whose money is neither with the seller nor on its way.
const RESERVED: i64 = BATCH / 2;
/// `KEPT_FUNDING_ACCOUNTS_PER_PASS`.
pub(crate) const KEPT_ACCOUNTS: &str = "100";
/// The kept facts of no account are begun later in a pass than this, which leaves the
/// payouts the rest of `STARTING`.
pub(crate) const CATCHING_UP: Duration = Duration::from_secs(5);
/// No payout is begun later in a pass than this, and none goes to a bank later than
/// `SENDING`, so what Stripe did last is recorded even when every call takes its longest.
/// Nothing is asked about a payout later than `ASKING`.
pub(crate) const STARTING: Duration = Duration::from_secs(10);
pub(crate) const SENDING: Duration = Duration::from_secs(20);
pub(crate) const ASKING: Duration = Duration::from_secs(40);

/// Public so the host's registry reads its schedule.
pub struct PayoutReconciliation;

impl PayoutReconciliation {
    pub const SCHEDULE: Schedule = Schedule {
        name: "settlement.payout-reconciliation",
        target: SETTLEMENT,
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of `settlement.payout-reconciliation`. The host names the Stripe
/// account (`chase_sets_stripe::keep`) before the first, and says whether Settlement
/// holds added funds (the funding runner's `prepaid_balance`). While it does, the pass
/// first applies the facts of them that were kept (`applyKeptFundingFactsOnSchedule`).
///
/// Of the pass it returns, `due` counts the accounts with such facts and the payouts it
/// listed. `failed` names each payout that a person is asked about for the first time,
/// then each that Stripe or the database refused, whatever else was done for it, and last
/// each account whose facts are held or wait. `ran` counts the others it checked, and
/// `acted` those of them it moved on, gave money back for or applied a fact for. The
/// worker reads no reply that counts one twice. `amounts` says what a person was asked
/// about, in this pass or before (`sql::UNDER_REVIEW`).
pub async fn run_payout_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let stripe = chase_sets_stripe::kept().ok_or(Error::Session)?;
    let reconciliation = async |steps: &mut Steps<'_>| {
        let kept = catch_up_kept(steps, KEPT_ACCOUNTS, CATCHING_UP).await?;
        let started = now()?;
        let (run, due) = steps.on(SETTLEMENT, begin).await?;
        // A pass of its own, or a restarted worker would take its last claims for this one's.
        let owner = format!("{owner}:{run}");
        let mut tally = Tally::of(kept.len() + due.len());
        for id in &due {
            if steps.elapsed() >= STARTING {
                break;
            }
            let claimed = steps
                .on(SETTLEMENT, async |handler: &mut Handler<'_>| {
                    claim(handler, id, &owner).await
                })
                .await;
            let settled = match claimed {
                Ok(Some(claimed)) => payout::settle(steps, stripe, &claimed, &owner).await,
                // Someone else took or settled it.
                Ok(None) => {
                    tally.counts.skipped += 1;
                    continue;
                }
                Err(error) => Err(error.into()),
            };
            tally.count(id, settled)?;
        }
        for (account, came) in &kept {
            tally.caught_up(account.as_deref(), came)?;
        }
        steps
            .on(SETTLEMENT, async |handler: &mut Handler<'_>| {
                tally.counts.record(handler, &run, &started).await
            })
            .await?;
        // Apart, so that the run is on record whatever comes of this.
        let under_review = steps.on(SETTLEMENT, under_review).await?;
        Ok(tally.done(under_review))
    };
    let schedule = &PayoutReconciliation::SCHEDULE;
    run_steps_fenced(
        schedule,
        interval_ms,
        target,
        control,
        owner,
        reconciliation,
    )
    .await
}

/// An id for the run, and the payouts it should check.
async fn begin(handler: &mut Handler<'_>) -> Result<(String, Vec<String>), Error> {
    let due = handler.prepare(sql::DUE).await?;
    let rows = handler.query(&due, &[&BATCH, &RESERVED]).await?;
    let ids = rows.iter().map(|row| row.try_get(0));
    let ids = ids.collect::<Result<_, _>>().map_err(|_| Error::State)?;
    Ok((handler.mint("rec").await?, ids))
}

/// What the payouts that a person was asked about are worth. A name is only told once, and
/// is lost with a pass that ends early, so every pass tells this.
async fn under_review(handler: &mut Handler<'_>) -> Result<String, Error> {
    let under_review = handler.prepare(sql::UNDER_REVIEW).await?;
    let rows = handler.query(&under_review, &[]).await?;
    let row = rows.first().ok_or(Error::State)?;
    row.try_get(0).map_err(|_| Error::State)
}

/// A payout nobody else is checking until this pass is long over.
struct Claimed {
    id: String,
    /// Stripe's payout, as the payout's page names it.
    reference: Option<String>,
    /// The seller's connected account, as it is set up now.
    connected: Option<String>,
    /// The context of whoever asked for the check. None for the schedule's own.
    asker: Option<Context>,
}

async fn claim(handler: &Handler<'_>, id: &str, owner: &str) -> Result<Option<Claimed>, Error> {
    let claim = handler.prepare(sql::CLAIM).await?;
    let rows = handler.query(&claim, &[&id, &owner]).await?;
    let claimed = rows.first().map(|row| {
        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
        Ok(Claimed {
            id: id.to_owned(),
            reference: text(0)?,
            connected: text(1)?,
            asker: None,
        })
    });
    claimed.transpose()
}

/// Why a payout was left as it is, or what a person is asked about it: a code that is safe
/// to log, what the record says, and the incumbent's name for that kind of failure
/// (`payoutReconciliationErrorCode`).
pub(crate) struct Reason {
    pub(crate) code: String,
    pub(crate) why: String,
    pub(crate) class: String,
}

impl From<Refused> for Reason {
    fn from(refused: Refused) -> Self {
        Self {
            code: refused.code.into(),
            why: refused.why.into(),
            class: "settlement-rule".into(),
        }
    }
}

/// What Stripe wrote itself is not kept.
impl From<chase_sets_stripe::Fault> for Reason {
    fn from(fault: chase_sets_stripe::Fault) -> Self {
        use chase_sets_stripe::Error;
        let (code, why) = match fault.error {
            Error::Refused(status) => (
                format!("stripe-refused-{status}"),
                format!("Stripe request failed with status {status}."),
            ),
            Error::Unreachable => (
                "stripe-unreachable".into(),
                "Stripe could not be reached.".into(),
            ),
            Error::Unreadable => (
                "stripe-unreadable".into(),
                "Stripe's answer could not be read.".into(),
            ),
        };
        Self {
            code,
            why,
            class: fault.class,
        }
    }
}

/// Why a payout was not checked to the end.
pub(crate) enum Fault {
    /// Itself. The pass goes on.
    Failed(Reason),
    /// The pass must end.
    Ends(Error),
}

impl From<Refused> for Fault {
    fn from(refused: Refused) -> Self {
        Self::Failed(refused.into())
    }
}

impl From<chase_sets_stripe::Fault> for Fault {
    fn from(fault: chase_sets_stripe::Fault) -> Self {
        Self::Failed(fault.into())
    }
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        let (code, why) = match error {
            Error::Lease | Error::Drain => return Self::Ends(error),
            Error::Handler | Error::State => (
                "record-refused",
                "The payout's record could not be read or changed.",
            ),
            _ => ("record-unavailable", "The payout's record was unavailable."),
        };
        Self::Failed(Reason {
            class: "internal".into(),
            ..Refused { code, why }.into()
        })
    }
}

/// What came of a payout.
pub(crate) struct Settled {
    pub(crate) reconciled: bool,
    /// What a person is newly asked about it.
    pub(crate) asked: Option<String>,
    /// What Stripe answered instead of acting.
    pub(crate) answered: Option<String>,
}

/// What came of the payouts of a run.
#[derive(Default)]
pub(crate) struct Counts {
    pub(crate) reconciled: i32,
    pub(crate) ignored: i32,
    /// The payouts that nothing was asked about, as someone else took or settled them
    /// first or they were never sent.
    pub(crate) skipped: i32,
    pub(crate) errors: Vec<Value>,
}

impl Counts {
    /// How many payouts it got to, and how many of those ended in an error.
    pub(crate) fn checked(&self) -> (i32, i32) {
        let errors = self.errors.len() as i32;
        let settled = self.reconciled + self.ignored;
        (settled + self.skipped + errors, errors)
    }

    pub(crate) fn summary(&self) -> Value {
        json!({
            "checked": self.checked().0,
            "reconciled": self.reconciled,
            "ignored": self.ignored,
            "skipped": self.skipped,
            "errors": self.errors,
        })
    }

    /// `recordSettlementReconciliationRun`.
    async fn record(&self, handler: &Handler<'_>, run: &str, started: &str) -> Result<(), Error> {
        let (checked, errors) = self.checked();
        let summary = js::stringify(&self.summary());
        let status = match errors {
            0 => "completed",
            _ => "completed-with-errors",
        };
        let record = handler.prepare(sql::RUN).await?;
        handler
            .execute(
                &record,
                &[
                    &run,
                    &"payouts",
                    &checked,
                    &self.reconciled,
                    &self.ignored,
                    &self.skipped,
                    &errors,
                    &status,
                    &summary,
                    &started,
                    &now()?,
                ],
            )
            .await
            .map(drop)
    }
}

/// What a pass did so far.
pub(crate) struct Tally {
    pub(crate) counts: Counts,
    /// The payouts that a person is newly asked about.
    asked: Vec<String>,
    /// What the worker is told, which names a payout or counts it as run.
    reply: steps::Tally,
}

impl Tally {
    pub(crate) fn of(due: usize) -> Self {
        Self {
            counts: Counts::default(),
            asked: Vec::new(),
            reply: steps::Tally::of(due),
        }
    }

    /// Counts what came of one payout. An error ends the pass.
    pub(crate) fn count(
        &mut self,
        payout: &str,
        settled: Result<Settled, Fault>,
    ) -> Result<(), Error> {
        let settled = match settled {
            Err(Fault::Ends(error)) => return Err(error),
            Err(Fault::Failed(Reason { code, why, class })) => {
                let error = json!({ "payoutId": payout, "message": why, "code": class });
                self.counts.errors.push(error);
                Err(code)
            }
            Ok(Settled {
                reconciled,
                asked,
                answered,
            }) => {
                self.counts.reconciled += i32::from(reconciled);
                self.counts.ignored += i32::from(!reconciled);
                if asked.is_some() {
                    self.asked.push(payout.to_owned());
                }
                asked.or(answered).map_or(Ok(reconciled), Err)
            }
        };
        self.reply
            .count(payout, settled.map_err(steps::Fault::Failed))
    }

    /// Counts what came of the kept facts of an account, which the run's record leaves out.
    pub(crate) fn caught_up(
        &mut self,
        account: Option<&str>,
        came: &CaughtUp,
    ) -> Result<(), Error> {
        let failed = |code: &str| Err(steps::Fault::Failed(code.into()));
        let came = match came {
            CaughtUp::Applied(any) => Ok(*any),
            CaughtUp::Held => failed("kept-funding-held"),
            CaughtUp::Waits => failed("kept-funding-waits"),
            CaughtUp::Unavailable => failed("kept-funding-unavailable"),
        };
        self.reply.count(account.unwrap_or("kept-fundings"), came)
    }

    /// The worker logs only the first names, so those that a person is asked about lead.
    pub(crate) fn done(self, under_review: String) -> Done {
        let mut done = Done::from(self.reply);
        done.failed
            .sort_by_key(|named| !self.asked.contains(&named.item));
        done.amounts.push(("underReviewAmount", under_review));
        done
    }
}
