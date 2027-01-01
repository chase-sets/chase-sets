//! The platform API's native host, which the chart puts in front of the TypeScript API.

#[cfg(unix)]
use chase_sets_platform_api::caller::bound;
use chase_sets_platform_api::{
    CONTEXTS, agent_grant_revocation, config::Config, preview_databases, release_bootstrap,
    release_start, schema_apply, schema_look, seed, session_capability, started, workers_stopped,
};
use std::{collections::BTreeMap, env, ffi::OsString, io, process::ExitCode};

/// The TypeScript API's own default. `PORT` overrides it.
const DEFAULT_PORT: u16 = 6_182;

async fn run() -> Result<(), String> {
    let config = Config::from(|name| env::var(name).ok(), CONTEXTS)
        .map_err(|refused| refused.to_string())?;
    let host = started(config).await?;
    let stopped = |error: io::Error| format!("the server stopped: {}", error.kind());
    let listeners = corten::listeners(DEFAULT_PORT).await.map_err(stopped)?;
    #[cfg(unix)]
    for listener in &listeners {
        bound(listener).map_err(stopped)?;
    }
    host.serve(listeners).await.map_err(stopped)
}

/// As many open files as the container allows. A process starts with the soft limit, often 1,024, and
/// each relayed stream holds two, so the host would stop accepting at a few hundred streams. Node
/// raises its own limit at its start and Rust leaves it.
#[cfg(unix)]
fn raise_open_files() {
    use rustix::process::{Resource, getrlimit, setrlimit};
    let mut limit = getrlimit(Resource::Nofile);
    limit.current = limit.maximum;
    if let Err(error) = setrlimit(Resource::Nofile, limit) {
        tracing::warn!(%error, "The limit on open files stays as it was.");
    }
}

/// All that are text.
fn settings() -> BTreeMap<String, String> {
    let text = |(name, value): (OsString, OsString)| {
        Some((name.into_string().ok()?, value.into_string().ok()?))
    };
    env::vars_os().filter_map(text).collect()
}

#[tokio::main]
async fn main() -> ExitCode {
    let arguments: Vec<_> = env::args().skip(1).collect();
    let command = arguments
        .split_first()
        .map(|(command, arguments)| (command.as_str(), arguments));
    let (setting, say) = (
        |name: &str| env::var(name).ok(),
        |line: String| println!("{line}"),
    );
    let done = match command {
        Some((schema_look::COMMAND, arguments)) => {
            Some(schema_look::run(arguments, setting, say).await)
        }
        Some((preview_databases::COMMAND, [])) => {
            Some(preview_databases::run(settings(), say).await)
        }
        Some((release_bootstrap::COMMAND, arguments)) => {
            Some(release_bootstrap::run(arguments, settings(), say).await)
        }
        Some((release_start::COMMAND, [])) => Some(release_start::run(setting, say).await),
        Some((agent_grant_revocation::COMMAND, arguments)) => {
            let complain = |line: String| eprintln!("{line}");
            Some(agent_grant_revocation::run(arguments, setting, say, complain).await)
        }
        Some((session_capability::COMMAND, arguments)) => {
            let complain = |line: String| eprintln!("{line}");
            Some(session_capability::run(arguments, setting, say, complain))
        }
        Some((schema_apply::COMMAND, arguments)) => {
            Some(schema_apply::run(arguments, setting, say).await)
        }
        Some((seed::COMMAND, [])) => Some(seed::run(setting, say).await),
        Some((workers_stopped::COMMAND, arguments)) => {
            let Ok(stop) = workers_stopped::Stop::from_signals() else {
                eprintln!("The signals that end this cannot be heard, so nothing was done.");
                return ExitCode::FAILURE;
            };
            return workers_stopped::run(arguments, setting, stop, say)
                .await
                .into();
        }
        // A command that was meant must not become a host.
        Some(_) => {
            eprintln!("The arguments name no command.");
            Some(false)
        }
        None => None,
    };
    if let Some(is_fine) = done {
        return if is_fine {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    // A name of its own: the TypeScript API behind it in the same pod reports as "platform-api".
    let telemetry =
        chase_sets_observability::init("platform-api-native", env!("CARGO_PKG_VERSION"));
    if telemetry.is_none() {
        tracing_subscriber::fmt().with_writer(io::stderr).init();
    }
    #[cfg(unix)]
    raise_open_files();
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            tracing::error!(
                r#type = "platform-api.native.stopped",
                reason,
                "Platform API native host stopped."
            );
            ExitCode::FAILURE
        }
    }
}
