//! Private Unix sockets (owner-only named pipes on a Windows development
//! machine), one per hosted projection: the category projection always, and the
//! search and Saved List picker projections, each registered shared group (see
//! projections/shared.rs) and each registered scheduled job (see
//! projections/jobs.rs) only when the worker configures its socket. So is the idle
//! check, which only reads (see projections/idle.rs). One exact ASCII line followed
//! by EOF per connection; a named pipe cannot half-close, so there the line ends at
//! its newline. Each socket takes its run verb (`category.run`, `search.run`,
//! `picker.run`, `<group>.run`), its recovery verb (`*.recover`), one leased step
//! of its group's reset and replay, its rebuild verb (`*.rebuild`), an operator's
//! rebuild: the same step, resetting even a current group, and its retry verb
//! (`*.retry`), an operator's retry of one blocked stream. A job has only its run
//! verb, and the idle check only `idle.check`. The schedule's socket has verbs of its
//! own (see projections/schedule.rs). Readiness is local admission after
//! startup verification, not projection freshness.
// As in the library.
#![recursion_limit = "256"]

use chase_sets_catalog_bulk_review_jobs_runner::postgres::brake::Brake;
use chase_sets_discovery_category_runner::postgres::{
    self, Applied, BlockedStreamRetryState, Error, Recovered, Recovery, Request, Retried,
    STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_discovery_saved_list_picker_runner as picker;
use chase_sets_discovery_search_runner::postgres as search;
use chase_sets_projection_runner::{
    Replay,
    postgres::{
        GroupApplied, GroupRecovered, GroupRecovery, MemberPass,
        job::{JobPass, Schedule},
        lane,
        sweeps::Done,
    },
};
use chase_sets_projection_schedule::{
    admission::{Admission, LONGEST_PASS, Leases},
    postgres::{Context, Control, Databases},
};
use chase_sets_support_evidence_cleanup_runner::postgres as evidence_cleanup;
use guard::{Admits, Guard, Guarded, Told};
use job_schedule::{JobSchedule, ScheduledJob};
use promotion_readers::PromotionReaders;
use reach::{Database, Reach};
use schedule::{Hosted, Scheduler};
use std::{
    cell::Cell, future::Future, path::Path, pin::Pin, process::ExitCode, sync::Arc, task::Poll,
    time::Duration,
};
#[cfg(unix)]
use std::{
    fs::{self, Metadata, Permissions},
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
    task::JoinSet,
    time::{Instant, timeout},
};

#[path = "../projections/care.rs"]
mod care;
#[path = "../projections/check.rs"]
mod check;
#[path = "../projections/config.rs"]
mod config;
#[path = "../projections/console.rs"]
mod console;
#[path = "../projections/guard.rs"]
mod guard;
#[path = "../projections/heard.rs"]
mod heard;
#[path = "../projections/idle.rs"]
mod idle;
#[path = "../projections/job_schedule.rs"]
mod job_schedule;
#[path = "../projections/known.rs"]
mod known;
#[path = "../projections/leased.rs"]
mod leased;
#[path = "../projections/operator.rs"]
mod operator;
#[path = "../projections/operator_runs.rs"]
mod operator_runs;
#[path = "../projections/passes.rs"]
mod passes;
#[cfg(windows)]
#[path = "../projections/pipe.rs"]
mod pipe;
#[path = "../projections/program.rs"]
mod program;
#[path = "../projections/promotion_readers.rs"]
mod promotion_readers;
#[path = "../projections/reach.rs"]
mod reach;
#[path = "../projections/relay.rs"]
mod relay;
#[path = "../projections/schedule.rs"]
mod schedule;
#[path = "../projections/telemetry.rs"]
mod telemetry;
#[path = "../projections/turns.rs"]
mod turns;
#[path = "../projections/worker.rs"]
mod worker;
use chase_sets_platform_worker::{catalog_imports, jobs, shared};
#[cfg(test)]
#[path = "../projections/tests.rs"]
mod tests;

const IO_LIMIT: Duration = Duration::from_secs(2);
const CLIENTS: usize = 32;
// The market group's line is over 4 KiB with a managed database's names.
const FINGERPRINT_LIMIT: usize = 8192;
// A build without CHASE_SETS_BUILD_ID attests "unversioned"; the worker decides
// whether it accepts that.
const BUILD: &str = match option_env!("CHASE_SETS_BUILD_ID") {
    Some(build) => build,
    None => "unversioned",
};
// The Auth groups lowercase emails with Rust's case tables and stall on any
// character V8 would change differently, which holds only while Rust's tables
// are at least as new as the incumbent's Node (24.x, Unicode 17). An older
// toolchain does not compile the host.
const _: () = assert!(
    char::UNICODE_VERSION.0 >= 17,
    "The host needs a Rust toolchain with Unicode 17 case tables."
);
#[cfg(test)]
type Outcome = Result<Option<Applied>, Error>;
type RecoveryOutcome = Result<Option<Recovered>, Error>;

/// A leased step, other than a pass, on a socket that serves recovery.
#[derive(Clone, PartialEq, Eq, Debug)]
enum Step {
    Recover,
    Rebuild,
    /// An operator's retry of this blocked stream.
    Retry(String),
    /// An operator's retry of this blocked stream of the member at this index,
    /// on a socket whose group reads several sources.
    RetryMember(usize, String),
}
impl Step {
    fn request(&self) -> Option<Request> {
        match self {
            Step::Recover => Some(Request::Recover),
            Step::Rebuild => Some(Request::Rebuild),
            Step::Retry(_) | Step::RetryMember(..) => None,
        }
    }
}
/// What a step did.
#[derive(Debug, PartialEq, Eq)]
enum Stepped {
    Recovered(Recovered),
    Retried(Retried),
}
type StepOutcome = Result<Option<Stepped>, Error>;

/// What a step of a multi-source group did.
#[derive(Debug, PartialEq, Eq)]
enum GroupStepped {
    Recovered(GroupRecovered),
    Retried(Retried),
}
type GroupStepOutcome = Result<Option<GroupStepped>, Error>;

/// A leased call's reply line, when it ran.
trait Line {
    fn line(self) -> String;

    /// The events a pass applied.
    fn processed(&self) -> u64 {
        0
    }
}

/// One pass: `applied <owner> <token> <checkpoint> <processed>`.
impl Line for Applied {
    fn line(self) -> String {
        format!(
            "applied {} {} {} {}\n",
            self.owner_id, self.fencing_token, self.checkpoint, self.processed
        )
    }

    fn processed(&self) -> u64 {
        self.processed
    }
}

impl Line for Stepped {
    fn line(self) -> String {
        match self {
            Stepped::Recovered(step) => recovery_reply(Ok(Some(step))),
            Stepped::Retried(retried) => retry_reply(retried),
        }
    }
}

/// Each member that ran, in member order: its checkpoint and the events it
/// applied, `<checkpoint> <processed>`.
fn members_line(members: &[MemberPass], processed: bool) -> String {
    members
        .iter()
        .map(|m| {
            if processed {
                format!(" {} {}", m.checkpoint, m.processed)
            } else {
                format!(" {}", m.checkpoint)
            }
        })
        .collect()
}

/// One pass of a multi-source group: `applied <owner> <token> <n>` and each of
/// the n members that ran, in member order. It begins with `waiting` when an event
/// of one of them waits for another projection.
impl Line for GroupApplied {
    fn line(self) -> String {
        format!(
            "{} {} {} {}{}\n",
            if self.waits { "waiting" } else { "applied" },
            self.owner_id,
            self.fencing_token,
            self.members.len(),
            members_line(&self.members, true)
        )
    }

    fn processed(&self) -> u64 {
        self.members.iter().map(|member| member.processed).sum()
    }
}

/// One leased step of a multi-source group: `recovery <owner> <token> <step>`,
/// where a replay or completion names its count of members and each one's
/// checkpoint (and events applied, for a replay).
impl Line for GroupStepped {
    fn line(self) -> String {
        match self {
            GroupStepped::Recovered(GroupRecovered {
                owner_id,
                fencing_token,
                step,
            }) => {
                let step = match step {
                    GroupRecovery::Current => "current".into(),
                    GroupRecovery::Reset => "reset".into(),
                    GroupRecovery::Replayed { members } => {
                        format!("replayed {}{}", members.len(), members_line(&members, true))
                    }
                    GroupRecovery::Completed { members } => {
                        format!(
                            "completed {}{}",
                            members.len(),
                            members_line(&members, false)
                        )
                    }
                };
                format!("recovery {owner_id} {fencing_token} {step}\n")
            }
            GroupStepped::Retried(retried) => retry_reply(retried),
        }
    }
}

impl Line for JobPass {
    fn line(self) -> String {
        Done::from(self).line()
    }
}

/// What the idle check read of each context, then `end`, so that a reply cut short is
/// never taken for a whole one.
impl Line for idle::Answer {
    fn line(self) -> String {
        let mut reply = String::new();
        for line in self.0.iter().flatten() {
            reply.push_str(line);
            reply.push('\n');
        }
        reply + "end\n"
    }
}

/// The most failed items one reply names. `due` less `ran` counts them all.
const FAILED_NAMED: usize = 8;
/// The most amounts one reply has.
const MEASURED: usize = 4;
/// The most a reply counts: the worker reads nine digits.
const COUNTED: u64 = 999_999_999;

/// One pass of a job: `not-due`, `contended` while another worker holds the job's lease,
/// or `ran <due> <ran> <acted>`, then each item that failed without ending the pass as
/// ` <item>=<SQLSTATE>`, or ` <item>=-` when the server gave no code, then each amount it
/// measured as ` <name>:<amount>`.
///
/// The worker takes any other reply for a pass that failed (`parseJobReply`). By now the
/// pass has committed what it did, so its runner's counts and words are written as a reply
/// the worker accepts: what acted also ran, and what ran or failed was also due. The log
/// says when that changed them.
impl Line for Done {
    fn line(self) -> String {
        let (due, ran, acted) = match self.pass {
            JobPass::Contended => return "contended\n".into(),
            JobPass::NotDue => return "not-due\n".into(),
            JobPass::Ran { due, ran, acted } => (due, ran, acted),
        };
        let counted = (due, ran, acted);
        let failed = self.failed.len() as u64;
        let most = COUNTED.saturating_sub(failed);
        let acted = acted.min(most);
        let ran = ran.clamp(acted, most);
        let due = due.clamp((ran + failed).min(COUNTED), COUNTED);
        let mut line = format!("ran {due} {ran} {acted}");
        let mut renamed = 0;
        for failed in self.failed.iter().take(FAILED_NAMED) {
            let code = match failed.code.as_deref() {
                None => "-",
                Some(code) if is_code(code) => code,
                Some(_) => "unnamed-failure",
            };
            let item = item_name(&failed.item);
            renamed +=
                usize::from(item != failed.item || failed.code.as_deref().unwrap_or("-") != code);
            line.push_str(&format!(" {item}={code}"));
        }
        let mut measured = 0;
        let amounts = self.amounts.iter();
        for (name, amount) in amounts.filter(|(n, a)| is_amount(n, a)).take(MEASURED) {
            measured += 1;
            line.push_str(&format!(" {name}:{amount}"));
        }
        let left_out = self.amounts.len() - measured;
        if counted != (due, ran, acted) || renamed + left_out > 0 {
            telemetry::reworded(counted, renamed, left_out);
        }
        line.push('\n');
        line
    }
}

/// An item's name in a reply: 96 letters, digits, dots, hyphens and underscores at most.
fn item_name(item: &str) -> String {
    let named = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
    let name: String = item
        .chars()
        .take(96)
        .map(|c| if named(c) { c } else { '_' })
        .collect();
    if name.is_empty() {
        return "unnamed".into();
    }
    name
}

/// Whether the worker reads `code` as why an item failed: a SQLSTATE, `unrenderable`, or
/// two to four words, which may end in a provider's status and error type.
fn is_code(code: &str) -> bool {
    let all = |text: &str, is: fn(&u8) -> bool| text.bytes().all(|byte| is(&byte));
    if code == "unrenderable"
        || code.len() == 5 && all(code, |b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        return true;
    }
    let parts: Vec<&str> = code.split('-').collect();
    let word = |part: &&&str| (2..=20).contains(&part.len()) && all(part, u8::is_ascii_lowercase);
    let words = parts.iter().take_while(word).count();
    let status = |part: &str| part.len() == 3 && all(part, u8::is_ascii_digit);
    let kind = |part: &str| (1..=64).contains(&part.len()) && all(part, u8::is_ascii_alphanumeric);
    (2..=4).contains(&words)
        && match &parts[words..] {
            [] => true,
            [at] => status(at),
            [at, of] => status(at) && kind(of),
            _ => false,
        }
}

/// Whether the worker reads this as an amount: `<name>Amount` and two decimals.
fn is_amount(name: &str, amount: &str) -> bool {
    let all = |text: &str, is: fn(&u8) -> bool| text.bytes().all(|byte| is(&byte));
    let named = name.strip_suffix("Amount").is_some_and(|of| {
        of.starts_with(|c: char| c.is_ascii_lowercase())
            && of.len() <= 26
            && all(of, u8::is_ascii_alphabetic)
    });
    let whole = amount.strip_prefix('-').unwrap_or(amount).split_once('.');
    named
        && whole.is_some_and(|(units, cents)| {
            (1..=12).contains(&units.len())
                && cents.len() == 2
                && all(units, u8::is_ascii_digit)
                && all(cents, u8::is_ascii_digit)
        })
}

fn reply<T: Line>(result: Result<Option<T>, Error>) -> String {
    match result {
        Ok(Some(done)) => done.line(),
        Ok(None) => "contended\n".into(),
        Err(error) => failure(error).into(),
    }
}

/// A pass whose time ran out gave its lease back: only its own group waits. One that
/// ended at an event that waits for another projection did not fail either.
fn failure(error: Error) -> &'static str {
    match error {
        Error::Overrun => "overrun\n",
        Error::Waiting => "waiting\n",
        _ => "failed\n",
    }
}

/// One leased recovery step: `recovery <owner> <token> <step>`.
fn recovery_reply(result: RecoveryOutcome) -> String {
    let Recovered {
        owner_id,
        fencing_token,
        step,
    } = match result {
        Ok(Some(recovered)) => recovered,
        Ok(None) => return "contended\n".into(),
        Err(error) => return failure(error).into(),
    };
    let step = match step {
        Recovery::Current => "current".into(),
        Recovery::Reset => "reset".into(),
        Recovery::Replayed {
            checkpoint,
            processed,
        } => format!("replayed {checkpoint} {processed}"),
        Recovery::Completed { checkpoint } => format!("completed {checkpoint}"),
    };
    format!("recovery {owner_id} {fencing_token} {step}\n")
}

/// One leased retry: `retry <owner> <token> <inspected> <applied> <state>`, where
/// the state is `resolved`, `already-resolved`, or why the stream is still blocked.
fn retry_reply(retried: Retried) -> String {
    let Retried {
        owner_id,
        fencing_token,
        retry,
    } = retried;
    let state = match retry.state {
        BlockedStreamRetryState::Resolved => "resolved",
        BlockedStreamRetryState::AlreadyResolved => "already-resolved",
        BlockedStreamRetryState::StillBlocked(reason) => match reason {
            StillBlocked::Transient => "transient",
            StillBlocked::Poison => "poison",
            StillBlocked::Deferred => "deferred",
            StillBlocked::CascadeIncomplete => "cascade",
            StillBlocked::Deadline => "deadline",
        },
    };
    format!(
        "retry {owner_id} {fencing_token} {} {} {state}\n",
        retry.inspected, retry.applied
    )
}

#[cfg(test)]
fn step_reply(result: StepOutcome) -> String {
    reply(result)
}

/// Control allows immediate reacquisition by the same owner. Never reuse it
/// after an uncertain drain or an unconfirmed release.
fn retires<T>(result: &Result<T, Error>) -> bool {
    matches!(result, Err(Error::Drain | Error::Lease))
}

/// What a socket admits: its pass, a leased recovery step, an operator's
/// rebuild step, or an operator's retry of one stream. Each kind (each stream,
/// for a retry) forms its own flights.
#[derive(Clone, PartialEq, Eq, Debug)]
enum Kind {
    Run,
    Recover,
    Rebuild,
    Retry(String),
    RetryMember(usize, String),
}

/// The work in flight; it settles to its reply and whether it retires the owner.
enum Flight<F, G> {
    Run(std::pin::Pin<Box<F>>),
    Recover(std::pin::Pin<Box<G>>),
}
impl<A, S, F, G> Flight<F, G>
where
    A: Line,
    S: Line,
    F: Future<Output = Result<Option<A>, Error>>,
    G: Future<Output = Result<Option<S>, Error>>,
{
    async fn settle(&mut self) -> (String, bool) {
        match self {
            Flight::Run(pass) => {
                let result = pass.await;
                let retire = retires(&result);
                (reply(result), retire)
            }
            Flight::Recover(step) => {
                let result = step.await;
                let retire = retires(&result);
                (reply(result), retire)
            }
        }
    }
}

/// A socket's recovery verbs: a step that resets only when the group needs it,
/// an operator's rebuild, which resets even a current group, and an operator's
/// retry of one blocked stream.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Verbs {
    recover: &'static str,
    rebuild: &'static str,
    retry: &'static str,
    /// The group's subscriptions: a retry of a group of several names its member.
    members: usize,
}

/// A socket's recovery verbs and step, when it serves recovery.
type Recover<H> = Option<(Verbs, H)>;

/// For a socket that serves no recovery.
fn no_recovery() -> Recover<fn(Step) -> std::future::Ready<StepOutcome>> {
    None
}

/// What this host would run, against what: its build, the runner's replay
/// contract, any setting that changes the projection's output, and the three
/// database bindings. The worker compares it with its own configuration before
/// every pass; the generation is checked per pass.
fn fingerprint(build: &str, r: &Replay, setting: &str, binding: &str) -> Option<String> {
    if !build_valid(build) {
        return None;
    }
    let mut events = r.event_types.to_vec();
    events.sort_unstable();
    let line = format!(
        "fingerprint v1 build={build} source={} target={} subscription={}@{} projection={}@{} checkpoint={} lease={} events={} {setting}{binding}\n",
        r.source,
        r.target,
        r.subscription,
        r.version,
        r.projection,
        r.revision,
        r.checkpoint,
        r.lease,
        events.join(","),
    );
    // The worker reads at most this many bytes.
    (line.len() <= FINGERPRINT_LIMIT).then_some(line)
}

fn build_valid(build: &str) -> bool {
    (1..=64).contains(&build.len())
        && build
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// A multi-source group's fingerprint: the build, the group's target,
/// projection, revision and lease, then each member in member order (its
/// source, subscription, checkpoint, manifest order, events and any stream
/// prefixes), that it is a reaction, the indexing decision of a group that reads
/// it, then the bindings of every source, the target, each further context its
/// handlers read and the control plane.
fn group_fingerprint(
    build: &str,
    members: &[shared::Member],
    reaction: bool,
    indexing: Option<bool>,
    binding: &str,
) -> Option<String> {
    let first = members.first()?.replay;
    if !build_valid(build) {
        return None;
    }
    let mut line = format!(
        "fingerprint v1 build={build} target={} projection={}@{} lease={}",
        first.target, first.projection, first.revision, first.lease
    );
    for member in members {
        let r = member.replay;
        let mut events = r.event_types.to_vec();
        events.sort_unstable();
        line.push_str(&format!(
            " source={} subscription={}@{} checkpoint={} order={} events={}",
            r.source,
            r.subscription,
            r.version,
            r.checkpoint,
            member.order,
            events.join(","),
        ));
        let streams = streams_setting(member.streams)?;
        if !streams.is_empty() {
            line.push(' ');
            line.push_str(streams.trim_end());
        }
    }
    if reaction {
        line.push_str(" handler=reaction");
    }
    if let Some(indexing) = indexing {
        line.push_str(if indexing {
            " indexing=on"
        } else {
            " indexing=off"
        });
    }
    line.push_str(&format!(" {binding}\n"));
    (line.len() <= FINGERPRINT_LIMIT).then_some(line)
}

/// A job's fingerprint: the build, the job, the context its schedule names, its
/// lease, the interval it claims its schedule for, and the bindings of every
/// context it works on and the control plane.
fn job_fingerprint(
    build: &str,
    schedule: &Schedule,
    interval_ms: i32,
    binding: &str,
) -> Option<String> {
    let line = format!(
        "fingerprint v1 build={build} job={} target={} lease={} interval={interval_ms} {binding}\n",
        schedule.name,
        schedule.target,
        schedule.lease(),
    );
    (build_valid(build) && line.len() <= FINGERPRINT_LIMIT).then_some(line)
}

/// The idle check's fingerprint: the build and each context it reads, with where and
/// as whom.
fn idle_fingerprint(build: &str, binding: &str) -> Option<String> {
    let line = format!("fingerprint v1 build={build} check=idle {binding}\n");
    (build_valid(build) && line.len() <= FINGERPRINT_LIMIT).then_some(line)
}

/// The schedule's fingerprint: the build, as whom the host admits its passes, the jobs that
/// run beside the groups, those among them that deliver, and each database it reads or publishes to.
fn schedule_fingerprint(
    build: &str,
    schedule: &config::Scheduling,
    binding: &str,
) -> Option<String> {
    let line = format!(
        "fingerprint v1 build={build} check=schedule owner={} apart={} deliveries={} {binding}\n",
        schedule.owner,
        schedule.apart.join(","),
        schedule.deliveries.join(","),
    );
    (build_valid(build) && line.len() <= FINGERPRINT_LIMIT).then_some(line)
}

/// A bound endpoint that yields one connection per accept.
trait Accept {
    type Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static;
    fn accept(&mut self) -> impl Future<Output = std::io::Result<Self::Stream>>;
}

#[cfg(unix)]
impl Accept for UnixListener {
    type Stream = UnixStream;
    async fn accept(&mut self) -> std::io::Result<UnixStream> {
        UnixListener::accept(self).await.map(|(stream, _)| stream)
    }
}

#[cfg(windows)]
impl Accept for pipe::PipeListener {
    type Stream = tokio::net::windows::named_pipe::NamedPipeServer;
    async fn accept(&mut self) -> std::io::Result<Self::Stream> {
        pipe::PipeListener::accept(self).await
    }
}

/// A named pipe has no half-close, so its frame ends at the first newline.
const NEWLINE_FRAMES: bool = cfg!(windows);

/// Reads one frame of at most `limit` bytes plus one: to EOF, or with
/// `newline` to the end of the read that delivers the first newline. Bytes
/// that arrive in that read still make the frame refuse; bytes written after it
/// are never read. Only this user can open the pipe, and the worker writes each
/// frame in one write.
async fn read_frame<S: AsyncRead + Unpin>(
    stream: &mut S,
    limit: usize,
    newline: bool,
    buf: &mut Vec<u8>,
) -> std::io::Result<()> {
    let mut frame = stream.take(limit as u64 + 1);
    if !newline {
        return frame.read_to_end(buf).await.map(drop);
    }
    let mut chunk = [0u8; 512];
    loop {
        let read = frame.read(&mut chunk).await?;
        buf.extend_from_slice(&chunk[..read]);
        if read == 0 || chunk[..read].contains(&b'\n') {
            return Ok(());
        }
    }
}

async fn write<S: AsyncWrite + Unpin>(mut stream: S, response: String) {
    let _ = timeout(IO_LIMIT, stream.write_all(response.as_bytes())).await;
}

/// The alias setting the search host attests; it changes every search document.
fn search_setting(aliases: bool) -> &'static str {
    if aliases {
        "aliases=on "
    } else {
        "aliases=off "
    }
}

/// A shared group's setting: its stream prefixes, then that it is a reaction,
/// then the indexing decision of a group that reads it, as the worker's single-source fingerprint orders them.
fn shared_setting(group: &shared::Group, indexing: bool) -> Option<String> {
    let mut setting = streams_setting(group.streams)?;
    if group.reaction {
        setting.push_str("handler=reaction ");
    }
    if group.indexing {
        setting.push_str(if indexing {
            "indexing=on "
        } else {
            "indexing=off "
        });
    }
    Some(setting)
}

/// The stream prefixes a runner reads, which the host attests as a setting since
/// they change which facts a pass applies: `streams=<prefix>,... `, or nothing
/// for a runner that reads every stream of its source.
fn streams_setting(prefixes: &[&str]) -> Option<String> {
    if prefixes.is_empty() {
        return Some(String::new());
    }
    prefixes
        .iter()
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_graphic() && b != b','))
        .then(|| format!("streams={} ", prefixes.join(",")))
}

/// The stream a retry frame names: `<verb> <stream id as lowercase hex> <fingerprint>`.
/// The id is one to STREAM_ID_LIMIT bytes of UTF-8 without NUL.
fn retry_stream(frame: &[u8], verb: &str, fingerprint: &str) -> Option<String> {
    stream_id(
        frame
            .strip_prefix(verb.as_bytes())?
            .strip_prefix(b" ")?
            .strip_suffix(fingerprint.as_bytes())?
            .strip_suffix(b" ")?,
    )
}

/// The member and stream a multi-source group's retry frame names:
/// `<verb> <member index> <stream id as lowercase hex> <fingerprint>`, the index
/// one decimal digit below the group's member count.
fn retry_member(
    frame: &[u8],
    verb: &str,
    members: usize,
    fingerprint: &str,
) -> Option<(usize, String)> {
    let rest = frame.strip_prefix(verb.as_bytes())?.strip_prefix(b" ")?;
    let (&[digit, b' '], rest) = rest.split_first_chunk::<2>()? else {
        return None;
    };
    let member = usize::from(digit.checked_sub(b'0')?);
    if member >= members.min(10) {
        return None;
    }
    let hex = rest
        .strip_suffix(fingerprint.as_bytes())?
        .strip_suffix(b" ")?;
    Some((member, stream_id(hex)?))
}

/// A stream id sent as lowercase hex: one to STREAM_ID_LIMIT bytes of UTF-8
/// without NUL.
fn stream_id(hex: &[u8]) -> Option<String> {
    if hex.is_empty()
        || !hex.len().is_multiple_of(2)
        || hex.len() > 2 * STREAM_ID_LIMIT
        || !hex.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let digit = |b: u8| {
        if b.is_ascii_digit() {
            b - b'0'
        } else {
            b - b'a' + 10
        }
    };
    // The length is even, so no remainder is left over.
    let bytes = hex
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&[high, low]| digit(high) << 4 | digit(low))
        .collect();
    String::from_utf8(bytes)
        .ok()
        .filter(|id| !id.contains('\0'))
}

async fn request<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    verb: &'static str,
    recover: Option<Verbs>,
    fingerprint: Arc<str>,
) -> Option<(S, Kind)> {
    let mut buf = Vec::new();
    // A pass runs only for a worker that expects exactly this host: the run frame
    // repeats the worker's expected fingerprint, so a host that replaced the one
    // the worker attested refuses instead of running. So does a recovery step.
    let run = format!("{verb} {fingerprint}");
    let recovery = recover.map(|verbs| format!("{} {fingerprint}", verbs.recover));
    let rebuild = recover.map(|verbs| format!("{} {fingerprint}", verbs.rebuild));
    let retry = recover.map(|verbs| verbs.retry);
    let members = recover.map_or(1, |verbs| verbs.members);
    // A group of several members' retry also names the member: a digit and a space.
    let index = if members > 1 { 2 } else { 0 };
    let longest = run
        .len()
        .max(recovery.as_ref().map_or(0, String::len))
        .max(rebuild.as_ref().map_or(0, String::len))
        .max(retry.map_or(0, |verb| {
            verb.len() + 2 + index + 2 * STREAM_ID_LIMIT + fingerprint.len()
        }));
    // The extra byte rejects trailing input without waiting for an unbounded EOF.
    let read = timeout(
        IO_LIMIT,
        read_frame(&mut stream, longest, NEWLINE_FRAMES, &mut buf),
    )
    .await;
    if matches!(read, Ok(Ok(_))) {
        if buf == run.as_bytes() {
            return Some((stream, Kind::Run));
        }
        if recovery.is_some_and(|recovery| buf == recovery.as_bytes()) {
            return Some((stream, Kind::Recover));
        }
        if rebuild.is_some_and(|rebuild| buf == rebuild.as_bytes()) {
            return Some((stream, Kind::Rebuild));
        }
        if members > 1 {
            if let Some((member, id)) =
                retry.and_then(|verb| retry_member(&buf, verb, members, &fingerprint))
            {
                return Some((stream, Kind::RetryMember(member, id)));
            }
        } else if let Some(id) = retry.and_then(|verb| retry_stream(&buf, verb, &fingerprint)) {
            return Some((stream, Kind::Retry(id)));
        }
    }
    let response = match (read, buf.as_slice()) {
        (Ok(Ok(_)), b"live\n") => "live\n",
        (Ok(Ok(_)), b"ready\n") => "ready\n",
        (Ok(Ok(_)), b"fingerprint\n") => &fingerprint,
        _ => "refused\n",
    };
    write(stream, response.into()).await;
    None
}

type Admitted<S> = Option<(S, Kind)>;

fn respond<S: AsyncWrite + Unpin + Send + 'static>(
    clients: &mut JoinSet<Admitted<S>>,
    stream: S,
    response: String,
) {
    clients.spawn(async move {
        write(stream, response).await;
        None
    });
}

#[allow(clippy::too_many_arguments)]
async fn serve<
    L: Accept,
    A: Line,
    S: Line,
    F: Future<Output = Result<Option<A>, Error>>,
    G: Future<Output = Result<Option<S>, Error>>,
>(
    mut listener: L,
    verb: &'static str,
    fingerprint: Arc<str>,
    run: impl Fn() -> F,
    recover: Recover<impl Fn(Step) -> G>,
    shutdown: impl Future<Output = ()>,
    on_stop: impl Fn(),
    #[cfg(test)] admitted: &tokio::sync::Notify,
) -> Result<(), ()> {
    let recover_verbs = recover.as_ref().map(|(verbs, _)| *verbs);
    let mut clients = JoinSet::new();
    // The admitted group the next flight answers, all of one kind.
    let mut waiters = Vec::new();
    let mut waiting = Kind::Run;
    // Requests admitted during a flight, in arrival order.
    let mut next: Vec<(L::Stream, Kind)> = Vec::new();
    let mut flight: Option<Flight<F, G>> = None;
    let mut shutdown = std::pin::pin!(shutdown);
    let mut stopped = false;
    let mut signalled = false;
    let mut status = Ok(());
    loop {
        if stopped {
            // Tell the host the moment this service stops, before it drains.
            if !signalled {
                signalled = true;
                on_stop();
            }
            if flight.is_none() {
                next.extend(waiters.drain(..).map(|stream| (stream, waiting.clone())));
            }
            for (stream, _) in next.drain(..) {
                respond(&mut clients, stream, "failed\n".into());
            }
            if flight.is_none() && clients.is_empty() {
                return status;
            }
        }
        tokio::select! {
            biased;
            () = &mut shutdown, if !stopped => stopped = true,
            // A group is only scheduled until its first poll. Shutdown above
            // wins before that poll; only an already started pass must drain.
            (response, retire) = async {
                flight
                    .get_or_insert_with(|| match (&waiting, &recover) {
                        (Kind::Recover, Some((_, step))) => {
                            Flight::Recover(Box::pin(step(Step::Recover)))
                        }
                        (Kind::Rebuild, Some((_, step))) => {
                            Flight::Recover(Box::pin(step(Step::Rebuild)))
                        }
                        (Kind::Retry(stream), Some((_, step))) => {
                            Flight::Recover(Box::pin(step(Step::Retry(stream.clone()))))
                        }
                        (Kind::RetryMember(member, stream), Some((_, step))) => {
                            Flight::Recover(Box::pin(step(Step::RetryMember(*member, stream.clone()))))
                        }
                        _ => Flight::Run(Box::pin(run())),
                    })
                    .settle()
                    .await
            }, if !waiters.is_empty() => {
                flight = None;
                if retire {
                    stopped = true;
                    status = Err(());
                }
                for stream in waiters.drain(..) {
                    respond(&mut clients, stream, response.clone());
                }
                // The oldest queued request's kind forms the next group; the
                // other kind keeps its place for the flight after it.
                if !stopped && let Some((_, kind)) = next.first() {
                    let kind = kind.clone();
                    waiting = kind.clone();
                    let (now, later) = std::mem::take(&mut next)
                        .into_iter()
                        .partition::<Vec<_>, _>(|(_, k)| *k == kind);
                    waiters.extend(now.into_iter().map(|(stream, _)| stream));
                    next = later;
                }
            }
            Some(client) = clients.join_next(), if !clients.is_empty() => {
                if let Ok(Some((stream, kind))) = client {
                    if stopped {
                        respond(&mut clients, stream, "failed\n".into());
                    } else if flight.is_some() || (!waiters.is_empty() && kind != waiting) {
                        // The active pass may already have read its Catalog horizon.
                        // Only a pass started after admission can answer this request.
                        next.push((stream, kind));
                    } else {
                        waiting = kind;
                        waiters.push(stream);
                    }
                    #[cfg(test)]
                    admitted.notify_one();
                }
            }
            accepted = listener.accept(), if !stopped && clients.len() + waiters.len() + next.len() < CLIENTS => {
                match accepted {
                    Ok(stream) => { clients.spawn(request(stream, verb, recover_verbs, fingerprint.clone())); }
                    Err(_) => {
                        status = Err(());
                        stopped = true;
                    }
                }
            }
        }
    }
}

#[cfg(unix)]
type Listener = UnixListener;
#[cfg(unix)]
type Mark = Metadata;
#[cfg(windows)]
type Listener = pipe::PipeListener;
/// A pipe instance closes with its handle; nothing is left to remove.
#[cfg(windows)]
type Mark = ();

#[cfg(unix)]
fn effective_uid() -> u32 {
    // SAFETY: geteuid takes no arguments and has no preconditions.
    unsafe { libc::geteuid() }
}

#[cfg(unix)]
fn private_directory(path: &Path, uid: u32) -> Result<(), ()> {
    let dir = fs::symlink_metadata(path.parent().ok_or(())?).map_err(|_| ())?;
    // No other principal may reach the socket between bind and chmod.
    if !dir.is_dir() || dir.uid() != uid || dir.mode() & 0o077 != 0 {
        return Err(());
    }
    Ok(())
}

/// The socket must go in a private directory this user owns.
#[cfg(unix)]
fn private_endpoint(path: &Path) -> Result<(), ()> {
    private_directory(path, effective_uid())
}

/// A pipe name has no directory; its own DACL keeps other users out.
#[cfg(windows)]
fn private_endpoint(_: &Path) -> Result<(), ()> {
    Ok(())
}

#[cfg(windows)]
fn bind_private(path: &Path) -> Result<(Listener, Mark), ()> {
    pipe::PipeListener::bind(path)
        .map(|listener| (listener, ()))
        .map_err(|_| ())
}

#[cfg(windows)]
fn remove_bound(_: &Path, (): &Mark) -> Result<(), ()> {
    Ok(())
}

#[cfg(unix)]
fn bind_private(path: &Path) -> Result<(UnixListener, Metadata), ()> {
    let uid = effective_uid();
    private_directory(path, uid)?;
    // Never unlink a preexisting socket (another process may still be draining).
    let listener = UnixListener::bind(path).map_err(|_| ())?;
    let bound = fs::symlink_metadata(path).map_err(|_| ())?;
    if !bound.file_type().is_socket() || bound.uid() != uid {
        return Err(());
    }
    if fs::set_permissions(path, Permissions::from_mode(0o600)).is_err()
        || !fs::symlink_metadata(path)
            .is_ok_and(|current| same_socket(&bound, &current) && current.mode() & 0o7777 == 0o600)
    {
        let _ = remove_bound(path, &bound);
        return Err(());
    }
    Ok((listener, bound))
}

#[cfg(unix)]
fn same_socket(bound: &Metadata, current: &Metadata) -> bool {
    current.file_type().is_socket()
        && bound.uid() == current.uid()
        && (bound.dev(), bound.ino()) == (current.dev(), current.ino())
}

#[cfg(unix)]
fn remove_bound(path: &Path, bound: &Metadata) -> Result<(), ()> {
    if !same_socket(bound, &fs::symlink_metadata(path).map_err(|_| ())?) {
        return Err(());
    }
    fs::remove_file(path).map_err(|_| ())
}

fn owner_id(projection: &str) -> Result<String, ()> {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| ())?;
    Ok(format!(
        "native-{projection}-{:032x}",
        u128::from_be_bytes(nonce)
    ))
}

/// The outer deadline for one fenced pass. The runners' own connect, lease and
/// pass deadlines fire first; reaching this one counts as an uncertain drain.
const PASS_LIMIT: Duration = LONGEST_PASS;
/// What the host may take after its last passes to give back the claims its lanes
/// kept for a next one. The worker gives it 85 s in all.
const GIVE_BACK_LIMIT: Duration = Duration::from_secs(5);

/// Checking every database but the control plane once, before the sockets open.
const REACH_LIMIT: Duration = Duration::from_secs(16);

type Bound = (Listener, Mark);

/// Binds every socket in order. If one fails, those already bound are removed
/// again: the host serves all of its projections or none.
fn bind_all(paths: &[&Path]) -> Result<Vec<Bound>, ()> {
    let mut bound: Vec<Bound> = Vec::with_capacity(paths.len());
    for path in paths {
        match bind_private(path) {
            Ok(socket) => bound.push(socket),
            Err(()) => {
                for (path, (listener, mark)) in paths.iter().zip(bound) {
                    drop(listener);
                    let _ = remove_bound(path, &mark);
                }
                return Err(());
            }
        }
    }
    Ok(bound)
}

async fn wait_stop(mut stopping: watch::Receiver<bool>) {
    let _ = stopping.wait_for(|stopped| *stopped).await;
}

type Served<'a> = Pin<Box<dyn Future<Output = Result<(), ()>> + 'a>>;
/// One hosted projection's service, started with the host's shared stop.
type Service<'a> =
    Box<dyn FnOnce(watch::Receiver<bool>, Arc<watch::Sender<bool>>) -> Served<'a> + 'a>;

/// Polls every future to completion together, in place.
async fn join_all<T>(mut futures: Vec<Pin<Box<dyn Future<Output = T> + '_>>>) -> Vec<T> {
    let mut results: Vec<Option<T>> = futures.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (future, result) in futures.iter_mut().zip(results.iter_mut()) {
            if result.is_none() {
                match future.as_mut().poll(cx) {
                    Poll::Ready(value) => *result = Some(value),
                    Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;
    results.into_iter().flatten().collect()
}

/// Runs every hosted service until termination. Any service stopping
/// (termination, or an uncertain drain or release) stops the others at once, so
/// the worker restarts the whole host, never part of it. A pass already in
/// flight still drains. `stop` is true from then on. Results are in service order.
async fn serve_all<'a>(
    stop: watch::Sender<bool>,
    terminated: impl Future<Output = ()>,
    services: Vec<Service<'a>>,
) -> Vec<Result<(), ()>> {
    let stopping = stop.subscribe();
    let stop = Arc::new(stop);
    let terminate = async {
        tokio::select! {
            () = terminated => {}
            () = wait_stop(stopping.clone()) => {}
        }
        stop.send_replace(true);
    };
    let running = services
        .into_iter()
        .map(|service| service(stopping.clone(), stop.clone()))
        .collect();
    let ((), results) = tokio::join!(terminate, join_all(running));
    results
}

/// A socket's service: its pass, and its recovery verbs and step.
fn service<'a, L, A, S, F, G>(
    listener: L,
    verb: &'static str,
    attested: Arc<str>,
    run: impl Fn() -> F + 'a,
    recover: (Verbs, impl Fn(Step) -> G + 'a),
) -> Service<'a>
where
    L: Accept + 'a,
    A: Line + 'a,
    S: Line + 'a,
    F: Future<Output = Result<Option<A>, Error>> + 'a,
    G: Future<Output = Result<Option<S>, Error>> + 'a,
{
    Box::new(move |stopping, stop| {
        Box::pin(async move {
            serve(
                listener,
                verb,
                attested,
                run,
                Some(recover),
                wait_stop(stopping),
                || {
                    stop.send_replace(true);
                },
                #[cfg(test)]
                &tokio::sync::Notify::new(),
            )
            .await
        })
    })
}

/// A job's service, or the idle check's: its pass alone. Neither has a checkpoint to
/// recover from.
fn job_service<'a, L, A, F>(
    listener: L,
    verb: &'static str,
    attested: Arc<str>,
    run: impl Fn() -> F + 'a,
) -> Service<'a>
where
    L: Accept + 'a,
    A: Line + 'a,
    F: Future<Output = Result<Option<A>, Error>> + 'a,
{
    Box::new(move |stopping, stop| {
        Box::pin(async move {
            serve(
                listener,
                verb,
                attested,
                run,
                no_recovery(),
                wait_stop(stopping),
                || {
                    stop.send_replace(true);
                },
                #[cfg(test)]
                &tokio::sync::Notify::new(),
            )
            .await
        })
    })
}

/// One leased step, other than a pass, within the outer limit: a recovery or
/// rebuild step through `recover`, or an operator's retry through `retry`.
async fn step<R, T>(
    guarded: &Guarded<'_, '_, impl Leases, impl Database>,
    step: Step,
    recover: impl FnOnce(Request) -> R,
    retry: impl FnOnce(String) -> T,
) -> StepOutcome
where
    R: Future<Output = Result<Option<Recovered>, Error>>,
    T: Future<Output = Result<Option<Retried>, Error>>,
{
    let work = async {
        match (step.request(), step) {
            (Some(request), _) => recover(request)
                .await
                .map(|step| step.map(Stepped::Recovered)),
            (None, Step::Retry(stream)) => retry(stream)
                .await
                .map(|retried| retried.map(Stepped::Retried)),
            (None, _) => Err(Error::State),
        }
    };
    guarded.step(work).await
}

/// One leased step of a multi-source group, other than a pass, within the outer
/// limit: a recovery or rebuild step, or an operator's retry of one member's
/// stream.
async fn group_step<R, T>(
    guarded: &Guarded<'_, '_, impl Leases, impl Database>,
    step: Step,
    recover: impl FnOnce(Request) -> R,
    retry: impl FnOnce(usize, String) -> T,
) -> GroupStepOutcome
where
    R: Future<Output = Result<Option<GroupRecovered>, Error>>,
    T: Future<Output = Result<Option<Retried>, Error>>,
{
    let work = async {
        match (step.request(), step) {
            (Some(request), _) => recover(request)
                .await
                .map(|step| step.map(GroupStepped::Recovered)),
            (None, Step::RetryMember(member, stream)) => retry(member, stream)
                .await
                .map(|retried| retried.map(GroupStepped::Retried)),
            (None, _) => Err(Error::State),
        }
    };
    guarded.step(work).await
}

/// The search service's socket, attested fingerprint, owner and alias setting.
struct SearchHost<'a> {
    path: &'a Path,
    attested: Arc<str>,
    owner: String,
    aliases: bool,
}

/// The picker service's socket, attested fingerprint and owner.
struct PickerHost<'a> {
    path: &'a Path,
    attested: Arc<str>,
    owner: String,
}

/// A shared group's service: its group, socket, indexing decision, attested
/// fingerprint and owner.
struct SharedHost<'a> {
    group: &'static shared::Group,
    path: &'a Path,
    indexing: bool,
    attested: Arc<str>,
    owner: String,
}

/// A multi-source group's service: its group, socket, indexing decision,
/// attested fingerprint and owner.
struct MultiHost<'a> {
    group: &'static shared::MultiGroup,
    path: &'a Path,
    indexing: bool,
    attested: Arc<str>,
    owner: String,
}

/// The admissions of the jobs that run beside the groups, by the names the worker takes them
/// under. The first was the dispatchers' once.
const LONG_ADMISSION: &str = "notification-dispatch";
const DELIVERY_ADMISSION: &str = "delivery";

/// What a job that runs apart from the host's turns takes, unless it delivers.
fn apart(job: &str) -> Admits {
    let lane = jobs::PROMOTIONS.iter().position(|lane| *lane == job);
    lane.map_or(Admits::Long, Admits::Promotion)
}

/// A scheduled job's service: its job, socket, interval, attested fingerprint
/// and owner.
struct JobHost<'a> {
    job: &'static jobs::HostedJob,
    path: &'a Path,
    interval_ms: i32,
    /// What admits it when the host's own schedule asks for it.
    admits: Admits,
    /// What its question about waiting rows compares them with.
    compared: Option<String>,
    attested: Arc<str>,
    owner: String,
}

async fn job_pass(config: &config::Config, host: &JobHost<'_>) -> Result<Done, Error> {
    let (target, control) = config.job_endpoints(host.job).ok_or(Error::State)?;
    (host.job.run)(host.interval_ms, target, control, &host.owner).await
}

/// SIGTERM asks the host to drain and exit.
#[cfg(unix)]
struct Termination(tokio::signal::unix::Signal);

#[cfg(unix)]
impl Termination {
    fn new() -> Result<Self, ()> {
        use tokio::signal::unix::{SignalKind, signal};
        signal(SignalKind::terminate()).map(Self).map_err(|_| ())
    }

    async fn recv(&mut self) {
        let _ = self.0.recv().await;
    }
}

/// Windows has no SIGTERM (a kill is immediate), so the end of standard input
/// asks the host to drain and exit: the worker closes it, or its own exit does.
/// A host started without a standard input stream exits at once.
#[cfg(windows)]
struct Termination(watch::Receiver<bool>);

#[cfg(windows)]
impl Termination {
    fn new() -> Result<Self, ()> {
        let (closed, receiver) = watch::channel(false);
        std::thread::Builder::new()
            .spawn(move || {
                let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
                closed.send_replace(true);
            })
            .map_err(|_| ())?;
        Ok(Self(receiver))
    }

    async fn recv(&mut self) {
        let _ = self.0.wait_for(|closed| *closed).await;
    }
}

/// Runs until it ends by itself, and is told when the process is asked to end.
async fn until_asked(
    run: impl AsyncFnOnce(watch::Receiver<bool>) -> Result<(), ()>,
) -> Result<(), ()> {
    let mut term = Termination::new()?;
    let (stop, stopping) = watch::channel(false);
    let mut running = std::pin::pin!(run(stopping));
    tokio::select! {
        done = &mut running => return done,
        () = term.recv() => {}
    }
    stop.send_replace(true);
    running.await
}

/// `stage` says what it is at, for the line it ends with. `asked`: to drain and end. `program`: the
/// worker without Node, where no other process asks for anything.
async fn host(
    stage: &Cell<&'static str>,
    mut config: config::Config,
    asked: watch::Receiver<bool>,
    program: Option<&program::Program>,
) -> Result<(), ()> {
    let stripe = config.stripe.take();
    let easypost = config.easypost.take();
    let voyage = config.voyage.take();
    let google_shopping = config.google_shopping.take();
    let merchant = config.merchant.take();
    let ebay = config.ebay.take();
    let listing_photos = config.listing_photos.take();
    let catalog_providers = config.catalog_providers.take();
    let mut catalog_reviews = config.catalog_reviews.take();
    if let Some(settings) = &mut catalog_reviews {
        // No lane promotes sets here that could not wait for who shows their cards.
        let pools = config.schedule_contexts();
        let readers = pools.and_then(PromotionReaders::new);
        let readers = readers.ok_or_else(|| stage.set("promotion-readers"))?;
        settings.brake = Some(Arc::new(Brake::new(Box::new(readers))));
    }
    let catalog_imports = config.catalog_imports.take();
    let ses = config.ses.take();
    let evidence = config.evidence.take();
    let path = Path::new(&config.socket);
    private_endpoint(path)?;
    let binding = config.binding();
    let attested: Arc<str> = fingerprint(
        BUILD,
        &chase_sets_discovery_category_runner::REPLAY,
        "",
        &binding,
    )
    .ok_or(())?
    .into();
    let owner = owner_id("category")?;
    let search_host = match &config.search {
        None => None,
        Some(s) => {
            let path = Path::new(&s.socket);
            private_endpoint(path)?;
            Some(SearchHost {
                path,
                attested: fingerprint(
                    BUILD,
                    &chase_sets_discovery_search_runner::REPLAY,
                    search_setting(s.aliases),
                    &binding,
                )
                .ok_or(())?
                .into(),
                owner: owner_id("search")?,
                aliases: s.aliases,
            })
        }
    };
    let picker_host = match (&config.picker, config.picker_binding()) {
        (None, _) => None,
        (Some(p), Some(picker_binding)) => {
            let path = Path::new(&p.socket);
            private_endpoint(path)?;
            Some(PickerHost {
                path,
                attested: fingerprint(BUILD, &picker::REPLAY, "", &picker_binding)
                    .ok_or(())?
                    .into(),
                owner: owner_id("picker")?,
            })
        }
        (Some(_), None) => return Err(()),
    };
    let shared_hosts = config
        .shared
        .iter()
        .map(|s| {
            let path = Path::new(&s.socket);
            private_endpoint(path)?;
            Ok(SharedHost {
                group: s.group,
                path,
                indexing: s.indexing,
                attested: fingerprint(
                    BUILD,
                    s.group.replay,
                    &shared_setting(s.group, s.indexing).ok_or(())?,
                    &config.shared_binding(s.group).ok_or(())?,
                )
                .ok_or(())?
                .into(),
                owner: owner_id(s.group.name)?,
            })
        })
        .collect::<Result<Vec<_>, ()>>()?;
    let multi_hosts = config
        .multi
        .iter()
        .map(|m| {
            let path = Path::new(&m.socket);
            private_endpoint(path)?;
            Ok(MultiHost {
                group: m.group,
                path,
                indexing: m.indexing,
                attested: group_fingerprint(
                    BUILD,
                    m.group.members,
                    m.group.reaction,
                    m.group.indexing.then_some(m.indexing),
                    &config.multi_binding(m.group).ok_or(())?,
                )
                .ok_or(())?
                .into(),
                owner: owner_id(m.group.name)?,
            })
        })
        .collect::<Result<Vec<_>, ()>>()?;
    let job_hosts = config
        .jobs
        .iter()
        .map(|j| {
            let path = Path::new(&j.socket);
            private_endpoint(path)?;
            Ok(JobHost {
                job: j.job,
                path,
                interval_ms: j.interval_ms,
                admits: match &config.schedule {
                    Some(set) if set.deliveries.contains(&j.job.name()) => Admits::Deliveries,
                    Some(set) if set.apart.contains(&j.job.name()) => apart(j.job.name()),
                    _ => Admits::Turns,
                },
                compared: j.compared.clone(),
                attested: job_fingerprint(
                    BUILD,
                    &j.job.schedule,
                    j.interval_ms,
                    &config.job_binding(j.job).ok_or(())?,
                )
                .ok_or(())?
                .into(),
                owner: owner_id("job")?,
            })
        })
        .collect::<Result<Vec<_>, ()>>()?;
    let idle_host = match &config.idle {
        None => None,
        Some(idle) => {
            let path = Path::new(&idle.socket);
            private_endpoint(path)?;
            let binding = config.idle_binding().ok_or(())?;
            let attested: Arc<str> = idle_fingerprint(BUILD, &binding).ok_or(())?.into();
            Some((path, attested, config.idle_readers().ok_or(())?))
        }
    };
    let mut hosted = vec![Hosted::new(
        "category",
        path,
        [
            "category.run",
            "category.recover",
            "category.rebuild",
            "category.retry",
        ],
        attested.clone(),
        &[&chase_sets_discovery_category_runner::REPLAY],
        [],
    )];
    hosted.extend(search_host.iter().map(|host| {
        let replay = &chase_sets_discovery_search_runner::REPLAY;
        let verbs = [
            "search.run",
            "search.recover",
            "search.rebuild",
            "search.retry",
        ];
        let attested = host.attested.clone();
        Hosted::new("search", host.path, verbs, attested, &[replay], [])
    }));
    hosted.extend(picker_host.iter().map(|host| {
        let verbs = [
            "picker.run",
            "picker.recover",
            "picker.rebuild",
            "picker.retry",
        ];
        let attested = host.attested.clone();
        Hosted::new("picker", host.path, verbs, attested, &[&picker::REPLAY], [])
    }));
    hosted.extend(shared_hosts.iter().map(|host| {
        let attested = host.attested.clone();
        Hosted::new(
            host.group.name,
            host.path,
            host.group.verbs,
            attested,
            &[host.group.replay],
            host.group.further(),
        )
    }));
    hosted.extend(multi_hosts.iter().map(|host| {
        let attested = host.attested.clone();
        let replays: Vec<_> = host.group.members.iter().map(|m| m.replay).collect();
        Hosted::new(
            host.group.name,
            host.path,
            host.group.verbs,
            attested,
            &replays,
            host.group.reads.iter().copied(),
        )
    }));
    let hosted: Vec<Hosted<'_>> = hosted.into_iter().collect::<Option<_>>().ok_or(())?;
    // With a schedule the host admits everything it runs, whoever asked for it.
    let control = config.schedule_control().map(Control::new);
    let stop = watch::Sender::new(false);
    let guard = match (&config.schedule, &control) {
        (Some(settings), Some(control)) => {
            // Every worker admits its host under the category projection's runner name.
            let runner = hosted[0].runner_name();
            let admission = |name: &str| {
                Admission::new(control, settings.owner.clone(), name, stop.subscribe())
            };
            Some(Guard {
                admission: admission(&runner),
                long: admission(LONG_ADMISSION),
                deliveries: admission(DELIVERY_ADMISSION),
                promotions: jobs::PROMOTIONS.map(admission),
                reach: Reach::new(config.databases()),
                told: Told::default(),
            })
        }
        _ => None,
    };
    let scheduling = match (&config.schedule, &control, &guard) {
        (Some(settings), Some(control), Some(guard)) => {
            let path = Path::new(&settings.socket);
            private_endpoint(path)?;
            let binding = config.schedule_binding().ok_or(())?;
            let attested: Arc<str> = schedule_fingerprint(BUILD, settings, &binding)
                .ok_or(())?
                .into();
            let contexts = config.schedule_contexts().ok_or(())?.into_iter();
            let databases = Databases {
                contexts: contexts
                    .map(|(name, address)| Context::new(name, address))
                    .collect::<Option<_>>()
                    .ok_or(())?,
                control,
                owner: &settings.owner,
            };
            let refused = guard.reach.refused();
            let places = guard.admission.places();
            let jobs = job_hosts.iter().map(|host| {
                ScheduledJob::new(
                    host.job.name(),
                    host.path,
                    host.job.verb,
                    host.attested.clone(),
                    host.job.contexts().collect(),
                    host.compared.clone(),
                    matches!(host.admits, Admits::Long | Admits::Promotion(_)),
                )
            });
            let jobs = JobSchedule::new(jobs.collect());
            let scheduler = Scheduler::new(
                attested,
                &hosted,
                databases,
                refused,
                places,
                &guard.told,
                jobs,
            );
            Some((path, scheduler))
        }
        (None, None, None) => None,
        _ => return Err(()),
    };
    // In bind order, as the services below.
    let guarded: Vec<_> = hosted
        .iter()
        .map(|hosted| Guarded {
            guard: guard.as_ref(),
            group: Some(hosted.name),
            asker: hosted.name.to_owned(),
            uses: hosted.uses.clone(),
        })
        .chain(job_hosts.iter().map(|host| Guarded {
            guard: guard.as_ref(),
            group: None,
            asker: format!("job:{}", host.job.name()),
            uses: host.job.contexts().collect(),
        }))
        .collect();
    stage.set("databases");
    let verified = async {
        let Some(guard) = &guard else {
            return config.verify().await;
        };
        config.verify_control().await?;
        guard.reach.check_all(Instant::now() + REACH_LIMIT).await;
        Ok(())
    };
    tokio::select! {
        biased;
        () = wait_stop(asked.clone()) => return Ok(()),
        result = verified => result?,
    }
    stage.set("settings");
    let config = &config;
    if !chase_sets_projection_runner::postgres::append::commit_wakes(config.commit_wakes()) {
        return Err(());
    }
    if !chase_sets_projection_runner::postgres::contexts::keep(config.further().ok_or(())?) {
        return Err(());
    }
    let team = config.jobs.iter().find_map(|job| job.recipients.clone());
    if team.is_some_and(|team| !jobs::address_team(team)) {
        return Err(());
    }
    let from = config.jobs.iter().find_map(|job| job.from.clone());
    if from.is_some_and(|from| !jobs::from(from)) {
        return Err(());
    }
    if stripe.is_some_and(|stripe| !chase_sets_stripe::keep(stripe)) {
        return Err(());
    }
    if config
        .prepaid_balance
        .is_some_and(|on| !jobs::prepaid_balance(on))
    {
        return Err(());
    }
    if easypost.is_some_and(|easypost| !chase_sets_easypost::keep(easypost)) {
        return Err(());
    }
    if voyage.is_some_and(|voyage| !chase_sets_discovery_voyage::keep(voyage)) {
        return Err(());
    }
    if google_shopping.is_some_and(|settings| {
        !chase_sets_discovery_google_shopping_sync_runner::postgres::keep(settings)
    }) {
        return Err(());
    }
    if merchant.is_some_and(|merchant| !chase_sets_google_merchant::keep(merchant)) {
        return Err(());
    }
    if ebay.is_some_and(|custody| !chase_sets_channels_ebay::keep(custody)) {
        return Err(());
    }
    for (asked, allowed) in jobs::ON_REQUEST.iter().zip(config.on_request) {
        if allowed.is_some_and(|on| !(asked.enable)(on)) {
            return Err(());
        }
    }
    if listing_photos.is_some_and(|studio| !jobs::bring_photos(studio, None)) {
        return Err(());
    }
    if catalog_providers.is_some_and(|settings| {
        !chase_sets_catalog_provider_scope_refresh_runner::postgres::keep(settings)
    }) {
        return Err(());
    }
    if catalog_reviews.is_some_and(|settings| {
        !chase_sets_catalog_bulk_review_jobs_runner::postgres::keep(settings)
    }) {
        return Err(());
    }
    if catalog_imports.is_some_and(|settings| !catalog_imports::keep(settings)) {
        return Err(());
    }
    if ses.is_some_and(|ses| !chase_sets_ses_email::keep(ses)) {
        return Err(());
    }
    if evidence.is_some_and(|(binding, bucket)| !evidence_cleanup::keep(binding, bucket)) {
        return Err(());
    }
    let mut paths = vec![path];
    paths.extend(search_host.as_ref().map(|host| host.path));
    paths.extend(picker_host.as_ref().map(|host| host.path));
    paths.extend(shared_hosts.iter().map(|host| host.path));
    paths.extend(multi_hosts.iter().map(|host| host.path));
    paths.extend(job_hosts.iter().map(|host| host.path));
    paths.extend(idle_host.as_ref().map(|(path, ..)| *path));
    paths.extend(scheduling.as_ref().map(|(path, ..)| *path));
    stage.set("sockets");
    let bound = bind_all(&paths)?;
    let (listeners, marks): (Vec<_>, Vec<_>) = bound.into_iter().unzip();
    let remove_all = || {
        paths
            .iter()
            .zip(&marks)
            .map(|(path, mark)| remove_bound(path, mark))
            .fold(Ok(()), Result::and)
    };
    let (scheduling, guard, guarded) = (&scheduling, &guard, &guarded);
    let (owner, search_host, picker_host, shared_hosts, multi_hosts, job_hosts, idle_host) = (
        &owner,
        &search_host,
        &picker_host,
        &shared_hosts,
        &multi_hosts,
        &job_hosts,
        &idle_host,
    );
    // One listener per configured service, in bind order. Should that ever not
    // hold, the bound sockets are removed rather than left behind.
    let services = (move || -> Option<Vec<Service<'_>>> {
        let mut listeners = listeners.into_iter();
        let mut each = guarded.iter();
        let guarded = each.next()?;
        let mut services: Vec<Service<'_>> = vec![service(
            listeners.next()?,
            "category.run",
            attested,
            move || guarded.pass(postgres::run_fenced(config.endpoints(), owner)),
            // A crash, revision change or unfinished rebuild (or an operator's
            // rebuild): one leased step of the group's reset and replay, or an
            // operator's retry of one blocked stream, serialized with its passes.
            (
                Verbs {
                    recover: "category.recover",
                    rebuild: "category.rebuild",
                    retry: "category.retry",
                    members: 1,
                },
                move |request: Step| {
                    step(
                        guarded,
                        request,
                        move |request| postgres::recover_fenced(config.endpoints(), owner, request),
                        move |stream| async move {
                            postgres::retry_fenced(config.endpoints(), owner, &stream).await
                        },
                    )
                },
            ),
        )];
        if let Some(host) = &search_host {
            let guarded = each.next()?;
            services.push(service(
                listeners.next()?,
                "search.run",
                host.attested.clone(),
                move || {
                    let endpoints = config.search_endpoints();
                    guarded.pass(search::run_fenced(endpoints, &host.owner, host.aliases))
                },
                // A search reset rebuilds and swaps the index from the mirrors in
                // its transaction, inside the same outer limit.
                (
                    Verbs {
                        recover: "search.recover",
                        rebuild: "search.rebuild",
                        retry: "search.retry",
                        members: 1,
                    },
                    move |request: Step| {
                        step(
                            guarded,
                            request,
                            move |request| {
                                search::recover_fenced(
                                    config.search_endpoints(),
                                    &host.owner,
                                    host.aliases,
                                    request,
                                )
                            },
                            move |stream| async move {
                                search::retry_fenced(
                                    config.search_endpoints(),
                                    &host.owner,
                                    host.aliases,
                                    &stream,
                                )
                                .await
                            },
                        )
                    },
                ),
            ));
        }
        if let Some(host) = &picker_host {
            let guarded = each.next()?;
            let endpoints = || config.picker_endpoints().ok_or(Error::State);
            services.push(service(
                listeners.next()?,
                "picker.run",
                host.attested.clone(),
                move || async move {
                    let Ok(endpoints) = endpoints() else {
                        return Err(Error::State);
                    };
                    let pass = picker::postgres::run_fenced(endpoints, &host.owner);
                    guarded.pass(pass).await
                },
                (
                    Verbs {
                        recover: "picker.recover",
                        rebuild: "picker.rebuild",
                        retry: "picker.retry",
                        members: 1,
                    },
                    move |request: Step| {
                        step(
                            guarded,
                            request,
                            move |request| async move {
                                picker::postgres::recover_fenced(endpoints()?, &host.owner, request)
                                    .await
                            },
                            move |stream| async move {
                                picker::postgres::retry_fenced(endpoints()?, &host.owner, &stream)
                                    .await
                            },
                        )
                    },
                ),
            ));
        }
        for host in shared_hosts {
            let group = host.group;
            let indexing = host.indexing;
            let guarded = each.next()?;
            let endpoints = move || config.shared_endpoints(group).ok_or(Error::State);
            services.push(service(
                listeners.next()?,
                group.verbs[0],
                host.attested.clone(),
                move || async move {
                    let Ok(endpoints) = endpoints() else {
                        return Err(Error::State);
                    };
                    let pass = (group.run)(endpoints, &host.owner, indexing);
                    guarded.pass(pass).await
                },
                // The group's own reset: one leased step resets and replays,
                // serialized with its passes.
                (
                    Verbs {
                        recover: group.verbs[1],
                        rebuild: group.verbs[2],
                        retry: group.verbs[3],
                        members: 1,
                    },
                    move |request: Step| {
                        step(
                            guarded,
                            request,
                            move |request| async move {
                                (group.recover)(endpoints()?, &host.owner, indexing, request).await
                            },
                            move |stream| async move {
                                (group.retry)(endpoints()?, &host.owner, indexing, &stream).await
                            },
                        )
                    },
                ),
            ));
        }
        for host in multi_hosts {
            let group = host.group;
            let indexing = host.indexing;
            let guarded = each.next()?;
            let endpoints = move || config.multi_endpoints(group).ok_or(Error::State);
            services.push(service(
                listeners.next()?,
                group.verbs[0],
                host.attested.clone(),
                move || async move {
                    let Ok(sources) = endpoints() else {
                        return Err(Error::State);
                    };
                    let pass = (group.run)(&sources, &host.owner, indexing);
                    guarded.pass(pass).await
                },
                // The group's own reset over every member: one leased step resets
                // and replays, serialized with its passes. A retry names its member.
                (
                    Verbs {
                        recover: group.verbs[1],
                        rebuild: group.verbs[2],
                        retry: group.verbs[3],
                        members: group.members.len(),
                    },
                    move |request: Step| {
                        group_step(
                            guarded,
                            request,
                            move |request| async move {
                                let sources = endpoints()?;
                                (group.recover)(&sources, &host.owner, indexing, request).await
                            },
                            move |member, stream| async move {
                                let sources = endpoints()?;
                                let checkpoint = group
                                    .members
                                    .get(member)
                                    .ok_or(Error::State)?
                                    .replay
                                    .checkpoint;
                                (group.retry)(&sources, &host.owner, indexing, checkpoint, &stream)
                                    .await
                            },
                        )
                    },
                ),
            ));
        }
        for host in job_hosts {
            let guarded = each.next()?;
            services.push(job_service(
                listeners.next()?,
                host.job.verb,
                host.attested.clone(),
                move || async move {
                    let schedule = scheduling.as_ref();
                    let is_own = schedule.is_some_and(|(_, s)| s.jobs.runs());
                    let admits = match host.admits {
                        Admits::Turns => Admits::Turns,
                        _ if !is_own => Admits::Worker,
                        admits => admits,
                    };
                    let pass = async {
                        if schedule.is_some_and(|(_, s)| s.jobs.called_off(host.job.name())) {
                            return Ok(None);
                        }
                        job_pass(config, host).await.map(Some)
                    };
                    guarded.job(admits, pass).await
                },
            ));
        }
        if let Some((_, attested, readers)) = idle_host {
            services.push(job_service(
                listeners.next()?,
                "idle.check",
                attested.clone(),
                || async { Ok(Some(idle::Answer(join_all(idle::asked(readers)).await))) },
            ));
        }
        if let (Some((_, scheduler)), Some(guard)) = (scheduling, guard) {
            let listener = listeners.next()?;
            services.push(Box::new(move |stopping, stop| {
                Box::pin(scheduler.serve(listener, stopping, move || {
                    stop.send_replace(true);
                }))
            }));
            services.push(Box::new(move |stopping, _| {
                Box::pin(async move {
                    let stopped = wait_stop(stopping);
                    guard.reach.recheck(&guard.admission, stopped).await;
                    Ok(())
                })
            }));
            if let Some(program) = program {
                services.push(Box::new(move |_, stop| {
                    Box::pin(async move { program.work(scheduler, config, &stop).await })
                }));
            }
        }
        Some(services)
    })();
    let Some(services) = services else {
        let _ = remove_all();
        return Err(());
    };
    stage.set("serving");
    telemetry::serving(guarded.len() - job_hosts.len(), job_hosts.len());
    let told = Cell::new(false);
    let served = serve_all(
        stop,
        async {
            wait_stop(asked).await;
            // Before the passes under way end, so that a lane among them gives
            // its claim back with the attempt refunded.
            lane::worker_stopping();
            told.set(true);
        },
        services,
    )
    .await;
    if told.get() {
        // One at a time, so that no more sessions are open than for a pass. A claim
        // that is not given back is free once it expires, at the cost of an attempt,
        // or at once to the next host that runs the lane.
        let _ = timeout(GIVE_BACK_LIMIT, async {
            for host in job_hosts.iter().filter(|host| host.job.schedule.is_lane()) {
                let _ = job_pass(config, host).await;
            }
        })
        .await;
    }
    served.into_iter().fold(remove_all(), Result::and)
}

/// `--check` says what keeps the worker with this environment from running without Node, and `--worker`
/// is that worker. Without either it is the host beside the TypeScript worker, which starts it.
fn main() -> ExitCode {
    let given: Vec<_> = std::env::args_os().skip(1).collect();
    match given.as_slice() {
        [] => hosting(),
        [one] if one == "--check" => checking(),
        [one] if one == "--worker" => working(),
        _ => ExitCode::FAILURE,
    }
}

/// Succeeds with nothing to say when nothing is in the way.
fn checking() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    let Ok(runtime) = runtime else {
        return ExitCode::FAILURE;
    };
    let lines = runtime.block_on(check::check(&|name| std::env::var(name).ok()));
    for line in &lines {
        println!("{line}");
    }
    match lines.as_slice() {
        [] => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}

fn hosting() -> ExitCode {
    // Its exporters keep blocking clients, which start and end outside of the runtime.
    let _exporting = telemetry::start(BUILD, false);
    let stage = Cell::new("configuration");
    let done = ending(async |asked| {
        let config = config::Config::load(|name| std::env::var(name).ok()).ok_or(())?;
        host(&stage, config, asked, None).await
    });
    ended(done, &stage)
}

fn working() -> ExitCode {
    let exporting = Cell::new(Some(telemetry::start(BUILD, true)));
    let stage = Cell::new("configuration");
    let again = Cell::new(None);
    let done = ending(async |asked| {
        let sockets = program::Sockets::new().map_err(drop)?;
        let env = |name: &str| std::env::var(name).ok();
        let has_file = |path: &str| Path::new(path).is_file();
        let directory = sockets.path().to_str().ok_or(())?;
        let program = program::Program::read(&env, directory, &has_file);
        let program = program.map_err(|lines| telemetry::missing(&lines))?;
        let hosting = async |config, asked| host(&stage, config, asked, Some(&program)).await;
        let done = program.run(asked.clone(), hosting).await;
        // What it had to tell is sent before another program takes its place.
        let last = async || {
            telemetry::ended(done, stage.get());
            telemetry::sent(exporting.take()).await;
        };
        match program.again(&asked, last).await {
            None if program.is_due() => Ok(()),
            next => {
                again.set(next);
                done
            }
        }
    });
    match again.take() {
        Some(again) => again.begin(),
        None => ended(done, &stage),
    }
}

/// Runs the process until it ends or is asked to.
fn ending(run: impl AsyncFnOnce(watch::Receiver<bool>) -> Result<(), ()>) -> Result<(), ()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    runtime.map_err(drop)?.block_on(until_asked(run))
}

/// Says how it ended.
fn ended(done: Result<(), ()>, stage: &Cell<&'static str>) -> ExitCode {
    telemetry::ended(done, stage.get());
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(()) => ExitCode::FAILURE,
    }
}
