//! One pass of the job: what earlier runs left for a connection's health, then
//! each connection whose turn has come, then what those runs left.
mod claim;
mod compare;
mod evidence;

use crate::{
    history::{Counts, State},
    policy::{self, KillSwitch, Policy},
};
use chase_sets_channels_connection_health_runner::postgres::{Standing, Told, submit_drift};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::JobPass,
    sweeps::{Done, Failed},
};
use chase_sets_projection_runner::{
    postgres::{
        Audit, Handler,
        append::{Context, now},
        job::Schedule,
        steps::{Fault, Steps, run_steps_fenced},
    },
    time,
};
use chrono::{DateTime, Utc};
use claim::{Claim, Connection, Outcome};
use serde_json::Value;
use std::{collections::HashSet, num::NonZeroU32, time::Duration};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};
#[cfg(test)]
pub(crate) use {claim::*, compare::*, evidence::*};

const CHANNELS: &str = "channels";
/// The most connections one pass takes. A delivery takes as many health
/// observations and then no further page of them, and ends at as many failures.
const TAKEN: i64 = 100;
/// How long a pass goes on starting runs. It always starts its first, and those
/// it does not start are due again in the next pass.
pub(crate) const STARTING: Duration = Duration::from_secs(20);
/// How long a run goes on to its next page, be it of listings or of what they are
/// compared with, or to its next listing to send again. The rest of the pass is for
/// ending the run, so the pass ends by itself even when two statements take all the
/// time they may.
pub(crate) const WORKING: Duration = Duration::from_secs(35);

pub(crate) const DUE: &str = "SELECT connection.connection_id
     FROM channel_connections AS connection
     LEFT JOIN channel_reconciliation_state AS run ON run.connection_id=connection.connection_id
     WHERE connection.status IN ('active','paused') AND connection.provider_key<>'ebay'
       AND (run.connection_id IS NULL OR run.next_due_at <= $1)
     ORDER BY COALESCE(run.next_due_at,'-infinity'::timestamptz),connection.connection_id LIMIT $2";
pub(crate) const PENDING: &str = "SELECT payload,source_work_id,source_attempt,result_ordinal FROM channel_reconciliation_health_observations
     WHERE consumed_at IS NULL AND NOT (payload->>'connectionId' = ANY($2::text[]))
     ORDER BY occurred_at,source_work_id,source_attempt,result_ordinal LIMIT $1";
const CONSUMED: &str = "UPDATE channel_reconciliation_health_observations SET consumed_at=$4
     WHERE source_work_id=$1 AND source_attempt=$2 AND result_ordinal=$3 AND consumed_at IS NULL";
/// How often the policy a run goes by was changed, which its history calls the
/// policy's revision.
const REVISION: &str = "SELECT count(*) FROM platform_policy_document_history WHERE document_id=$1";

/// Public so the host's registry reads its schedule.
pub struct DriftReconciliation;

impl DriftReconciliation {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels-drift-reconciliation",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(30).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of the job.
///
/// Of the pass it returns, `due` counts the connections whose turn had come,
/// `ran` those whose turn passed with nothing going wrong and `acted` the runs
/// that ended, as the incumbent's pass counts them. A run that was cut ended all
/// the same, so it is in `acted` and in `failed`. One connection keeps no other
/// from its turn, and is named with a fixed code.
pub async fn run_drift_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| {
        let mut pass = Pass::default();
        pass.tell_health(steps, STARTING).await?;
        pass.reconcile(steps).await?;
        pass.tell_health(steps, WORKING).await?;
        Ok(pass.done())
    };
    run_steps_fenced(
        &DriftReconciliation::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        work,
    )
    .await
}

/// What the pass did so far.
#[derive(Default)]
struct Pass {
    due: u64,
    ran: u64,
    acted: u64,
    failed: Vec<Failed>,
}

/// What came of a connection's turn.
enum Turn {
    /// Another run holds it, or it is no longer one to compare.
    Passed,
    Ran,
    /// Its run ended without a result, for this reason.
    Cut(Error),
}

impl Pass {
    /// `deliverHealthObservations`: takes what runs left to the health of their
    /// connections, each in a transaction of its own. One that cannot be told now
    /// keeps only the later ones of its connection waiting, so they arrive in
    /// order. What it begins no more after `until` is told in the next pass.
    async fn tell_health(&mut self, steps: &mut Steps<'_>, until: Duration) -> Result<(), Error> {
        let mut waiting = HashSet::new();
        let (mut taken, mut failed) = (0, 0);
        loop {
            let except: Vec<&String> = waiting.iter().collect();
            let pending = steps
                .on(CHANNELS, async |handler: &mut Handler<'_>| {
                    rows(handler, PENDING, &[&TAKEN, &except]).await
                })
                .await;
            let pending = match pending {
                Ok(pending) => pending,
                Err(error) => return self.fail("health".into(), error),
            };
            for row in &pending {
                let left: Value = get(row, 0)?;
                let connection = left["connectionId"].as_str().unwrap_or_default();
                if waiting.contains(connection) {
                    continue;
                }
                if failed >= TAKEN || steps.elapsed() >= until {
                    return Ok(());
                }
                let told = steps
                    .on(CHANNELS, async |handler: &mut Handler<'_>| {
                        tell(handler, connection, &left, row).await
                    })
                    .await;
                let error = match told {
                    Ok(Told::Taken) => {
                        taken += 1;
                        continue;
                    }
                    Ok(Told::Waits) => {
                        waiting.insert(connection.to_owned());
                        continue;
                    }
                    // Its health keeps what this run said before, so telling this
                    // again can never succeed.
                    Ok(Told::Contradicts) => {
                        taken += 1;
                        Error::Handler
                    }
                    Err(error) => {
                        waiting.insert(connection.to_owned());
                        error
                    }
                };
                failed += 1;
                self.fail(format!("health.{}", get::<&str>(row, 1)?), error)?;
            }
            if (pending.len() as i64) < TAKEN || taken >= TAKEN || failed >= TAKEN {
                return Ok(());
            }
        }
    }

    /// `reconcileDueConnections`.
    async fn reconcile(&mut self, steps: &mut Steps<'_>) -> Result<(), Error> {
        let due = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let due = rows(handler, DUE, &[&instant()?, &TAKEN]).await?;
                due.iter().map(|row| get(row, 0)).collect()
            })
            .await;
        let due: Vec<String> = match due {
            Ok(due) => due,
            Err(error) => return self.fail("connections".into(), error),
        };
        self.due = due.len() as u64;
        for (at, id) in due.iter().enumerate() {
            if at > 0 && steps.elapsed() >= STARTING {
                break;
            }
            let failed = match turn(steps, id).await {
                Ok(Turn::Passed) => None,
                Ok(Turn::Ran) => {
                    self.acted += 1;
                    None
                }
                Ok(Turn::Cut(error)) => {
                    self.acted += 1;
                    Some(error)
                }
                Err(error) => Some(error),
            };
            match failed {
                None => self.ran += 1,
                Some(error) => self.fail(format!("connection.{id}"), error)?,
            }
        }
        Ok(())
    }

    fn fail(&mut self, item: String, error: Error) -> Result<(), Error> {
        match error.into() {
            Fault::Ends(error) => Err(error),
            Fault::Failed(code) => {
                self.failed.push(Failed {
                    item,
                    code: Some(code),
                });
                Ok(())
            }
        }
    }

    fn done(self) -> Done {
        let Self {
            due,
            ran,
            acted,
            failed,
        } = self;
        Done {
            pass: JobPass::Ran { due, ran, acted },
            failed,
            amounts: Vec::new(),
        }
    }
}

/// Tells a connection's health what one run left for it. That stays as it is
/// while there is no such connection, or no policy that can judge it.
async fn tell(
    handler: &mut Handler<'_>,
    connection: &str,
    left: &Value,
    row: &Row,
) -> Result<Told, Error> {
    let Some(connection) = claim::connection(handler, connection).await? else {
        return Ok(Told::Waits);
    };
    let told = submit_drift(handler, &connection.account, left, &now()?).await?;
    if told != Told::Waits {
        let (work, attempt, ordinal): (&str, i32, i32) = (get(row, 1)?, get(row, 2)?, get(row, 3)?);
        execute(handler, CONSUMED, &[&work, &attempt, &ordinal, &instant()?]).await?;
    }
    Ok(told)
}

/// A connection this pass holds, and what its run goes by.
struct Taken {
    connection: Connection,
    claim: Claim,
    policy: Policy,
    standing: Standing,
    /// Nothing may be sent to its channel now.
    held: bool,
}

/// `reconcileConnection`.
async fn turn(steps: &mut Steps<'_>, id: &str) -> Result<Turn, Error> {
    // Judging its health may write it, whatever comes of the run.
    let standing = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let Some(connection) = claim::connection(handler, id).await? else {
                return Ok(None);
            };
            let (account, at) = (&connection.account, now()?);
            Standing::read(handler, account, id, &at).await.map(Some)
        })
        .await?;
    let Some(standing) = standing else {
        return Ok(Turn::Passed);
    };
    let taken = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            take(handler, id, &standing).await
        })
        .await?;
    let Some(taken) = taken else {
        return Ok(Turn::Passed);
    };

    // From here on nobody else can take the connection until the run ends, or for
    // half an hour, so it ends even when this pass may do nothing else any more.
    let mut counts = Counts::default();
    let (mut outcome, mut cut) = match compare::run(steps, &taken, &mut counts).await {
        Ok(outcome) => (outcome, None),
        Err(Error::Drain) => return Err(Error::Drain),
        Err(error) => (taken.ended(State::BoundedUnknown, counts), Some(error)),
    };
    let mut finished = finish(steps, &taken, &outcome).await;
    if let (Err(error), None) = (&finished, cut)
        && *error != Error::Drain
    {
        cut = Some(*error);
        outcome = taken.ended(State::BoundedUnknown, counts);
        finished = finish(steps, &taken, &outcome).await;
    }
    let run = finished?;
    if cut == Some(Error::Lease) {
        return Err(Error::Lease);
    }
    let kept = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            claim::keep(handler, id, &run, instant()?).await
        })
        .await;
    if let Err(error @ (Error::Lease | Error::Drain)) = kept {
        return Err(error);
    }
    Ok(cut.map_or(Turn::Ran, Turn::Cut))
}

/// Takes the connection for a run, unless it is no longer one to compare or
/// another run holds it.
async fn take(
    handler: &mut Handler<'_>,
    id: &str,
    standing: &Standing,
) -> Result<Option<Taken>, Error> {
    let connection = claim::connection(handler, id).await?;
    let compared = |at: &Connection| ["active", "paused"].contains(&at.status.as_str());
    let Some(connection) = connection.filter(compared) else {
        return Ok(None);
    };
    let at = now()?;
    let document = handler.active_document(policy::KEY, &at).await?;
    let policy = Policy::read(document.as_ref().map(|document| &document.value));
    let policy = policy.ok_or(Error::Handler)?;
    let revision = match &document {
        None => 0,
        Some(document) => {
            let found = rows(handler, REVISION, &[&document.id]).await?;
            get(found.first().ok_or(Error::State)?, 0)?
        }
    };
    let switch = handler.active_policy(policy::KILL_SWITCH, &at).await?;
    let switch = KillSwitch::read(switch.as_ref());
    let held = connection.status == "paused"
        || standing.failing
        || switch.is_none_or(|switch| switch.holds(&connection.provider, id));
    let claim = claim::claim(handler, &connection, revision, instant()?).await?;
    Ok(claim.map(|claim| Taken {
        connection,
        claim,
        policy,
        standing: standing.clone(),
        held,
    }))
}

/// Ends the run, whether or not this pass still holds the job.
async fn finish(
    steps: &mut Steps<'_>,
    taken: &Taken,
    outcome: &Outcome,
) -> Result<crate::history::Run, Error> {
    let Taken {
        connection,
        claim,
        policy,
        ..
    } = taken;
    steps
        .settle(CHANNELS, async |handler: &mut Handler<'_>| {
            claim::finish(handler, connection, claim, policy.cadence_ms, outcome).await
        })
        .await
}

impl Taken {
    /// TCGplayer's is the only channel whose listings a run can compare: with the
    /// Live exports the seller's extension uploaded.
    fn compares(&self) -> bool {
        self.connection.provider == "tcgplayer"
    }

    /// What a run ends with that settles nothing: the differences there were stay.
    fn ended(&self, state: State, counts: Counts) -> Outcome {
        Outcome {
            state,
            counts,
            drift: self.claim.run.drift.clone(),
            listing_only: self.compares(),
            health: None,
        }
    }
}

/// `accountScopedWorkerContext`.
fn acting(account: &str) -> Context {
    Context {
        audit: Audit {
            tenant_id: "tnt_channels_worker".into(),
            performed_by_user_id: "usr_channels_worker".into(),
            for_account_id: account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

/// `now()`.
fn instant() -> Result<DateTime<Utc>, Error> {
    now()?.parse().map_err(|_| Error::State)
}

/// `toISOString`.
fn iso(at: DateTime<Utc>) -> Result<String, Error> {
    time::iso(at.timestamp_millis()).ok_or(Error::State)
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, values).await
}

async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, values).await
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}
