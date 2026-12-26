//! One pass of the job: its steps in order, each over its own list of items.
mod exports;
mod linking;
mod releasing;
mod resuming;

use crate::{policy, snapshot::Limits};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::{Context, now},
    job::Schedule,
    steps::{Fault, Steps, run_steps_fenced},
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::JobPass,
    sweeps::{Done, Failed},
};
use chrono::{DateTime, Utc};
use std::{num::NonZeroU32, time::Duration};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};
#[cfg(test)]
pub(crate) use {exports::*, linking::*, releasing::*, resuming::*};

const CHANNELS: &str = "channels";
const INVENTORY: &str = "inventory";
/// The databases a pass opens beside Channels' own: Inventory's for the seller's
/// SKUs and import checks, and Marketplace's for the listings a sync paused.
pub const FURTHER: &[&str] = &[INVENTORY, "marketplace"];
/// How long a step goes on starting items. It starts its first even when the steps
/// before it took longer than their turns, and what is left is due again in the next
/// pass.
pub(crate) const TURN: Duration = Duration::from_secs(5);
/// Nothing starts later in a pass than this.
pub(crate) const STARTING: Duration = Duration::from_secs(30);
/// How long Inventory is told of one large export. It is less than `STARTING`, so
/// that the steps after it have their turns however large the export is.
pub(crate) const TELLING: Duration = Duration::from_secs(25);
/// How long any other item that takes long goes on with its next part. So the pass
/// ends by itself even when a statement then takes all the time it may.
pub(crate) const WORKING: Duration = Duration::from_secs(40);

/// Public so the host's registry reads its schedule.
pub struct LiveExportSnapshots;

impl LiveExportSnapshots {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels-live-export-snapshots",
        target: CHANNELS,
        // An export of a hundred thousand rows is written by one statement.
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(30).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of the job.
///
/// Of the pass it returns, `due` counts what every step listed, `ran` what was
/// done of it without a failure and `acted` what the incumbent's pass returns:
/// the exports stored, the listings changed and the runs that hold nothing any
/// more. An item that fails keeps no other from its turn, and is named with the
/// step it failed in.
pub async fn run_live_export_snapshots(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| {
        let mut pass = Pass {
            steps,
            due: 0,
            ran: 0,
            acted: 0,
            failed: Vec::new(),
        };
        exports::note_listed(&mut pass).await?;
        exports::keep_exports(&mut pass).await?;
        linking::link_listings(&mut pass).await?;
        resuming::resume_listings(&mut pass).await?;
        releasing::release_listings(&mut pass).await?;
        Ok(pass.done())
    };
    run_steps_fenced(
        &LiveExportSnapshots::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        work,
    )
    .await
}

/// What the pass did so far.
struct Pass<'s, 'a> {
    steps: &'s mut Steps<'a>,
    due: u64,
    ran: u64,
    acted: u64,
    failed: Vec<Failed>,
}

impl Pass<'_, '_> {
    /// One step: what `due` lists, each by itself. `run` says how much came of an
    /// item, which has until the time it is given to begin more of its work, and
    /// `id` names it.
    async fn step<T>(
        &mut self,
        name: &str,
        due: impl AsyncFnOnce(&mut Handler<'_>) -> Result<Vec<T>, Error>,
        id: impl Fn(&T) -> &str,
        run: impl AsyncFn(&mut Steps<'_>, &T, Duration) -> Result<u64, Fault>,
    ) -> Result<(), Error> {
        let began = self.steps.elapsed();
        if began >= STARTING {
            return Ok(());
        }
        let until = STARTING.min(began + TURN);
        let due = match self.steps.on(CHANNELS, due).await {
            Ok(due) => due,
            Err(error) => return self.fail(name.into(), error.into()),
        };
        self.due += due.len() as u64;
        for (at, item) in due.iter().enumerate() {
            if at > 0 && self.steps.elapsed() >= until {
                break;
            }
            match run(self.steps, item, until).await {
                Ok(acted) => {
                    self.ran += 1;
                    self.acted += acted;
                }
                Err(fault) => self.fail(format!("{name}.{}", id(item)), fault)?,
            }
        }
        Ok(())
    }

    fn fail(&mut self, item: String, fault: Fault) -> Result<(), Error> {
        match fault {
            Fault::Ends(error) => return Err(error),
            Fault::Failed(code) => self.failed.push(Failed {
                item,
                code: Some(code),
            }),
        }
        Ok(())
    }

    fn done(self) -> Done {
        let Self {
            due, ran, acted, ..
        } = self;
        Done {
            pass: JobPass::Ran { due, ran, acted },
            failed: self.failed,
            amounts: Vec::new(),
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

/// The most the policy lets an export hold.
async fn limits(handler: &Handler<'_>) -> Result<Limits, Error> {
    let document = handler.active_policy(policy::KEY, &now()?).await?;
    policy::limits(document.as_ref()).ok_or(Error::Handler)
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

/// A bigint the statement returns as text.
fn number(row: &Row, at: usize) -> Result<i64, Error> {
    get::<&str>(row, at)?.parse().map_err(|_| Error::State)
}
