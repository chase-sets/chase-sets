//! The lane: the jobs and units it claims, and how each of them ends.
use chase_sets_inventory_draft_listing_delivery_runner::postgres::{deliver_next, done};
pub use chase_sets_inventory_draft_listing_delivery_runner::{Refusal, postgres::Claimed};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    steps::Steps,
    sweeps::Done,
};
use chase_sets_projection_runner::{
    postgres::{
        Handler,
        append::now,
        lane::{
            Claim, DurableJobStatus, Ended, Halt, Held, Jobs, Lane, Parent, Reconciled, Record,
            Unit, UnitState, Units, run_lane_fenced,
        },
        row::node_row,
        steps::Fault,
        sweeps::Failed,
    },
    time::{Parsed, parse},
};
use serde_json::{Map, Value, json};
use std::{cell::Cell, num::NonZeroU32, time::Duration};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

pub(crate) mod batch;
pub(crate) mod certificate;
pub(crate) mod commit;
pub(crate) mod create;
pub(crate) mod cutover;
pub(crate) mod records;
pub(crate) mod source;
pub(crate) mod stock;

/// The jobs that make a batch (domain/job-kinds.ts).
pub(crate) const CREATE: [&str; 3] = ["create", "create-snapshot-v1", "create-connector-shadow-v1"];
/// The one that puts its rows into stock.
pub(crate) const COMMIT: [&str; 1] = ["commit"];
const KINDS: [&str; 4] = [CREATE[0], CREATE[1], CREATE[2], COMMIT[0]];
const UNITS: &str = "inventory_import_batch_work_units";
const FAILED: &str = "import_job_failed_reconciliation_required";

/// Public so the host's registry reads it.
pub const SCHEDULE: Schedule = Schedule {
    name: "job:inventory.import-batch-jobs.lane-1",
    target: "inventory",
    statement_seconds: NonZeroU32::new(15).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    pass_timeout: Duration::from_secs(60),
};

/// One leased pass of `inventory.import-batch-jobs`. `accept` hands a draft listing
/// to Marketplace, as `deliver_next` says. The host must have named that context,
/// which also settles a reservation of stock that a commit changes.
pub async fn run_import_batches(
    accept: impl AsyncFn(&mut Steps<'_>, &Claimed) -> Result<Result<Value, Refusal>, Error>,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let lane = Imports {
        accept,
        undelivered: Cell::new(false),
    };
    let done = run_lane_fenced(&lane, interval_ms, target, control, owner).await?;
    let idle = match done.pass {
        JobPass::Contended => true,
        JobPass::NotDue => false,
        // A delivery that failed is no import.
        JobPass::Ran { due, .. } => due == u64::from(lane.undelivered.get()),
    };
    if idle {
        commit::forget();
    }
    Ok(done)
}

struct Imports<A> {
    accept: A,
    /// Set for the rest of a pass that could not deliver a draft listing.
    undelivered: Cell<bool>,
}

impl<A> Lane for Imports<A>
where
    A: AsyncFn(&mut Steps<'_>, &Claimed) -> Result<Result<Value, Refusal>, Error>,
{
    const SCHEDULE: Schedule = SCHEDULE;
    const JOBS: Jobs = Jobs {
        units: Some(Units {
            table: UNITS,
            kinds: &COMMIT,
            workflow_limit: 1,
            job_limit: 1,
        }),
        later: &[Units {
            table: UNITS,
            kinds: &CREATE,
            workflow_limit: 1,
            job_limit: 1,
        }],
        reconciled: &KINDS,
        ..Jobs::new(
            "inventory_import_batch_jobs",
            "inventory_import_batch_job_events",
            &KINDS,
        )
    };
    const FAILED: &'static str = FAILED;
    /// Where the requests are that reserve stock a commit changes.
    const TERMINALS: Option<&'static str> = Some("marketplace");

    /// The incumbent delivers one draft listing before each job or unit too.
    async fn before(&self, steps: &mut Steps<'_>) -> Result<Done, Error> {
        if self.undelivered.get() {
            return Ok(JobPass::NotDue.into());
        }
        let fault = match deliver_next(steps, &self.accept).await {
            Ok(delivered) => return Ok(done(delivered.as_ref())),
            Err(error) => Fault::from(error),
        };
        match fault {
            Fault::Ends(error) => Err(error),
            // It is tried again in the next pass. This one has imports to go on with.
            Fault::Failed(code) => {
                self.undelivered.set(true);
                Ok(undelivered(code))
            }
        }
    }

    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        if commits(claim.job()) {
            commit::cut(claim).await
        } else {
            create::cut(claim).await
        }
    }

    async fn unit(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        if commits(claim.job()) {
            commit::store(self, claim).await
        } else {
            create::store(self, claim).await
        }
    }

    async fn parent(&self, held: &mut Held<'_, '_>, ended: UnitState) -> Result<Parent, Halt> {
        if commits(held.job()) {
            commit::parent(held, ended).await
        } else {
            create::parent(held, ended).await
        }
    }

    /// It ends as it would have with its last unit. What cannot be shown to be done
    /// has failed, as nothing is left that could still do it.
    async fn reconcile(
        &self,
        handler: &mut Handler<'_>,
        job: &Record,
    ) -> Result<Reconciled, Error> {
        let told = if commits(job) {
            commit::ended(handler, job).await
        } else {
            create::told(handler, job).await
        };
        match told {
            Ok(Parent {
                progress,
                result,
                status: DurableJobStatus::Completed,
            }) => Ok(Reconciled::Completed { progress, result }),
            // It was given the units it lacked.
            Ok(_) if commit::pending(handler, job).await? != 0 => Ok(Reconciled::Left),
            Ok(_) | Err(Error::Handler | Error::State) => Ok(Reconciled::Failed {
                progress: failed(job, FAILED),
                message: FAILED.into(),
            }),
            Err(error) => Err(error),
        }
    }

    fn failed(&self, job: &Record, message: &str) -> Value {
        failed(job, message)
    }

    fn unit_failed(&self, unit: &Unit, code: &str) -> Option<Value> {
        commit::unit_failed(unit, code)
    }

    fn unit_stopped(&self, job: &Record) -> &'static str {
        if commits(job) { FAILED } else { create::FAILED }
    }
}

fn commits(job: &Record) -> bool {
    COMMIT.contains(&job.kind.as_str())
}

/// A delivery that failed before its message's end was recorded. It counts as due, as
/// the worker takes no reply that names more failures than there were items.
pub(crate) fn undelivered(code: String) -> Done {
    let (due, ran, acted) = (1, 0, 0);
    let failed = Failed {
        item: "draft-listing-delivery".into(),
        code: Some(code),
    };
    Done {
        failed: vec![failed],
        ..JobPass::Ran { due, ran, acted }.into()
    }
}

/// The progress of a job that failed, which keeps how far it had come.
fn failed(job: &Record, message: &str) -> Value {
    let mut progress = job.progress.as_object().cloned().unwrap_or_default();
    progress.insert("phase".into(), json!("failed"));
    progress.insert("message".into(), json!(message));
    Value::Object(progress)
}

/// `importBatchJobProgress`.
fn progress(
    phase: &str,
    completed: impl Into<Value>,
    total: &Value,
    row: Option<&str>,
    message: &str,
) -> Value {
    json!({
        "phase": phase,
        "completed": completed.into(),
        "total": total,
        "currentRowId": row,
        "message": message,
    })
}

async fn query(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

/// The time now, in milliseconds.
fn now_ms() -> Result<i64, Error> {
    match parse(&now()?) {
        Parsed::Ms(now) => Ok(now),
        _ => Err(Error::State),
    }
}

/// How many rows a write changed.
async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, params).await
}

/// A value that cannot be read never will be, so that ends a unit at once. The lane
/// would otherwise try it a hundred times while the rest of its job waits.
fn column<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::Handler)
}

/// All of a row, as the incumbent's driver reads it, or what `column` says.
fn whole(row: &Row) -> Result<Map<String, Value>, Error> {
    node_row(row).map_err(|_| Error::Handler)
}
