//! The checks that a seller or an operator asks for (payout-reconciliation-jobs.ts): one
//! unit for each payout that was due then, and a run on record once all of them ended.
//!
//! They only ask Stripe about payouts that it has. One that was never sent waits for the
//! scheduled pass, and so does whatever a check leaves to be done later.
use super::{Claimed, Counts, Fault, Reason, SETTLEMENT, payout};
use crate::{Refused, sql};
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, Handler,
    append::{Context, now},
    job::Schedule,
    lane::{
        Claim, DurableJobStatus, Ended, Halt, Held, Jobs, Lane, Parent, Part, Record, Unit,
        UnitEnd, UnitState, Units, run_lane_fenced,
    },
    sweeps::Done,
};
use serde_json::{Value, json};
use std::{num::NonZeroU32, time::Duration};

/// The kind of the jobs and of their units.
pub(crate) const KIND: &str = "payout-reconciliation";
/// `listPayoutsNeedingReconciliation` never lists more than this.
const LIMIT: i64 = 500;

/// Why nothing is done for a job that does not say who asked for it.
pub(crate) const NOBODY: Refused = Refused {
    code: "context-missing",
    why: "Payout reconciliation job is missing event context.",
};
pub(crate) const NEVER_SENT: &str = "Payout has no provider payout reference.";
pub(crate) const STARTED: &str = "Reconciling payouts.";
pub(crate) const ONE_DONE: &str = "Reconciled payout.";
pub(crate) const ALL_DONE: &str = "Payout reconciliation completed.";
pub(crate) const NO_WORDS: &str = "Reconciliation failed.";

/// One leased pass of `settlement.payout-reconciliation-jobs`. The host names the Stripe
/// account (`chase_sets_stripe::keep`) before the first.
///
/// What a person is newly asked about a payout is not in its reply: each scheduled pass
/// tells what those payouts are worth (`sql::UNDER_REVIEW`).
pub async fn run_requested_payouts(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_lane_fenced(&RequestedPayouts, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct RequestedPayouts;

impl Lane for RequestedPayouts {
    const SCHEDULE: Schedule = Schedule {
        name: "job:settlement.payout-reconciliation-jobs.lane-1",
        target: SETTLEMENT,
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    const JOBS: Jobs = Jobs {
        units: Some(Units {
            table: "settlement_payout_reconciliation_work_units",
            kinds: &[KIND],
            workflow_limit: 1,
            job_limit: 1,
        }),
        ..Jobs::new(
            "settlement_payout_reconciliation_jobs",
            "settlement_payout_reconciliation_job_events",
            &[KIND],
        )
    };
    const FAILED: &'static str = "Payout reconciliation failed.";
    const TERMINALS: Option<&'static str> = None;

    /// A job without units had nothing due when it was asked for, or its asker stopped
    /// before writing them. It gets what is due now.
    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let job = claim.job().clone();
        if job.context().is_none() {
            return Err(Halt::Fail(NOBODY.why.into()));
        }
        let seller = text(&job.payload, "accountId")?;
        let limit = job.payload.get("limit").and_then(Value::as_i64);
        let limit = limit.ok_or(Error::State)?.clamp(1, LIMIT);
        claim
            .on(async |held: &mut Held<'_, '_>| {
                let parts = due(held, seller, limit).await?;
                if parts.is_empty() {
                    let none = Counts::default();
                    let run = held.mint("rec").await?;
                    none.record(held, &run, &started(&job)?).await?;
                    let done = progress("completed", 0, 0, ALL_DONE);
                    return held.complete(&done, &none.summary()).await;
                }
                let begun = progress("processing", 0, parts.len() as i64, STARTED);
                held.save(&begun, None).await?;
                held.cut(KIND, &parts).await?;
                held.requeue().await
            })
            .await
    }

    /// `processNextPayoutReconciliationWorkUnit`. A unit that failed is not tried again:
    /// the scheduled pass checks its payout too.
    async fn unit(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let payload = claim.unit().map(|unit| unit.payload.clone());
        let payload = payload.ok_or(Error::State)?;
        let id = text(&payload, "payoutId")?;
        let reference = payload.get("providerPayoutReference");
        let reference = reference
            .and_then(Value::as_str)
            .filter(|named| !named.is_empty());
        let settled = match (claim.job().context(), reference) {
            (None, _) => Err(NOBODY.into()),
            (Some(_), None) => Ok(None),
            (Some(asker), Some(reference)) => ask(claim, asker, reference).await?.map(Some),
        };
        let (state, result) = match &settled {
            Ok(None) => (UnitState::Skipped, outcome(id, "skipped", Some(NEVER_SENT))),
            Ok(Some(true)) => (UnitState::Completed, outcome(id, "reconciled", None)),
            Ok(Some(false)) => (UnitState::Completed, outcome(id, "ignored", None)),
            Err(Reason { why, class, .. }) => (UnitState::Failed, failure(id, why, class)),
        };
        let message = settled.as_ref().err().map(|reason| &*reason.why);
        claim
            .settle(async |held: &mut Held<'_, '_>| {
                let result = Some(&result);
                let end = UnitEnd {
                    state,
                    result,
                    message,
                };
                held.finish(self, end).await
            })
            .await
    }

    /// `payoutReconciliationParentUpdateFromWorkUnits`: complete once every unit ended,
    /// however they did.
    async fn parent(&self, held: &mut Held<'_, '_>, _: UnitState) -> Result<Parent, Halt> {
        let statement = held.prepare(sql::UNITS).await?;
        let rows = held.query(&statement, &[&held.job().id]).await?;
        let row = rows.first().ok_or(Error::State)?;
        let count = |at: usize| row.try_get::<_, i64>(at).map_err(|_| Error::Database);
        let came = |at: usize| row.try_get::<_, i32>(at).map_err(|_| Error::Database);
        let failed: Value = row.try_get(5).map_err(|_| Error::Database)?;
        let failed = failed.as_array().ok_or(Error::State)?;
        let counts = Counts {
            reconciled: came(2)?,
            ignored: came(3)?,
            skipped: came(4)?,
            errors: failed.iter().map(told).collect(),
        };
        let (units, ended) = (count(0)?, count(1)?);
        let saved = held.job().progress.get("total").and_then(Value::as_i64);
        let total = units.max(saved.unwrap_or(0));
        let (progress, status) = if total > 0 && ended >= total {
            let run = format!("rec_{}", held.job().id);
            let started = started(held.job())?;
            counts.record(held, &run, &started).await?;
            let done = progress("completed", ended, total, ALL_DONE);
            (done, DurableJobStatus::Completed)
        } else {
            let done = progress("processing", ended, total, ONE_DONE);
            (done, DurableJobStatus::Running)
        };
        Ok(Parent {
            progress,
            result: Some(counts.summary()),
            status,
        })
    }

    /// What was last saved, which failed so.
    fn failed(&self, job: &Record, message: &str) -> Value {
        let mut failed = job.progress.clone();
        if let Some(failed) = failed.as_object_mut() {
            failed.insert("phase".into(), "failed".into());
            failed.insert("message".into(), message.into());
        }
        failed
    }

    fn unit_failed(&self, unit: &Unit, message: &str) -> Option<Value> {
        let id = unit.payload.get("payoutId")?.as_str()?;
        Some(failure(id, message, "internal"))
    }
}

/// Asks about the payout that names this one of Stripe's (`reconcileProviderPayout`), and
/// records what comes of it in its asker's context. Whether it moved the payout on, or why
/// it could not be checked.
async fn ask(
    claim: &mut Claim<'_, '_>,
    asker: Context,
    reference: &str,
) -> Result<Result<bool, Reason>, Halt> {
    let stripe = chase_sets_stripe::kept().ok_or(Error::Session)?;
    let steps = claim.steps().await?;
    let named = async |handler: &mut Handler<'_>| {
        let page = handler.prepare(sql::BY_REFERENCE).await?;
        let rows = handler.query(&page, &[&reference]).await?;
        let claimed = rows.first().map(|row| {
            Ok(Claimed {
                id: row.try_get(0).map_err(|_| Error::Database)?,
                reference: Some(reference.to_owned()),
                connected: row.try_get(1).map_err(|_| Error::Database)?,
                asker: Some(asker),
            })
        });
        claimed.transpose()
    };
    let Some(claimed) = steps.on(SETTLEMENT, named).await? else {
        return Ok(Ok(false));
    };
    match payout::check(steps, stripe, &claimed, reference, None).await {
        Ok(settled) => Ok(Ok(settled.reconciled)),
        Err(Fault::Failed(reason)) => Ok(Err(reason)),
        Err(Fault::Ends(error)) => Err(error.into()),
    }
}

/// A unit for each payout of the seller that a pass would check now.
async fn due(handler: &Handler<'_>, seller: &str, limit: i64) -> Result<Vec<Part>, Error> {
    let due = handler.prepare(sql::DUE_FOR).await?;
    let kept = (limit + 1) / 2;
    let rows = handler.query(&due, &[&limit, &kept, &seller]).await?;
    let parts = rows.iter().map(|row| {
        let id: String = row.try_get(0).ok()?;
        let reference: Option<String> = row.try_get(1).ok()?;
        let payload = json!({ "payoutId": id, "providerPayoutReference": reference });
        Some(Part { id, payload })
    });
    parts.collect::<Option<_>>().ok_or(Error::Database)
}

fn started(job: &Record) -> Result<String, Error> {
    job.started_at.clone().map_or_else(now, Ok)
}

fn text<'a>(of: &'a Value, name: &str) -> Result<&'a str, Error> {
    of.get(name).and_then(Value::as_str).ok_or(Error::State)
}

/// `payoutReconciliationJobProgress`.
pub(crate) fn progress(phase: &str, completed: i64, total: i64, message: &str) -> Value {
    json!({ "phase": phase, "completed": completed, "total": total, "message": message })
}

/// `PayoutReconciliationWorkUnitResult`.
pub(crate) fn outcome(id: &str, status: &str, message: Option<&str>) -> Value {
    json!({ "payoutId": id, "status": status, "message": message })
}

pub(crate) fn failure(id: &str, why: &str, class: &str) -> Value {
    json!({ "payoutId": id, "status": "failed", "message": why, "code": class })
}

/// What a job says of a unit that failed. One stored before failures had a code has none.
pub(crate) fn told(unit: &Value) -> Value {
    let message = unit.get("message").and_then(Value::as_str);
    let mut error = json!({
        "payoutId": unit["payoutId"],
        "message": message.unwrap_or(NO_WORDS),
    });
    let code = unit.get("code").and_then(Value::as_str);
    if let Some(code) = code.filter(|code| !code.is_empty()) {
        error["code"] = code.into();
    }
    error
}
