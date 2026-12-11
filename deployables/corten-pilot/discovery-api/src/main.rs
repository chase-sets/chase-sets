//! The Discovery suggestion service. No existing ingress routes to it.

mod telemetry;

use chase_sets_discovery_item_page::postgres::NativeItemPageReader;
use chase_sets_discovery_similar_items::postgres::NativeSimilarReader;
use chase_sets_discovery_suggestions::{NativeConnectError, NativeReadError, NativeSuggestionReader};
use corten_discovery_api::native_app_with_readers;
use futures_util::future::{BoxFuture, select_all};
use std::{
    env,
    future::Future,
    io,
    process::ExitCode,
    time::{Duration, SystemTime},
};

const DATABASE_URL_ENV: &str = "DISCOVERY_SUGGESTION_DATABASE_URL";
const ITEM_PAGE_LOGIN: &str = "DISCOVERY_ITEM_PAGE_DATABASE_URL";
const SIMILAR_ITEMS_LOGIN: &str = "DISCOVERY_SIMILAR_ITEMS_DATABASE_URL";
const SIMILAR_ITEMS_SEMANTIC: &str = "DISCOVERY_SIMILAR_ITEMS_SEMANTIC";
const LOGIN_DEADLINE: Duration = Duration::from_secs(5);

#[derive(Debug, Eq, PartialEq)]
enum Stop {
    MissingLogin,
    LoginTimedOut,
    LoginRefused,
    InvalidSimilarItemsSemantic,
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

fn similar_config(
    login: Result<String, env::VarError>,
    semantic: Result<String, env::VarError>,
) -> Result<Option<(String, bool)>, Stop> {
    let Some(target) = optional_login(login)? else { return Ok(None) };
    let enabled = semantic.ok().and_then(|s| s.parse::<bool>().ok()).ok_or(Stop::InvalidSimilarItemsSemantic)?;
    Ok(Some((target, enabled)))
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
    drivers: Vec<BoxFuture<'static, Result<(), NativeConnectError>>>,
) -> Result<(), Stop> {
    tokio::select! {
        biased;
        // Prefer a completed graceful HTTP shutdown if both futures finish.
        result = http => result.map_err(|_| Stop::HttpFailed),
        _ = select_all(drivers) => Err(Stop::ConnectionClosed),
    }
}

async fn run() -> Result<(), Stop> {
    let target = nonempty_login(env::var(DATABASE_URL_ENV))?;
    let similar = similar_config(env::var(SIMILAR_ITEMS_LOGIN), env::var(SIMILAR_ITEMS_SEMANTIC))?;
    let (reader, driver) = login(NativeSuggestionReader::open(&target)).await?;
    drop(target);
    let mut drivers: Vec<BoxFuture<'static, _>> = vec![Box::pin(driver)];
    let page = match optional_login(env::var(ITEM_PAGE_LOGIN))? {
        Some(target) => {
            let (page, driver) = login(NativeItemPageReader::open(&target)).await?;
            drivers.push(Box::pin(driver));
            Some(page)
        }
        None => None,
    };
    let similar = match similar {
        Some((target, semantic)) => {
            let (reader, driver) = login(NativeSimilarReader::open(&target)).await?;
            drivers.push(Box::pin(driver));
            Some((reader, semantic))
        }
        None => None,
    };
    let app = native_app_with_readers(reader, now_ms, telemetry::stale_vocabulary_reporter(), page, similar)
        .layer(platform::telemetry::SpansWithRemoteParent)
        .layer(telemetry::HttpRequests::for_service())
        .middleware(platform::telemetry::Traced);
    serve_with_drivers(corten::serve(app), drivers).await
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
        assert!(matches!(login(NativeSimilarReader::open("invalid-fixture-target")).await, Err(Stop::LoginRefused)));
        assert!(matches!(login(NativeItemPageReader::open("invalid-fixture-target")).await, Err(Stop::LoginRefused)));
        assert_eq!(login::<()>(pending()).await, Err(Stop::LoginTimedOut));
    }

    #[tokio::test]
    async fn driver_exit_is_fatal_but_graceful_http_shutdown_is_not() {
        for completed in 0..3 {
            let mut drivers: Vec<BoxFuture<'static, _>> = (0..3)
                .map(|_| Box::pin(pending()) as BoxFuture<'static, _>).collect();
            drivers[completed] = Box::pin(ready(Ok(())));
            assert_eq!(serve_with_drivers(pending(), drivers).await, Err(Stop::ConnectionClosed));
        }
        assert_eq!(serve_with_drivers(ready(Ok(())), vec![Box::pin(ready(Ok(())))]).await, Ok(()));
        assert_eq!(
            serve_with_drivers(ready(Err(io::Error::other("local bind failure"))), vec![Box::pin(pending())]).await,
            Err(Stop::HttpFailed)
        );
    }

    #[test]
    fn similar_requires_an_explicit_semantic_mode_only_with_a_login() {
        let absent = || Err(env::VarError::NotPresent);
        let invalid = || Err(env::VarError::NotUnicode("fixture".into()));
        for disabled in [absent(), Ok(" \t".into())] {
            assert_eq!(similar_config(disabled, invalid()), Ok(None));
        }
        assert_eq!(similar_config(invalid(), Ok("false".into())), Err(Stop::LoginRefused));
        for mode in [absent(), invalid(), Ok("".into()), Ok(" true".into()), Ok("False".into()), Ok("1".into())] {
            assert_eq!(similar_config(Ok("fixture".into()), mode), Err(Stop::InvalidSimilarItemsSemantic));
        }
        for value in [true, false] {
            assert_eq!(similar_config(Ok("fixture".into()), Ok(value.to_string())), Ok(Some(("fixture".into(), value))));
        }
    }
}
