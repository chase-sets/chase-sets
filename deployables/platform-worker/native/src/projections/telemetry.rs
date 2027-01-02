//! What the host says of itself over OpenTelemetry, where the worker lets it. The lines
//! say why it ended and what a pass that did not finish ran into, by fixed names. None
//! carries an error's text, which may quote a statement, a row or an address. Why it ended
//! or panicked, and what a runner says itself (`notes`), go to the worker's log as well,
//! with or without telemetry (`console`). Where this program is the worker, that log is its own.
use super::console;
use crate::heard::{Of, Outcome, Said, host};
use chase_sets_projection_runner::{
    notes,
    postgres::{Error, holds},
    signals,
};
use chase_sets_projection_schedule::{Cause, operations::Worked};
use chase_sets_worker_front::server;
use std::{
    panic::PanicHookInfo,
    sync::{
        OnceLock,
        mpsc::{RecvTimeoutError, channel},
    },
    thread,
    time::Duration,
};

/// The host is a process of its own beside the worker's, so what the two count is told apart.
const SERVICE: &str = "platform-worker-native";
/// What a collector that does not answer may add to the host's end.
const FLUSH_LIMIT: Duration = Duration::from_secs(3);

/// Kept until the host ends, which sends what is left.
pub struct Exporting(Option<chase_sets_observability::Telemetry>);

/// Exports as the environment says, which the worker fills in only when it is to
/// (`WORKER_NATIVE_TELEMETRY`). Without that only the worker hears of it (`console`). Call it
/// outside of an asynchronous runtime. What a linked crate logs of its own is left out. A worker that
/// runs `alone` prints its lines where it has no collector: then nobody else speaks for it.
pub fn start(build: &str, alone: bool) -> Exporting {
    std::panic::set_hook(Box::new(panicked));
    holds::watch(held);
    signals::watch(
        chase_sets_observability::count,
        chase_sets_observability::took,
    );
    if alone {
        notes::watch(noted);
    } else {
        console::start();
        notes::watch(|level, line| console::say(level, "native-host.noted", line));
    }
    let telemetry = chase_sets_observability::init_only(SERVICE, build, module_path!());
    if telemetry.is_none() && alone {
        chase_sets_observability::print_only(module_path!());
    }
    Exporting(telemetry)
}

/// Sends what is left while the process still listens for signals.
pub async fn sent(exporting: Option<Exporting>) {
    let (sent, done) = tokio::sync::oneshot::channel::<()>();
    let sending = move || {
        drop(exporting);
        drop(sent);
    };
    if thread::Builder::new().spawn(sending).is_ok() {
        let _ = done.await;
    }
}

/// What a runner says itself, as the TypeScript worker's log has it.
fn noted(level: notes::Level, said: &str) {
    macro_rules! note {
        ($level:ident) => {
            tracing::$level!(
                r#type = "native-host.noted",
                runtime = "native",
                said,
                "The native host passed on a line of a runner."
            )
        };
    }
    match level {
        notes::Level::Info => note!(info),
        notes::Level::Warning => note!(warn),
        notes::Level::Error => note!(error),
    }
}

impl Drop for Exporting {
    fn drop(&mut self) {
        console::finish();
        let Some(telemetry) = self.0.take() else {
            return;
        };
        let (sent, done) = channel::<()>();
        let sending = move || {
            drop(telemetry);
            drop(sent);
        };
        if thread::Builder::new().spawn(sending).is_ok() {
            let _: Result<(), RecvTimeoutError> = done.recv_timeout(FLUSH_LIMIT);
        }
    }
}

/// Where it panicked. The message may quote a value.
fn panicked(info: &PanicHookInfo<'_>) {
    let place = info.location();
    let (file, line) = place.map_or(("", 0), |place| (place.file(), place.line()));
    tracing::error!(
        r#type = "native-host.panicked",
        file,
        line,
        "The native host panicked."
    );
    let place = format!("{file}:{line}");
    console::say(notes::Level::Error, "native-host.panicked", &place);
}

/// The incumbent worker's histogram of how long a transaction held its context's append lock.
fn held(hold: holds::Hold) {
    static HELD: OnceLock<chase_sets_observability::Histogram<f64>> = OnceLock::new();
    chase_sets_observability::duration(
        &HELD,
        "chase_sets_event_store_append_advisory_lock_hold_duration_ms",
        hold.took,
        &[
            ("outcome", hold.outcome),
            ("holder_kind", hold.holder),
            ("target_context", hold.target),
            ("source_context", hold.source),
            ("projection", hold.projection),
            ("subscription", hold.subscription),
        ],
    );
}

pub fn serving(groups: usize, jobs: usize) {
    tracing::info!(
        r#type = "native-host.serving",
        groups,
        jobs,
        "The native host serves its sockets."
    );
}

/// Why the host ended: asked to, or what it was at when it could not go on.
pub fn ended(done: Result<(), ()>, stage: &'static str) {
    match done {
        Ok(()) => tracing::info!(
            r#type = "native-host.ended",
            "The native host ended as it was asked to."
        ),
        Err(()) => {
            tracing::error!(
                r#type = "native-host.failed",
                stage,
                "The native host could not go on."
            );
            console::say(notes::Level::Error, "native-host.failed", stage);
        }
    }
}

/// A pass, a step or a job that did not finish. The worker hears only that it failed.
pub fn unfinished(asker: &str, error: &Error, took: Duration) {
    // It waits for another projection, which is no fault.
    if matches!(error, Error::Waiting) {
        return;
    }
    tracing::warn!(
        r#type = "native-host.unfinished",
        asker,
        error = name(error),
        durationMs = u64::try_from(took.as_millis()).unwrap_or(u64::MAX),
        "A native pass did not finish."
    );
}

/// A job's pass whose reply the worker would have refused as its runner counted it, so it
/// was changed: what the runner counted, how many failed items got another name or code,
/// and how many amounts were left out.
pub fn reworded((due, ran, acted): (u64, u64, u64), renamed: usize, left_out: usize) {
    tracing::warn!(
        r#type = "native-host.reworded",
        due,
        ran,
        acted,
        renamed,
        leftOut = left_out,
        "A native job's reply was changed to one the worker accepts."
    );
}

/// A database that this one uses let it open no session, so it waits until that answers again.
pub fn refused(asker: &str, error: &Error) {
    tracing::warn!(
        r#type = "native-host.refused",
        asker,
        error = name(error),
        "A database refused a native pass, which waits for it."
    );
}

/// What keeps a worker without Node from starting: names of parts and variables.
pub fn missing(lines: &[String]) {
    tracing::error!(
        r#type = "platform-worker.refused",
        missing = lines.join("; "),
        "The platform worker cannot run without Node with these settings."
    );
}

pub fn left_out(job: &str) {
    tracing::warn!(
        r#type = "native-job-host.not_composed",
        job,
        "Native job not started; this worker does not run the job."
    );
}

/// Its host ended unasked, so the program begins anew after a pause.
pub fn restarts(times: u32, pause: Duration) {
    tracing::warn!(
        r#type = "platform-worker.restarting",
        restarts = times,
        restartInMs = u64::try_from(pause.as_millis()).unwrap_or(u64::MAX),
        "The platform worker begins anew."
    );
}

pub fn no_port(port: u16) {
    tracing::error!(
        r#type = "platform-worker.listen_failed",
        port,
        "The platform worker could not listen."
    );
}

pub fn started(port: u16, worker_id: &str, profile: &str) {
    tracing::info!(
        r#type = "platform-worker.started",
        port,
        workerId = worker_id,
        runtimeProfile = profile,
        workerKind = "platform-worker",
        runtime = "native",
        "Platform worker listening."
    );
}

pub fn no_heartbeat(cause: Cause) {
    tracing::error!(
        r#type = "platform-worker.heartbeat.failed",
        cause = cause.word(),
        "Platform worker heartbeat failed."
    );
}

/// The next look of the schedule finds what it did not hear of.
pub fn unheard(source: &str, cause: Cause) {
    tracing::warn!(
        r#type = "projection-wake-relay.listener.disconnected",
        sourceContextName = source,
        cause = cause.word(),
        "The wake relay does not hear of a source's commits."
    );
}

/// How long an event took to the end of its group's turn. The TypeScript worker has the same for a
/// schedule that it tells of events.
pub fn event_to_turn(took: Duration) {
    static TOOK: OnceLock<chase_sets_observability::Histogram<f64>> = OnceLock::new();
    let name = "chase_sets_projection_event_to_turn_ms";
    chase_sets_observability::duration(&TOOK, name, took, &[("wake", "told")]);
}

pub fn unkept_cursor(source: &str, cause: Cause) {
    tracing::warn!(
        r#type = "projection-wake-relay.cursor.not_kept",
        sourceContextName = source,
        cause = cause.word(),
        "The wake relay's cursor of a source could not be moved."
    );
}

pub fn refunds_unread(cause: Cause) {
    tracing::warn!(
        r#type = "platform-worker.waiting-refunds.unread",
        cause = cause.word(),
        "Waiting refunds could not be read."
    );
}

/// The jobs that are late enough for the alert, the latest first, or why none could be read.
pub fn late_jobs(late: Result<&[(String, f64)], Cause>) {
    match late {
        Ok(late) => {
            let jobs = late.iter().take(8);
            let jobs: Vec<String> = jobs.map(|(job, s)| format!("{job} {s:.0} s")).collect();
            tracing::warn!(
                r#type = "platform-worker.jobs.late",
                count = late.len(),
                jobs = jobs.join(", "),
                "Timed jobs have not begun their next run."
            );
        }
        Err(cause) => tracing::warn!(
            r#type = "platform-worker.jobs.late_unread",
            cause = cause.word(),
            "How late the jobs are could not be read."
        ),
    }
}

/// The end of the worker's front.
pub fn front(told: server::Told) {
    match told {
        server::Told::DrainStarted { requests } => tracing::info!(
            r#type = "process.draining_started",
            requests,
            "Process graceful shutdown started."
        ),
        server::Told::TimedOut { requests } => tracing::warn!(
            r#type = "process.shutdown.timeout",
            requests,
            "Process graceful shutdown timed out."
        ),
        server::Told::Stopped { after } => tracing::info!(
            r#type = "process.shutdown.completed",
            durationMs = u64::try_from(after.as_millis()).unwrap_or(u64::MAX),
            "Process graceful shutdown completed."
        ),
    }
}

/// The schedule took none of the groups: `group` is the one it does not run as it was named.
pub fn refused_group(group: &str) {
    tracing::error!(
        r#type = "native-schedule.refused_groups",
        group,
        "The native host refused the schedule; no group is polled until it takes it."
    );
}

pub fn refused_job(job: &str) {
    tracing::error!(
        r#type = "native-job-schedule.refused_jobs",
        job,
        "The native host refused the schedule of its jobs; none of them runs until it takes it."
    );
}

/// One of the two schedules hangs, so the worker ends to be started anew.
pub fn silent() {
    tracing::error!(
        r#type = "native-schedule.silent",
        "A schedule said nothing for too long; the worker ends to begin anew."
    );
}

/// What came of an operation that an operator asked for.
pub fn worked(runner: &str, worked: &Worked) {
    match worked {
        Worked::Nothing => {}
        Worked::Succeeded => tracing::info!(
            r#type = "platform-worker.operation.succeeded",
            runner,
            "An operator's operation is done."
        ),
        Worked::Cancelled => tracing::info!(
            r#type = "platform-worker.operation.cancelled",
            runner,
            "An operator's operation was cancelled."
        ),
        Worked::Failed { words, queued } => tracing::error!(
            r#type = "platform-worker.runner.failed",
            runnerGroup = "operations",
            runner,
            runnerKind = "job",
            reason = words,
            queued,
            "Platform worker runner failed."
        ),
    }
}

/// What the host's schedules told, under the types the TypeScript worker logs it with.
pub fn said(said: &Said) {
    match said {
        Said::Started(Of::Groups) => tracing::info!(
            r#type = "native-schedule.started",
            "The native schedule started."
        ),
        Said::Started(Of::Jobs) => tracing::info!(
            r#type = "native-job-schedule.started",
            "The native schedule of jobs started."
        ),
        Said::Refused { contexts, misfits } => tracing::error!(
            r#type = "native-schedule.refused",
            contexts = contexts.join(","),
            misconfigured = misfits.join(","),
            "Databases refuse the native host; the groups and jobs that use them wait until they answer."
        ),
        Said::RefusedNoMore => tracing::info!(
            r#type = "native-schedule.refused_ended",
            "Every database answers the native host again."
        ),
        Said::Unread { contexts } => tracing::warn!(
            r#type = "native-schedule.unread",
            contexts = contexts.join(","),
            "The native schedule left contexts unread; the groups that use them wait."
        ),
        Said::UnreadNoMore => tracing::info!(
            r#type = "native-schedule.unread_ended",
            "The native schedule reads every context again."
        ),
        Said::Due(true) => tracing::info!(
            r#type = "native-jobs.due_unread_ended",
            "Which native jobs are due is read again."
        ),
        Said::Due(false) => tracing::warn!(
            r#type = "native-jobs.due_unread",
            "Which native jobs are due could not be read; none begins until it can."
        ),
        Said::Unconfirmed {
            group,
            stage,
            cause,
            code,
        } => tracing::warn!(
            r#type = format!("{}.pass_unconfirmed", host(group)),
            stage,
            cause,
            code,
            "Native group host pass was not confirmed."
        ),
        Said::Slow {
            group,
            outcome,
            ms,
            processed,
        } => tracing::warn!(
            r#type = format!("{}.pass_timing", host(group)),
            outcome,
            runMs = ms,
            processed,
            "A native host pass was slow or did not apply."
        ),
        Said::Recovery {
            group,
            outcome,
            reason,
        } => recovery(
            &format!("{}.recovery_{}", host(group), outcome.word()),
            *outcome,
            reason.as_deref(),
        ),
        Said::JobRan {
            job,
            counts: [due, ran, acted],
            ms,
            amounts,
            alarms,
        } => {
            const DONE: &str = "Native scheduled job completed.";
            let kind = job.as_str();
            match alarms {
                true => tracing::warn!(
                    r#type = kind,
                    runtime = "native",
                    due,
                    ran,
                    acted,
                    runMs = ms,
                    amounts,
                    "{DONE}"
                ),
                false => tracing::info!(
                    r#type = kind,
                    runtime = "native",
                    due,
                    ran,
                    acted,
                    runMs = ms,
                    amounts,
                    "{DONE}"
                ),
            }
        }
        Said::JobWarns {
            kind,
            words,
            amounts,
        } => tracing::warn!(r#type = kind, runtime = "native", amounts, "{words}"),
        Said::JobItemFailed { job, item, code } => tracing::error!(
            r#type = job.as_str(),
            runtime = "native",
            item,
            errorCode = code,
            "Native scheduled job item failed; the job runs again when it is next due."
        ),
        Said::JobFailed { job, words } => tracing::error!(
            r#type = "platform-worker.runner.failed",
            runnerGroup = "native-jobs",
            runner = job,
            runnerKind = "job",
            reason = words,
            "Platform worker runner failed."
        ),
        Said::JobLeaseLost { job } => tracing::warn!(
            r#type = "platform-worker.runner.lease_lost",
            runnerGroup = "native-jobs",
            runner = job,
            runnerKind = "job",
            "A native job's lease was lost while it ran."
        ),
    }
}

fn recovery(kind: &str, outcome: Outcome, reason: Option<&str>) {
    match outcome {
        Outcome::Failed => tracing::error!(
            r#type = kind,
            reason,
            "Native projection group recovery did not finish; it retries with backoff."
        ),
        Outcome::Blocked => tracing::warn!(
            r#type = kind,
            reason,
            "Native projection group rebuild waits for a blocked stream; its other streams stay current."
        ),
        Outcome::Recovered => {
            tracing::warn!(r#type = kind, "Native projection group recovered.");
        }
        Outcome::Contended => tracing::info!(
            r#type = kind,
            "Native projection group recovery is waiting for the group lease."
        ),
    }
}
fn name(error: &Error) -> &'static str {
    match error {
        Error::Identity => "identity",
        Error::Session => "session",
        Error::Lease => "lease",
        Error::Source => "source",
        Error::Generation => "generation",
        Error::Recovery => "recovery",
        Error::State => "state",
        Error::Handler => "handler",
        Error::TransactionBudget => "transaction-budget",
        Error::Overrun => "overrun",
        Error::Unsettled => "unsettled",
        Error::Waiting => "waiting",
        Error::Database => "database",
        Error::Cursor => "cursor",
        Error::Drain => "drain",
    }
}
