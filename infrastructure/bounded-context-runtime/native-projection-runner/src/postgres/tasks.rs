//! A scheduled job of a fixed list of tasks over several contexts' databases, as
//! the worker's `durable-jobs.retention` is. It takes the incumbent's lease and
//! claims its schedule row, then runs each task in a transaction of its own on
//! its context's database.
use super::{
    Endpoint, Error, Handler, Session, contexts,
    job::{JobPass, Schedule, Transactions, claim, complete},
    lease::held,
    sweeps::{CONTROL, Done, Failed},
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use chrono::{DateTime, TimeDelta, Utc};
use std::{
    future::Future,
    pin::Pin,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

/// How long the worker's retention window keeps a job that ended, and how many
/// one statement deletes. native-durable-job-retention.test.ts holds both to it.
pub const TERMINAL_JOB_HOURS: i64 = 7 * 24;
pub const TERMINAL_JOB_LIMIT: i64 = 500;

/// What a task did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Outcome {
    pub changed: u64,
    /// Why it could not do all of its work, in a word or two joined by dashes.
    /// The pass reports it beside the task's name.
    pub withheld: Option<&'static str>,
}

impl From<u64> for Outcome {
    fn from(changed: u64) -> Self {
        Self {
            changed,
            withheld: None,
        }
    }
}

pub type Work<'a> = Pin<Box<dyn Future<Output = Result<Outcome, Error>> + 'a>>;

/// One context's part of the job, or with `CONTROL` the control plane's.
#[derive(Clone, Copy)]
pub struct Task {
    pub context: &'static str,
    pub name: &'static str,
    pub run: for<'a> fn(&'a mut Handler<'_>) -> Work<'a>,
}

impl Task {
    /// How a pass names it.
    pub fn item(&self) -> String {
        format!("{}.{}", self.context, self.name)
    }
}

fn epoch_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| since.as_millis() as i64)
}

/// The instant `age` milliseconds ago, to the millisecond, as a JavaScript date
/// holds it.
pub fn millis_ago(age: i64) -> Result<DateTime<Utc>, Error> {
    DateTime::from_timestamp_millis(epoch_ms())
        .map(|now| now - TimeDelta::milliseconds(age))
        .ok_or(Error::State)
}

/// `millis_ago` in hours.
pub fn hours_ago(hours: i64) -> Result<DateTime<Utc>, Error> {
    millis_ago(hours * 60 * 60 * 1000)
}

/// Runs a statement that changes at most `limit` rows, its second parameter,
/// that are due by `before`, its first. How many it changed.
pub async fn change_due(
    handler: &Handler<'_>,
    sql: &'static str,
    before: &DateTime<Utc>,
    limit: i64,
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, &[before, &limit]).await
}

/// `pruneTerminalJobs` of platform-runtime/durable-job-store.ts over one table,
/// written as a literal.
#[macro_export]
macro_rules! prune_terminal_jobs_sql {
    ($table:literal) => {
        concat!(
            "WITH expired AS (
           SELECT job_id
           FROM ",
            $table,
            "
           WHERE status IN ('completed', 'failed')
             AND completed_at < $1::timestamptz
             AND job_kind <> ALL($3::text[])
           ORDER BY completed_at ASC, job_id ASC
           LIMIT $2
         )
         DELETE FROM ",
            $table,
            " AS job
         USING expired
         WHERE job.job_id = expired.job_id
         RETURNING job.job_id"
        )
    };
}

/// Deletes the oldest jobs whose window has passed, none of an exempt kind, with
/// a statement of `prune_terminal_jobs_sql`.
pub async fn prune_terminal_jobs(
    handler: &Handler<'_>,
    sql: &'static str,
    exempt: &[&str],
) -> Result<Outcome, Error> {
    let completed_before = hours_ago(TERMINAL_JOB_HOURS)?;
    let statement = handler.prepare(sql).await?;
    let deleted = handler
        .execute(
            &statement,
            &[&completed_before, &TERMINAL_JOB_LIMIT, &exempt],
        )
        .await?;
    Ok(deleted.into())
}

/// One pass over every task, claimed at most once in `interval_ms`. Of the pass
/// it returns, `due` counts the tasks, `ran` those that finished with nothing
/// withheld and `acted` those of them that changed something.
///
/// `target` is the context the schedule names and `control` the control plane's,
/// where a task runs on a session apart from the one that holds the lease; the
/// host must have named every other one.
///
/// A failed task, or a context that cannot be opened, does not end the pass, but
/// leaves it unrecorded as completed, as the incumbent's throw does. A lost lease
/// or a transaction whose end is not confirmed ends it. The pass starts no task
/// once it has used half its time. It starts with a different task at each
/// interval, so no slow one keeps the same others from ever running.
pub async fn run_tasks_fenced(
    schedule: &Schedule,
    tasks: &[Task],
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    if !schedule.valid() || interval_ms < 1 || target.role == control.role {
        return Err(Error::Identity);
    }
    let pass = held(
        &schedule.lease(),
        schedule.pass_timeout,
        Session::open(control).await?,
        owner,
        async move |lease, active, _, _| {
            let work = claimed(
                schedule,
                tasks,
                interval_ms,
                (target, control),
                lease.db.client(),
                active,
            );
            match tokio::time::timeout(schedule.pass_timeout, work).await {
                Ok(result) if result != Err(Error::Drain) => WorkerLeaseWork::Drained(result),
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    )
    .await?;
    Ok(pass.unwrap_or(JobPass::Contended.into()))
}

/// The tasks in their order, from the one whose turn it is.
fn rotated(tasks: &[Task], turn: usize) -> impl Iterator<Item = &Task> {
    let (before, first) = tasks.split_at(turn % tasks.len().max(1));
    first.iter().chain(before)
}

/// Which interval since the epoch this is.
fn turn(interval_ms: i32) -> usize {
    usize::try_from(epoch_ms() / i64::from(interval_ms)).unwrap_or(0)
}

async fn claimed(
    schedule: &Schedule,
    tasks: &[Task],
    interval_ms: i32,
    (target, control): (Endpoint<'_>, Endpoint<'_>),
    claims: &tokio_postgres::Client,
    active: &dyn Fn() -> bool,
) -> Result<Done, Error> {
    let started = Instant::now();
    if !claim(claims, schedule.name, interval_ms).await? {
        return Ok(JobPass::NotDue.into());
    }
    let (mut ran, mut acted) = (0, 0);
    let mut reported = Vec::new();
    let mut failed = false;
    // The tasks of one context follow each other and share its session.
    let mut opened: Option<(&str, Result<Session, Error>)> = None;
    for task in rotated(tasks, turn(interval_ms)) {
        if started.elapsed() >= schedule.pass_timeout / 2 {
            break;
        }
        if opened
            .as_ref()
            .is_none_or(|(context, _)| *context != task.context)
        {
            let session = if task.context == schedule.target {
                Session::open(target).await
            } else if task.context == CONTROL {
                Session::open(control).await
            } else {
                contexts::open(task.context).await
            };
            opened = Some((task.context, session));
        }
        let outcome = match &opened {
            Some((_, Ok(session))) => {
                Transactions::new(schedule, session.db.client(), task.context, active)
                    .run(async |handler: &mut Handler<'_>| (task.run)(handler).await)
                    .await
            }
            _ => Err(Error::Session),
        };
        match outcome {
            Ok(Outcome {
                changed,
                withheld: None,
            }) => {
                ran += 1;
                acted += u64::from(changed > 0);
            }
            Ok(Outcome {
                withheld: Some(why),
                ..
            }) => reported.push(format!("{}.{why}", task.item())),
            Err(end @ (Error::Drain | Error::Lease)) => return Err(end),
            Err(_) => {
                failed = true;
                reported.push(task.item());
            }
        }
    }
    if !failed {
        complete(claims, schedule.name).await?;
    }
    Ok(Done {
        pass: JobPass::Ran {
            due: tasks.len() as u64,
            ran,
            acted,
        },
        failed: reported
            .into_iter()
            .map(|item| Failed { item, code: None })
            .collect(),
        amounts: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const STORE_TS: &str = include_str!("../../../../platform-runtime/durable-job-store.ts");

    const fn task(name: &'static str) -> Task {
        Task {
            context: "catalog",
            name,
            run: |_| Box::pin(async { Ok(0.into()) }),
        }
    }

    #[test]
    fn terminal_jobs_are_pruned_with_the_store_s_statement() {
        let incumbent = STORE_TS
            .split("pruneTerminalJobs: async (input) => {")
            .nth(1)
            .and_then(|rest| rest.split('`').nth(1))
            .unwrap();
        assert!(
            STORE_TS.contains("const retentionExemptionSql = \"AND job_kind <> ALL($3::text[])\";")
        );
        assert_eq!(
            incumbent.replace("${jobsTable}", "some_jobs").replace(
                "${retentionExemptionSql}",
                "AND job_kind <> ALL($3::text[])"
            ),
            prune_terminal_jobs_sql!("some_jobs")
        );
    }

    #[test]
    fn each_interval_starts_with_the_next_task() {
        let tasks = [task("a"), task("b"), task("c")];
        let order = |turn| {
            rotated(&tasks, turn)
                .map(|task| task.name)
                .collect::<String>()
        };
        assert_eq!([0, 1, 2, 3].map(order), ["abc", "bca", "cab", "abc"]);
        assert_eq!(rotated(&[], 7).count(), 0);
        assert_eq!(tasks[1].item(), "catalog.b");
    }

    #[test]
    fn an_instant_is_whole_milliseconds() {
        let ago = hours_ago(24).unwrap();
        assert_eq!(ago.timestamp_subsec_nanos() % 1_000_000, 0);
        let off = epoch_ms() - ago.timestamp_millis() - 24 * 60 * 60 * 1000;
        assert!((0..60_000).contains(&off));
    }
}
