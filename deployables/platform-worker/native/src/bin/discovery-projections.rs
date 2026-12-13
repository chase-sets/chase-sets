//! Private Unix socket. One exact ASCII line followed by EOF per connection.
//! Readiness is local admission after startup verification, not projection freshness.
use chase_sets_discovery_category_runner::postgres::{self, Applied, Error};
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

/// What this host would run, against what: its build, the runner's replay
/// contract and the three database bindings. The worker compares it with its
/// own configuration before every pass; the generation is checked per pass.
fn fingerprint(build: &str, binding: &str) -> Option<String> {
    if !(1..=64).contains(&build.len())
        || !build
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    let r = &chase_sets_discovery_category_runner::REPLAY;
    let mut events = r.event_types.to_vec();
    events.sort_unstable();
    let line = format!(
        "fingerprint v1 build={build} source={} target={} subscription={}@{} projection={}@{} checkpoint={} lease={} events={} {binding}\n",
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

async fn request(mut stream: UnixStream, fingerprint: Arc<str>) -> Option<UnixStream> {
    let mut buf = Vec::new();
    // A pass runs only for a worker that expects exactly this host: the run frame
    // repeats the worker's expected fingerprint, so a host that replaced the one
    // the worker attested refuses instead of running.
    let run = format!("category.run {fingerprint}");
    // The extra byte rejects trailing input without waiting for an unbounded EOF.
    let mut frame = (&mut stream).take(run.len() as u64 + 1);
    let read = timeout(IO_LIMIT, frame.read_to_end(&mut buf)).await;
    if matches!(read, Ok(Ok(_))) && buf == run.as_bytes() {
        return Some(stream);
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

fn respond(clients: &mut JoinSet<Option<UnixStream>>, stream: UnixStream, response: String) {
    clients.spawn(async move {
        write(stream, response).await;
        None
    });
}

async fn serve<F: Future<Output = Outcome>>(
    listener: UnixListener,
    fingerprint: Arc<str>,
    run: impl Fn() -> F,
    shutdown: impl Future<Output = ()>,
    #[cfg(test)] admitted: &tokio::sync::Notify,
) -> Result<(), ()> {
    let mut clients = JoinSet::new();
    let mut waiters = Vec::new();
    let mut next = Vec::new();
    let mut flight: Option<std::pin::Pin<Box<F>>> = None;
    let mut shutdown = std::pin::pin!(shutdown);
    let mut stopped = false;
    let mut status = Ok(());
    loop {
        if stopped {
            if flight.is_none() {
                next.append(&mut waiters);
            }
            for stream in next.drain(..) {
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
            result = async { flight.get_or_insert_with(|| Box::pin(run())).await }, if !waiters.is_empty() => {
                flight = None;
                // Control allows immediate reacquisition by the same owner. Never
                // reuse it after an uncertain drain or an unconfirmed release.
                if matches!(result, Err(Error::Drain | Error::Lease)) {
                    stopped = true;
                    status = Err(());
                }
                let response = reply(result);
                for stream in waiters.drain(..) {
                    respond(&mut clients, stream, response.clone());
                }
                if !stopped && !next.is_empty() {
                    std::mem::swap(&mut waiters, &mut next);
                }
            }
            Some(client) = clients.join_next(), if !clients.is_empty() => {
                if let Ok(Some(stream)) = client {
                    if stopped {
                        respond(&mut clients, stream, "failed\n".into());
                    } else if flight.is_some() {
                        // The active pass may already have read its Catalog horizon.
                        // Only a pass started after admission can answer this request.
                        next.push(stream);
                    } else {
                        waiters.push(stream);
                    }
                    #[cfg(test)]
                    admitted.notify_one();
                }
            }
            accepted = listener.accept(), if !stopped && clients.len() + waiters.len() + next.len() < CLIENTS => {
                match accepted {
                    Ok((stream, _)) => { clients.spawn(request(stream, fingerprint.clone())); }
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

async fn host() -> Result<(), ()> {
    let mut term = signal(SignalKind::terminate()).map_err(|_| ())?;
    let config = config::Config::load(|name| std::env::var(name).ok()).ok_or(())?;
    let path = Path::new(&config.socket);
    private_directory(path, effective_uid())?;
    let attested: Arc<str> = fingerprint(BUILD, &config.binding()).ok_or(())?.into();
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| ())?;
    let owner = format!("native-category-{:032x}", u128::from_be_bytes(nonce));
    tokio::select! {
        biased;
        _ = term.recv() => return Ok(()),
        result = config.verify() => result?,
    }
    let (listener, bound) = bind_private(path)?;
    let result = serve(
        listener,
        attested,
        || async {
            timeout(
                Duration::from_secs(75),
                postgres::run_fenced(config.endpoints(), &owner),
            )
            .await
            .unwrap_or(Err(Error::Drain))
        },
        async {
            term.recv().await;
        },
        #[cfg(test)]
        &tokio::sync::Notify::new(),
    )
    .await;
    remove_bound(path, &bound)?;
    result
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    std::panic::set_hook(Box::new(|_| {}));
    match host().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(()) => ExitCode::FAILURE,
    }
}
