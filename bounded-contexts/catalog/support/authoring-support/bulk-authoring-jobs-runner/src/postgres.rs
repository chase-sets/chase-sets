//! The lane: its statements and transactions.
pub mod found;
mod publish;
mod whole;

use crate::{
    Candidate, Refusal, Unread,
    item::{self, REMOVE_NONE, REMOVED, STREAM, State},
    items_result,
    lifecycle::SUBJECTS,
    progress,
    publication::PUBLISH_NONE,
    selection::{ITEMS, List, total},
    unique,
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Handler,
        append::{Context, Decided},
        lane::{
            Claim, DurableJobStatus, Ended, Halt, Held, Jobs, Lane, Parent, Reconciled, Record,
            Unit, UnitEnd, UnitState, Units, run_lane_fenced,
        },
    },
};
use serde_json::{Value, json};
use std::{collections::HashMap, num::NonZeroU32, time::Duration};
use tokio_postgres::{Row, types::FromSql};
use whole::{EDIT, PART, Whole};

const PUBLISH: &str = "catalog.authoring.items.publish";
const REMOVE: &str = "catalog.authoring.items.remove-drafts";
const REMOVE_FAILED: &str = "Catalog Item removal failed.";
/// Where repricing requests end.
const MARKETPLACE: &str = "marketplace";
/// The contexts the lane works on beside Catalog.
pub const FURTHER: &[&str] = &[MARKETPLACE];
/// Of a job whose units were never written. Only an earlier release, which wrote the two
/// apart, can have left one.
const UNWRITTEN: &str = "Catalog authoring bulk job is missing enumerated work units.";
/// The kinds of the jobs that are served whole.
pub(crate) const WHOLE: [&str; SUBJECTS.len() + 1] = {
    let mut kinds = [EDIT; SUBJECTS.len() + 1];
    let mut at = 0;
    while at < SUBJECTS.len() {
        kinds[at] = SUBJECTS[at].job;
        at += 1;
    }
    kinds
};

/// `listCatalogAuthoringWorkUnitsForJob`, in what a job says of its units.
const UNITS: &str = "SELECT unit_id, state IN ('completed', 'failed', 'skipped'), result
     FROM catalog_authoring_bulk_work_units
     WHERE job_id = $1
     ORDER BY created_at, unit_id";
/// How far a job had come before the unit that ended now, while another is open.
const LEFT: &str = "SELECT progress
     FROM catalog_authoring_bulk_jobs
     WHERE job_id = $1 AND EXISTS (
         SELECT FROM catalog_authoring_bulk_work_units
         WHERE job_id = $1 AND state IN ('queued', 'running'))";
/// Whether a job is too old for its units to be still on their way.
const SETTLED: &str = "SELECT created_at <= now() - interval '5 minutes'
     FROM catalog_authoring_bulk_jobs
     WHERE job_id = $1";

/// One leased pass of `catalog.authoring-bulk-jobs`.
pub async fn run_authoring(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_lane_fenced(&Authoring, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct Authoring;

impl Lane for Authoring {
    const SCHEDULE: Schedule = Schedule {
        name: "job:catalog.authoring-bulk-jobs.lane-1",
        target: "catalog",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    const JOBS: Jobs = Jobs {
        units: Some(Units {
            table: "catalog_authoring_bulk_work_units",
            kinds: &[PUBLISH, REMOVE],
            workflow_limit: 1,
            job_limit: 1,
        }),
        // Not those of the jobs claimed whole, whose parts have the state of units
        // that have ended.
        reconciled: &[PUBLISH, REMOVE],
        snapshot,
        ..Jobs::new(
            "catalog_authoring_bulk_jobs",
            "catalog_authoring_bulk_job_events",
            &WHOLE,
        )
    };
    const FAILED: &'static str = "Catalog authoring bulk job failed.";
    /// An item that joins or leaves a category closes what repricing requests have
    /// reserved of it.
    const TERMINALS: Option<&'static str> = Some(MARKETPLACE);

    /// `executeCatalogAuthoringBulkJob`, a part of the job at a time.
    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let context = context(claim.job())?;
        let begun = claim.on(whole::begun).await?;
        let payload = claim.job().payload.clone();
        let whole = Whole::read(&payload)?;
        if !begun {
            claim
                .on(async |held: &mut Held<'_, '_>| whole.begin(held).await)
                .await?;
        }
        loop {
            let serve = async |held: &mut Held<'_, '_>| whole.serve(held, &context).await;
            if let Some(ended) = again(claim, serve).await? {
                return Ok(ended);
            }
            claim.check()?;
        }
    }

    /// `publishBulk` or `removeDraftsBulk` of the one item its unit names.
    async fn unit(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let context = context(claim.job())?;
        let removal = removal(claim.job());
        let payload = claim.unit().map(|unit| &unit.payload);
        let item = payload.and_then(|payload| payload.get("itemId")?.as_str());
        let item = item.ok_or(Error::State)?.to_owned();
        let ids = unique([item.as_str()]);
        let (none, failed) = if removal {
            (REMOVE_NONE, REMOVE_FAILED)
        } else {
            (PUBLISH_NONE, "Catalog Item publish failed.")
        };
        let id = ids.first().ok_or(Refusal::from(none))?;
        let serve = async |held: &mut Held<'_, '_>| {
            let candidate = if removal {
                remove(held, &context, id).await?
            } else {
                publish::publish(held, &context, id).await?
            };
            let state = match candidate.text("outcome") {
                "failed" => UnitState::Failed,
                "skipped" => UnitState::Skipped,
                _ => UnitState::Completed,
            };
            let result = items_result(removal, ids.clone(), vec![candidate.0.into()]);
            let result = json!({ "itemId": item, "result": result });
            let end = UnitEnd {
                state,
                result: Some(&result),
                message: (state == UnitState::Failed).then_some(failed),
            };
            held.finish(self, end).await
        };
        again(claim, serve).await
    }

    /// `catalogAuthoringParentUpdateAfterWorkUnit`: only the unit that leaves none open
    /// reads them all, so that each costs the same however many a job has.
    async fn parent(&self, held: &mut Held<'_, '_>, _: UnitState) -> Result<Parent, Halt> {
        let statement = held.prepare(LEFT).await?;
        let rows = held.query(&statement, &[&held.job().id]).await?;
        let Some(row) = rows.first() else {
            return Ok(told(held, held.job()).await?);
        };
        let saved: Value = get(row, 0)?;
        let count = |member: &str| saved.get(member).and_then(Value::as_i64);
        let (completed, total) = count("completed")
            .zip(count("total"))
            .ok_or(Error::Handler)?;
        Ok(Parent {
            progress: progress("running", completed + 1, total),
            result: None,
            status: DurableJobStatus::Running,
        })
    }

    async fn reconcile(
        &self,
        handler: &mut Handler<'_>,
        job: &Record,
    ) -> Result<Reconciled, Error> {
        let Parent {
            mut progress,
            result,
            status,
        } = told(handler, job).await?;
        if status == DurableJobStatus::Completed {
            return Ok(Reconciled::Completed { progress, result });
        }
        let statement = handler.prepare(SETTLED).await?;
        let rows = handler.query(&statement, &[&job.id]).await?;
        if !get::<bool>(rows.first().ok_or(Error::Database)?, 0)? {
            return Ok(Reconciled::Left);
        }
        for member in ["phase", "status"] {
            progress[member] = "failed".into();
        }
        let message = UNWRITTEN.into();
        Ok(Reconciled::Failed { progress, message })
    }

    /// How far it had come, which is nowhere until it says that it is running.
    fn failed(&self, job: &Record, _: &str) -> Value {
        let count = |member: &str| job.progress.get(member)?.as_i64();
        let running = job.progress.get("phase") == Some(&json!("running"));
        let come = count("completed").zip(count("total")).filter(|_| running);
        // One without a context is not looked at.
        let named = job.context().map_or(1, |_| total(&job.payload));
        let (completed, total) = come.unwrap_or((0, named));
        progress("failed", completed, total)
    }

    fn unit_failed(&self, unit: &Unit, message: &str) -> Option<Value> {
        let item = unit.payload.get("itemId");
        Some(json!({ "itemId": item, "result": { "error": message } }))
    }

    fn unit_stopped(&self, _: &Record) -> &'static str {
        "Catalog authoring bulk work unit failed."
    }
}

impl From<Refusal> for Halt {
    fn from(Refusal(words): Refusal) -> Self {
        Self::Fail(words)
    }
}

/// Fails the job in the lane's own words.
impl From<Unread> for Halt {
    fn from(_: Unread) -> Self {
        Error::State.into()
    }
}

/// One transaction of a claim, tried again while its slice lasts if something only
/// stood in its way: a stream that moved since it was read, or a category that an
/// open request had reserved. A try has one append's reservations settled, and a
/// transaction appends for no more than `PART` records. A reservation that no
/// longer settles ends the tries, as any other error does.
async fn again<T>(
    claim: &mut Claim<'_, '_>,
    work: impl AsyncFn(&mut Held<'_, '_>) -> Result<T, Halt>,
) -> Result<T, Halt> {
    for _ in 0..PART {
        match claim.on(&work).await {
            Err(Halt::Error(Error::Database | Error::Unsettled)) if claim.check().is_ok() => {}
            done => return done,
        }
    }
    claim.on(&work).await
}

/// `catalogAuthoringParentUpdateFromWorkUnits`: complete once every unit ended,
/// however they did.
async fn told(handler: &Handler<'_>, job: &Record) -> Result<Parent, Error> {
    let statement = handler.prepare(UNITS).await?;
    let rows = handler.query(&statement, &[&job.id]).await?;
    let (mut units, mut ended, mut candidates) = (Vec::new(), 0, Vec::new());
    for row in &rows {
        units.push(get::<&str>(row, 0)?);
        if !get::<bool>(row, 1)? {
            continue;
        }
        ended += 1;
        let result: Option<Value> = get(row, 2)?;
        let result = result.as_ref().and_then(|unit| unit.get("result"));
        let kept = result.and_then(|result| result.get("candidates")?.as_array());
        candidates.extend(kept.into_iter().flatten().cloned());
    }
    let saved = job.progress.get("total").and_then(Value::as_i64);
    let total = saved.unwrap_or(0).max(rows.len() as i64);
    let (phase, status) = if total > 0 && ended >= total {
        ("completed", DurableJobStatus::Completed)
    } else {
        ("running", DurableJobStatus::Running)
    };
    let items = match job.payload.get("itemIds").and_then(Value::as_array) {
        Some(items) => unique(items.iter().filter_map(Value::as_str)),
        None => unique(units),
    };
    Ok(Parent {
        progress: progress(phase, ended, total),
        result: Some(items_result(removal(job), items, candidates)),
        status,
    })
}

/// The context a job was asked in, which what it appends carries.
fn context(job: &Record) -> Result<Context, Halt> {
    let words = "Catalog authoring bulk job is missing event context.";
    job.context().ok_or_else(|| Halt::Fail(words.into()))
}

fn removal(job: &Record) -> bool {
    job.payload.get("kind") == Some(&json!(REMOVE))
}

/// `toCatalogAuthoringBulkJob`: only a job that ended has a result.
fn snapshot(job: &Record) -> Value {
    let open = matches!(
        job.status,
        DurableJobStatus::Queued | DurableJobStatus::Running
    );
    json!({
        "jobId": job.id,
        "kind": job.payload.get("kind"),
        "action": job.payload.get("action"),
        "status": job.status.as_str(),
        "progress": job.progress,
        "result": job.result.as_ref().filter(|_| !open),
        "errorMessage": job.error_message,
        "createdAt": job.created_at,
        "startedAt": job.started_at,
        "completedAt": job.completed_at,
        "updatedAt": job.updated_at,
    })
}

/// What a command decides: an event, or why there is none.
type Decision = Result<(&'static str, Value), Refusal>;

/// Runs one record's command on its stream and returns why it wrote nothing, if it
/// did not. `unread` are the words for a stream that cannot be read.
async fn command(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    unread: &str,
    decide: impl FnOnce(&[Fact]) -> Result<Decision, Unread>,
) -> Result<Option<Refusal>, Error> {
    let history = handler.target_stream(stream).await;
    let Some(history) = own(handler, history).await? else {
        return Ok(Some(unread.into()));
    };
    let event = match decide(&history) {
        Ok(Ok(event)) => event,
        Ok(Err(refusal)) => return Ok(Some(refusal)),
        Err(Unread) => return Ok(Some(unread.into())),
    };
    let written = append(handler, context, stream, &history, [event]).await?;
    Ok((!written).then(|| unread.into()))
}

/// Appends events to the history they were decided on. Whether they could be stored:
/// not one too large, nor one of a stream whose head names an event it does not have.
async fn append(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    history: &[Fact],
    events: impl IntoIterator<Item = (&'static str, Value)>,
) -> Result<bool, Error> {
    let loaded = i64::try_from(history.len()).map_err(|_| Error::State)?;
    let events = events.into_iter();
    let events: Vec<_> = events
        .map(|(kind, payload)| Decided { kind, payload })
        .collect();
    let written = handler.append(context, stream, loaded, &events).await;
    // The head is locked since, so an event that moved it would be read now.
    if written == Err(Error::Database) {
        let again = handler.target_stream(stream).await;
        if again.is_ok_and(|again| again.len() == history.len()) {
            return Ok(false);
        }
    }
    Ok(own(handler, written).await?.is_some())
}

/// None for what fails one record and not its job: a stream with a gap, or an event
/// too large to store. A statement that PostgreSQL refused for good is the same
/// error, but no other can follow it in its transaction, so that one stays an error.
async fn own<T>(handler: &Handler<'_>, result: Result<T, Error>) -> Result<Option<T>, Error> {
    match result {
        Err(Error::Handler) if handler.prepare("SELECT 1").await.is_ok() => Ok(None),
        result => result.map(Some),
    }
}

/// `removeDraftsBulk` of one item.
async fn remove(
    handler: &mut Handler<'_>,
    context: &Context,
    id: &str,
) -> Result<Candidate, Error> {
    let rows = records(handler, &ITEMS, &[id.to_owned()]).await?;
    let row = rows
        .get(id)
        .map(|(title, status)| (title.as_str(), status.as_str()));
    let mut candidate = item::removal(id, row);
    if !candidate.ready() {
        return Ok(candidate);
    }
    let decide = |history: &[Fact]| {
        let refusal = item::remove(&State::read(history)?);
        Ok(refusal.map_or(Ok((REMOVED, json!({}))), Err))
    };
    let stream = format!("{STREAM}{id}");
    match command(handler, context, &stream, REMOVE_FAILED, decide).await? {
        Some(Refusal(words)) => candidate.fail(&words),
        None => item::removed(&mut candidate),
    }
    Ok(candidate)
}

/// What a list calls the records with these ids, and their statuses.
async fn records(
    handler: &Handler<'_>,
    list: &List,
    ids: &[String],
) -> Result<HashMap<String, (String, String)>, Error> {
    let statement = handler.prepare(list.load).await?;
    let rows = handler.query(&statement, &[&ids]).await?;
    let read = |row| Ok((get(row, 0)?, (get(row, 1)?, get(row, 2)?)));
    rows.iter().map(read).collect()
}

/// Fails a unit or job whose row holds what this port cannot read. Trying again would
/// not change that, and a unit is tried until it ends.
fn get<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::Handler)
}

#[cfg(test)]
mod tests {
    use super::*;

    const JOBS: &str = include_str!("../../bulk-authoring-jobs.ts");

    #[test]
    fn claims_the_kinds_the_incumbent_does() {
        let listed = |list: &str| {
            let start = format!("const {list}: readonly CatalogAuthoringBulkJobKind[] = [");
            let kinds = JOBS.split_once(&start).unwrap().1;
            let kinds = kinds.split_once(']').unwrap().0.split('"');
            kinds.skip(1).step_by(2).collect::<Vec<_>>()
        };
        assert_eq!(listed("CATALOG_AUTHORING_PARENT_CLAIM_KINDS"), WHOLE);
        let units = "CATALOG_AUTHORING_WORK_UNIT_KINDS";
        assert_eq!(listed(units), [PUBLISH, REMOVE]);
        for asked in ["jobKinds: ", "listActive({ jobKinds: "] {
            assert!(JOBS.contains(&format!("{asked}{units}")), "{asked}");
        }
    }

    #[test]
    fn says_what_the_incumbent_says_of_a_job() {
        for words in [
            "Catalog authoring bulk job is missing event context.",
            "Catalog authoring bulk job requires a selection.",
            "Catalog authoring bulk work unit failed.",
            "Catalog Item publish failed.",
            REMOVE_FAILED,
        ] {
            assert!(JOBS.contains(&format!("\"{words}\"")), "{words}");
        }
    }
}
