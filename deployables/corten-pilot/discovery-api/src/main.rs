//! The Discovery suggestion service. No existing ingress routes to it.

mod telemetry;

use chase_sets_discovery_suggestions::{NativeConnectError, NativeReadError, NativeSuggestionReader};
use corten_discovery_api::native_app;
use std::{
    env,
    future::Future,
    io,
    process::ExitCode,
    time::{Duration, SystemTime},
};

const DATABASE_URL_ENV: &str = "DISCOVERY_SUGGESTION_DATABASE_URL";
const LOGIN_DEADLINE: Duration = Duration::from_secs(5);

#[derive(Debug, Eq, PartialEq)]
enum Stop {
    MissingLogin,
    LoginTimedOut,
    LoginRefused,
    ConnectionClosed,
    HttpFailed,
}

fn nonempty_login(value: Result<String, env::VarError>) -> Result<String, Stop> {
    value.ok().filter(|url| !url.trim().is_empty()).ok_or(Stop::MissingLogin)
}

fn now_ms() -> Result<i64, NativeReadError> {
    SystemTime::UNIX_EPOCH
        .elapsed()
        .ok()
        .and_then(|elapsed| elapsed.as_millis().try_into().ok())
        .ok_or(NativeReadError::Vocabulary)
}

async fn serve_with_driver(
    http: impl Future<Output = io::Result<()>>,
    driver: impl Future<Output = Result<(), NativeConnectError>>,
) -> Result<(), Stop> {
    tokio::select! {
        biased;
        // Prefer a completed graceful HTTP shutdown if both futures finish.
        result = http => result.map_err(|_| Stop::HttpFailed),
        _ = driver => Err(Stop::ConnectionClosed),
    }
}

async fn run() -> Result<(), Stop> {
    let target = nonempty_login(env::var(DATABASE_URL_ENV))?;
    let (reader, driver) = tokio::time::timeout(LOGIN_DEADLINE, NativeSuggestionReader::open(&target))
        .await
        .map_err(|_| Stop::LoginTimedOut)?
        .map_err(|_| Stop::LoginRefused)?;
    drop(target);
    let report_stale = telemetry::stale_vocabulary_reporter();
    let app = native_app(reader, now_ms, report_stale)
        .layer(platform::telemetry::SpansWithRemoteParent)
        .layer(telemetry::HttpRequests::for_service())
        .middleware(platform::telemetry::Traced);
    serve_with_driver(corten::serve(app), driver).await
}

#[tokio::main]
async fn main() -> ExitCode {
    let telemetry = platform::telemetry::init("discovery-api", env!("CARGO_PKG_VERSION"));
    if telemetry.is_none() {
        tracing_subscriber::fmt().with_writer(io::stderr).init();
    }
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            tracing::error!(?reason, "Discovery suggestion service stopped");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::{pending, ready};

    #[test]
    fn missing_and_blank_logins_fail_closed() {
        assert_eq!(nonempty_login(Err(env::VarError::NotPresent)), Err(Stop::MissingLogin));
        assert_eq!(nonempty_login(Ok(" \t".into())), Err(Stop::MissingLogin));
    }

    #[tokio::test]
    async fn driver_exit_is_fatal_but_graceful_http_shutdown_is_not() {
        assert_eq!(serve_with_driver(pending(), ready(Ok(()))).await, Err(Stop::ConnectionClosed));
        assert_eq!(serve_with_driver(ready(Ok(())), ready(Ok(()))).await, Ok(()));
        assert_eq!(serve_with_driver(ready(Err(io::Error::other("local bind failure"))), pending()).await, Err(Stop::HttpFailed));
    }
}
