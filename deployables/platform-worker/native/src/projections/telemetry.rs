//! What the host says of itself over OpenTelemetry, where the worker lets it. The lines
//! say why it ended and what a pass that did not finish ran into, by fixed names. None
//! carries an error's text, which may quote a statement, a row or an address. Why it ended
//! or panicked, and what a runner says itself (`notes`), go to the worker's log as well,
//! with or without telemetry (`console`).
use super::console;
use chase_sets_projection_runner::{
    notes,
    postgres::{Error, holds},
    signals,
};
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
/// outside of an asynchronous runtime. What a linked crate logs of its own is left out.
pub fn start(build: &str) -> Exporting {
    console::start();
    std::panic::set_hook(Box::new(panicked));
    holds::watch(held);
    signals::watch(
        chase_sets_observability::count,
        chase_sets_observability::took,
    );
    notes::watch(|level, line| console::say(level, "native-host.noted", line));
    Exporting(chase_sets_observability::init_only(
        SERVICE,
        build,
        module_path!(),
    ))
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
