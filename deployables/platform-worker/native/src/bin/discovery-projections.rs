//! Private Unix sockets, one per hosted projection: the category projection
//! always, the search projection only when the worker configures its socket.
//! One exact ASCII line followed by EOF per connection. Each socket also takes
//! its recovery verb (`category.recover`, `search.recover`), one leased step of
//! its group's reset and replay, and its rebuild verb (`category.rebuild`,
//! `search.rebuild`), an operator's rebuild: the same step, resetting even a
//! current group, and its retry verb (`category.retry`, `search.retry`), an
//! operator's retry of one blocked stream. Readiness is local admission after
//! startup verification, not projection freshness.
use chase_sets_discovery_category_runner::postgres::{
    self, Applied, BlockedStreamRetryState, Error, Recovered, Recovery, Request, Retried,
    STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_discovery_search_runner::postgres as search;
use chase_sets_projection_runner::Replay;
use std::{
    fs::{self, Metadata, Permissions},
    future::Future,
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    path::Path,
    process::ExitCode,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    signal::unix::{SignalKind, signal},
    sync::watch,
    task::JoinSet,
    time::timeout,
};

#[path = "../projections/config.rs"]
mod config;
#[cfg(test)]
#[path = "../projections/tests.rs"]
mod tests;

const IO_LIMIT: Duration = Duration::from_secs(2);
const CLIENTS: usize = 32;
const FINGERPRINT_LIMIT: usize = 4096;
// A build without CHASE_SETS_BUILD_ID attests "unversioned"; the worker decides
// whether it accepts that.
const BUILD: &str = match option_env!("CHASE_SETS_BUILD_ID") {
    Some(build) => build,
    None => "unversioned",
};
type Outcome = Result<Option<Applied>, Error>;
type RecoveryOutcome = Result<Option<Recovered>, Error>;

/// A leased step, other than a pass, on a socket that serves recovery.
#[derive(Clone, PartialEq, Eq, Debug)]
enum Step {
    Recover,
    Rebuild,
    /// An operator's retry of this blocked stream.
    Retry(String),
}
impl Step {
    fn request(&self) -> Option<Request> {
        match self {
            Step::Recover => Some(Request::Recover),
            Step::Rebuild => Some(Request::Rebuild),
            Step::Retry(_) => None,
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

fn reply(result: Outcome) -> String {
    match result {
        Ok(Some(pass)) => format!(
            "applied {} {} {} {}\n",
            pass.owner_id, pass.fencing_token, pass.checkpoint, pass.processed
        ),
        Ok(None) => "contended\n".into(),
        Err(_) => "failed\n".into(),
    }
}

/// One leased recovery step: `recovery <owner> <token> <step>`.
fn recovery_reply(result: RecoveryOutcome) -> String {
    let Ok(Some(Recovered {
        owner_id,
        fencing_token,
        step,
    })) = result
    else {
        return match result {
            Ok(None) => "contended\n".into(),
            _ => "failed\n".into(),
        };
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

fn step_reply(result: StepOutcome) -> String {
    match result {
        Ok(Some(Stepped::Recovered(step))) => recovery_reply(Ok(Some(step))),
        Ok(Some(Stepped::Retried(retried))) => retry_reply(retried),
        Ok(None) => "contended\n".into(),
        Err(_) => "failed\n".into(),
    }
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
}

/// The work in flight; it settles to its reply and whether it retires the owner.
enum Flight<F, G> {
    Run(std::pin::Pin<Box<F>>),
    Recover(std::pin::Pin<Box<G>>),
}
impl<F: Future<Output = Outcome>, G: Future<Output = StepOutcome>> Flight<F, G> {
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
                (step_reply(result), retire)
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
}

/// A socket's recovery verbs and step, when it serves recovery.
type Recover<H> = Option<(Verbs, H)>;

/// For a socket that serves no recovery.
#[cfg(test)]
fn no_recovery() -> Recover<fn(Step) -> std::future::Ready<StepOutcome>> {
    None
}

/// What this host would run, against what: its build, the runner's replay
/// contract, any setting that changes the projection's output, and the three
/// database bindings. The worker compares it with its own configuration before
/// every pass; the generation is checked per pass.
fn fingerprint(build: &str, r: &Replay, setting: &str, binding: &str) -> Option<String> {
    if !(1..=64).contains(&build.len())
        || !build
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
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

async fn write(mut stream: UnixStream, response: String) {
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

/// The stream a retry frame names: `<verb> <stream id as lowercase hex> <fingerprint>`.
/// The id is one to STREAM_ID_LIMIT bytes of UTF-8 without NUL.
fn retry_stream(frame: &[u8], verb: &str, fingerprint: &str) -> Option<String> {
    let hex = frame
        .strip_prefix(verb.as_bytes())?
        .strip_prefix(b" ")?
        .strip_suffix(fingerprint.as_bytes())?
        .strip_suffix(b" ")?;
    if hex.is_empty()
        || hex.len() % 2 != 0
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

async fn request(
    mut stream: UnixStream,
    verb: &'static str,
    recover: Option<Verbs>,
    fingerprint: Arc<str>,
) -> Option<(UnixStream, Kind)> {
    let mut buf = Vec::new();
    // A pass runs only for a worker that expects exactly this host: the run frame
    // repeats the worker's expected fingerprint, so a host that replaced the one
    // the worker attested refuses instead of running. So does a recovery step.
    let run = format!("{verb} {fingerprint}");
    let recovery = recover.map(|verbs| format!("{} {fingerprint}", verbs.recover));
    let rebuild = recover.map(|verbs| format!("{} {fingerprint}", verbs.rebuild));
    let retry = recover.map(|verbs| verbs.retry);
    let longest = run
        .len()
        .max(recovery.as_ref().map_or(0, String::len))
        .max(rebuild.as_ref().map_or(0, String::len))
        .max(retry.map_or(0, |verb| {
            verb.len() + 2 + 2 * STREAM_ID_LIMIT + fingerprint.len()
        }));
    // The extra byte rejects trailing input without waiting for an unbounded EOF.
    let mut frame = (&mut stream).take(longest as u64 + 1);
    let read = timeout(IO_LIMIT, frame.read_to_end(&mut buf)).await;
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
        if let Some(id) = retry.and_then(|verb| retry_stream(&buf, verb, &fingerprint)) {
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

type Admitted = Option<(UnixStream, Kind)>;

fn respond(clients: &mut JoinSet<Admitted>, stream: UnixStream, response: String) {
    clients.spawn(async move {
        write(stream, response).await;
        None
    });
}

#[allow(clippy::too_many_arguments)]
async fn serve<F: Future<Output = Outcome>, G: Future<Output = StepOutcome>>(
    listener: UnixListener,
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
    let mut next: Vec<(UnixStream, Kind)> = Vec::new();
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
                    Ok((stream, _)) => { clients.spawn(request(stream, verb, recover_verbs, fingerprint.clone())); }
                    Err(_) => {
                        status = Err(());
                        stopped = true;
                    }
                }
            }
        }
    }
}

fn effective_uid() -> u32 {
    // SAFETY: geteuid takes no arguments and has no preconditions.
    unsafe { libc::geteuid() }
}

fn private_directory(path: &Path, uid: u32) -> Result<(), ()> {
    let dir = fs::symlink_metadata(path.parent().ok_or(())?).map_err(|_| ())?;
    // No other principal may reach the socket between bind and chmod.
    if !dir.is_dir() || dir.uid() != uid || dir.mode() & 0o077 != 0 {
        return Err(());
    }
    Ok(())
}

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

fn same_socket(bound: &Metadata, current: &Metadata) -> bool {
    current.file_type().is_socket()
        && bound.uid() == current.uid()
        && (bound.dev(), bound.ino()) == (current.dev(), current.ino())
}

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
const PASS_LIMIT: Duration = Duration::from_secs(75);

type Bound = (UnixListener, Metadata);

/// Binds the category socket and, when configured, the search socket. If the
/// search bind fails, the category socket is removed again: the host serves
/// both or neither.
fn bind_both(category: &Path, search: Option<&Path>) -> Result<(Bound, Option<Bound>), ()> {
    let (listener, bound) = bind_private(category)?;
    let Some(search) = search else {
        return Ok(((listener, bound), None));
    };
    match bind_private(search) {
        Ok(search) => Ok(((listener, bound), Some(search))),
        Err(()) => {
            drop(listener);
            let _ = remove_bound(category, &bound);
            Err(())
        }
    }
}

async fn wait_stop(mut stopping: watch::Receiver<bool>) {
    let _ = stopping.wait_for(|stopped| *stopped).await;
}

/// Runs the category service and, when configured, the search service until
/// termination. Either service stopping (termination, or an uncertain drain or
/// release) stops the other at once, so the worker restarts the whole host,
/// never half of it. A pass already in flight still drains.
async fn serve_both<C, S>(
    terminated: impl Future<Output = ()>,
    category: impl FnOnce(watch::Receiver<bool>, Arc<watch::Sender<bool>>) -> C,
    search: Option<impl FnOnce(watch::Receiver<bool>, Arc<watch::Sender<bool>>) -> S>,
) -> (Result<(), ()>, Result<(), ()>)
where
    C: Future<Output = Result<(), ()>>,
    S: Future<Output = Result<(), ()>>,
{
    let (stop, stopping) = watch::channel(false);
    let stop = Arc::new(stop);
    let terminate = async {
        tokio::select! {
            () = terminated => {}
            () = wait_stop(stopping.clone()) => {}
        }
        stop.send_replace(true);
    };
    let category = category(stopping.clone(), stop.clone());
    let search = async {
        match search {
            Some(search) => search(stopping.clone(), stop.clone()).await,
            None => Ok(()),
        }
    };
    let ((), category, search) = tokio::join!(terminate, category, search);
    (category, search)
}

/// The search service's socket, attested fingerprint, owner and alias setting.
struct SearchHost<'a> {
    path: &'a Path,
    attested: Arc<str>,
    owner: String,
    aliases: bool,
}

async fn host() -> Result<(), ()> {
    let mut term = signal(SignalKind::terminate()).map_err(|_| ())?;
    let config = config::Config::load(|name| std::env::var(name).ok()).ok_or(())?;
    let path = Path::new(&config.socket);
    private_directory(path, effective_uid())?;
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
            private_directory(path, effective_uid())?;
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
    tokio::select! {
        biased;
        _ = term.recv() => return Ok(()),
        result = config.verify() => result?,
    }
    let config = &config;
    let (category_socket, search_socket) =
        bind_both(path, search_host.as_ref().map(|host| host.path))?;
    let (listener, bound) = category_socket;
    let search_service =
        search_host
            .as_ref()
            .zip(search_socket)
            .map(|(host, (listener, bound))| {
                let service = move |stopping: watch::Receiver<bool>,
                                    stop: Arc<watch::Sender<bool>>| async move {
                    serve(
                        listener,
                        "search.run",
                        host.attested.clone(),
                        || async {
                            timeout(
                                PASS_LIMIT,
                                search::run_fenced(
                                    config.search_endpoints(),
                                    &host.owner,
                                    host.aliases,
                                ),
                            )
                            .await
                            .unwrap_or(Err(Error::Drain))
                        },
                        // A search reset rebuilds and swaps the index from the
                        // mirrors in its transaction, inside the same outer limit.
                        Some((
                            Verbs {
                                recover: "search.recover",
                                rebuild: "search.rebuild",
                                retry: "search.retry",
                            },
                            |step: Step| async move {
                                let endpoints = config.search_endpoints();
                                let owner = &host.owner;
                                let work = async {
                                    match (step.request(), step) {
                                        (Some(request), _) => search::recover_fenced(
                                            endpoints,
                                            owner,
                                            host.aliases,
                                            request,
                                        )
                                        .await
                                        .map(|step| step.map(Stepped::Recovered)),
                                        (None, Step::Retry(stream)) => search::retry_fenced(
                                            endpoints,
                                            owner,
                                            host.aliases,
                                            &stream,
                                        )
                                        .await
                                        .map(|retried| retried.map(Stepped::Retried)),
                                        (None, _) => Err(Error::State),
                                    }
                                };
                                timeout(PASS_LIMIT, work).await.unwrap_or(Err(Error::Drain))
                            },
                        )),
                        wait_stop(stopping),
                        || {
                            stop.send_replace(true);
                        },
                        #[cfg(test)]
                        &tokio::sync::Notify::new(),
                    )
                    .await
                };
                (service, host.path, bound)
            });
    let (search_service, search_path) = match search_service {
        None => (None, None),
        Some((service, path, bound)) => (Some(service), Some((path, bound))),
    };
    let (category, searching) = serve_both(
        async {
            let _ = term.recv().await;
        },
        |stopping, stop| async move {
            serve(
                listener,
                "category.run",
                attested,
                || async {
                    timeout(PASS_LIMIT, postgres::run_fenced(config.endpoints(), &owner))
                        .await
                        .unwrap_or(Err(Error::Drain))
                },
                // A crash, revision change or unfinished rebuild (or an operator's
                // rebuild): one leased step of the group's reset and replay, or an
                // operator's retry of one blocked stream, serialized with its passes.
                Some((
                    Verbs {
                        recover: "category.recover",
                        rebuild: "category.rebuild",
                        retry: "category.retry",
                    },
                    |step: Step| {
                        let owner = &owner;
                        async move {
                            let work = async {
                                match (step.request(), step) {
                                    (Some(request), _) => {
                                        postgres::recover_fenced(config.endpoints(), owner, request)
                                            .await
                                            .map(|step| step.map(Stepped::Recovered))
                                    }
                                    (None, Step::Retry(stream)) => {
                                        postgres::retry_fenced(config.endpoints(), owner, &stream)
                                            .await
                                            .map(|retried| retried.map(Stepped::Retried))
                                    }
                                    (None, _) => Err(Error::State),
                                }
                            };
                            timeout(PASS_LIMIT, work).await.unwrap_or(Err(Error::Drain))
                        }
                    },
                )),
                wait_stop(stopping),
                || {
                    stop.send_replace(true);
                },
                #[cfg(test)]
                &tokio::sync::Notify::new(),
            )
            .await
        },
        search_service,
    )
    .await;
    let removed = remove_bound(path, &bound);
    let search_removed = search_path.map_or(Ok(()), |(path, bound)| remove_bound(path, &bound));
    removed.and(search_removed).and(category).and(searching)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    std::panic::set_hook(Box::new(|_| {}));
    match host().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(()) => ExitCode::FAILURE,
    }
}
