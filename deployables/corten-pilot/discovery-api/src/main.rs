//! The Discovery suggestion service. No existing ingress routes to it.

mod telemetry;

use chase_sets_discovery_item_page::postgres::NativeItemPageReader;
use chase_sets_discovery_suggestions::{NativeConnectError, NativeReadError, NativeSuggestionReader};
use corten_discovery_api::{native_app, with_item_page};
use std::{
    env,
    future::Future,
    io,
    process::ExitCode,
    time::{Duration, SystemTime},
};

const DATABASE_URL_ENV: &str = "DISCOVERY_SUGGESTION_DATABASE_URL";
const ITEM_PAGE_LOGIN: &str = "DISCOVERY_ITEM_PAGE_DATABASE_URL";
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

fn optional_login(value: Result<String, env::VarError>) -> Result<Option<String>, Stop> {
    match value {
        Ok(url) if !url.trim().is_empty() => Ok(Some(url)),
        Ok(_) | Err(env::VarError::NotPresent) => Ok(None),
        Err(env::VarError::NotUnicode(_)) => Err(Stop::LoginRefused),
    }
}

async fn login<T>(open: impl Future<Output = Result<T, NativeConnectError>>) -> Result<T, Stop> {
    tokio::time::timeout(LOGIN_DEADLINE, open).await.map_err(|_| Stop::LoginTimedOut)?.map_err(|_| Stop::LoginRefused)
}

fn now_ms() -> Result<i64, NativeReadError> {
    SystemTime::UNIX_EPOCH
        .elapsed()
        .ok()
        .and_then(|elapsed| elapsed.as_millis().try_into().ok())
        .ok_or(NativeReadError::Vocabulary)
}

async fn serve_with_drivers(
    http: impl Future<Output = io::Result<()>>,
    driver: impl Future<Output = Result<(), NativeConnectError>>,
    page_driver: Option<impl Future<Output = Result<(), NativeConnectError>>>,
) -> Result<(), Stop> {
    tokio::select! {
        biased;
        // Prefer a completed graceful HTTP shutdown if both futures finish.
        result = http => result.map_err(|_| Stop::HttpFailed),
        _ = driver => Err(Stop::ConnectionClosed),
        _ = async {
            match page_driver {
                Some(driver) => driver.await,
                None => std::future::pending().await,
            }
        } => Err(Stop::ConnectionClosed),
    }
}

async fn run() -> Result<(), Stop> {
    let target = nonempty_login(env::var(DATABASE_URL_ENV))?;
    let (reader, driver) = login(NativeSuggestionReader::open(&target)).await?;
    drop(target);
    let report_stale = telemetry::stale_vocabulary_reporter();
    let app = native_app(reader, now_ms, report_stale);
    let (app, page_driver) = match optional_login(env::var(ITEM_PAGE_LOGIN))? {
        Some(target) => {
            let (page, driver) = login(NativeItemPageReader::open(&target)).await?;
            (with_item_page(app, page), Some(driver))
        }
        None => (app, None),
    };
    let app = app
        .layer(platform::telemetry::SpansWithRemoteParent)
        .layer(telemetry::HttpRequests::for_service())
        .middleware(platform::telemetry::Traced);
    serve_with_drivers(corten::serve(app), driver, page_driver).await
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
        assert_eq!(optional_login(Err(env::VarError::NotPresent)), Ok(None));
        assert_eq!(optional_login(Ok(" \t".into())), Ok(None));
        assert_eq!(optional_login(Ok("fixture".into())), Ok(Some("fixture".into())));
    }

    #[tokio::test]
    async fn optional_reader_login_refusal_and_timeout_are_startup_failures() {
        assert!(matches!(login(NativeItemPageReader::open("invalid-fixture-target")).await, Err(Stop::LoginRefused)));
        assert_eq!(login::<()>(pending()).await, Err(Stop::LoginTimedOut));
    }

    #[tokio::test]
    async fn driver_exit_is_fatal_but_graceful_http_shutdown_is_not() {
        assert_eq!(serve_with_drivers(pending(), ready(Ok(())), Some(pending())).await, Err(Stop::ConnectionClosed));
        assert_eq!(serve_with_drivers(pending(), pending(), Some(ready(Ok(())))).await, Err(Stop::ConnectionClosed));
        assert_eq!(serve_with_drivers(ready(Ok(())), ready(Ok(())), Some(pending())).await, Ok(()));
        assert_eq!(
            serve_with_drivers(ready(Err(io::Error::other("local bind failure"))), pending(), Some(pending())).await,
            Err(Stop::HttpFailed)
        );
    }
}
