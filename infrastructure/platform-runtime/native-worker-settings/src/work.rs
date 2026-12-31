//! How the worker works: its pace, its leases, and which groups and jobs it runs.

use crate::{Refusal, env::Env, refuse};

/// In milliseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pace {
    pub poll: f64,
    pub lease: f64,
    pub renewal: f64,
}

impl Pace {
    pub(crate) fn read(env: &Env<'_>) -> Self {
        Self {
            poll: env.positive("WORKER_POLL_INTERVAL_MS", 1_000.0),
            lease: env.positive("WORKER_LEASE_TTL_MS", 30_000.0),
            renewal: env.positive("WORKER_LEASE_RENEW_INTERVAL_MS", 10_000.0),
        }
    }
}

/// The rebuilds and retries an operator asks for. Times are in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Operations {
    pub runners: f64,
    pub limit: f64,
    pub rebuild_limit: f64,
    pub attempts: f64,
    pub backoff: f64,
    pub backoff_at_most: f64,
    pub lease_wait: f64,
}

impl Operations {
    pub(crate) fn read(env: &Env<'_>) -> Self {
        let of = |name: &str, default| {
            env.positive(&format!("WORKER_PROJECTION_OPERATION_{name}"), default)
        };
        Self {
            runners: of("RUNNER_COUNT", 2.0),
            limit: of("TIMEOUT_MS", 600_000.0),
            rebuild_limit: of("REBUILD_TIMEOUT_MS", 7_200_000.0),
            attempts: of("MAX_ATTEMPTS", 5.0),
            backoff: of("RETRY_BACKOFF_BASE_MS", 30_000.0),
            backoff_at_most: of("RETRY_BACKOFF_MAX_MS", 600_000.0),
            lease_wait: of("LEASE_ACQUIRE_TIMEOUT_MS", 15_000.0),
        }
    }
}

/// The passes that a wake asks for ahead of their time. Times are in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Wakes {
    pub are_taken: bool,
    pub are_pushed: bool,
    pub at_once: f64,
    pub poll: f64,
    pub hot_runners: f64,
    pub standard_runners: f64,
    pub bulk_runners: f64,
    pub claims: f64,
    pub claim: f64,
    pub statement: f64,
    pub backoff: f64,
    pub backoff_at_most: f64,
    pub attempts: f64,
    /// How often old ones are deleted.
    pub cleanup: f64,
}

impl Wakes {
    pub(crate) fn read(env: &Env<'_>) -> Result<Self, Refusal> {
        let of = |name: &str, default| env.positive(&format!("WORKER_WAKE_{name}"), default);
        let runners = |lane: &str| env.count(&format!("WORKER_WAKE_{lane}_LANE_RUNNER_COUNT"), 1.0);
        Ok(Self {
            are_taken: env.flag("WORKER_PROJECTION_WAKE_SCHEDULER_ENABLED", true)?,
            are_pushed: env.flag("WORKER_WAKE_PUSH_DISPATCH_ENABLED", true)?,
            at_once: of("MAX_CONCURRENT_RUNNERS", 2.0),
            poll: of("POLL_INTERVAL_MS", 1_000.0),
            hot_runners: runners("HOT"),
            standard_runners: runners("STANDARD"),
            bulk_runners: runners("BULK"),
            claims: of("MAX_CLAIMS_PER_RUN", 10.0),
            claim: of("CLAIM_TTL_MS", 120_000.0),
            statement: of("STATEMENT_TIMEOUT_MS", 30_000.0),
            backoff: of("RETRY_BACKOFF_BASE_MS", 1_000.0),
            backoff_at_most: of("RETRY_BACKOFF_MAX_MS", 60_000.0),
            attempts: of("MAX_ATTEMPTS", 10.0),
            cleanup: env
                .positive("WORK_SIGNAL_CLEANUP_INTERVAL_MS", 60_000.0)
                .max(1_000.0),
        })
    }
}

/// What listens for commits and turns them into wakes. Times are in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Relay {
    pub is_on: bool,
    pub batch: f64,
    pub standby: f64,
    pub without_sources: f64,
    pub backoff: f64,
    pub backoff_at_most: f64,
}

impl Relay {
    pub(crate) fn read(env: &Env<'_>) -> Result<Self, Refusal> {
        let of = |name: &str, default| env.positive(&format!("WORKER_WAKE_RELAY_{name}"), default);
        Ok(Self {
            is_on: env.flag("WORKER_PROJECTION_WAKE_RELAY_ENABLED", true)?,
            batch: of("CATCH_UP_BATCH_SIZE", 100.0),
            standby: of("STANDBY_RETRY_MS", 15_000.0),
            without_sources: of("NO_SOURCES_RETRY_MS", 60_000.0),
            backoff: of("FAILURE_BACKOFF_MS", 5_000.0),
            backoff_at_most: of("FAILURE_BACKOFF_MAX_MS", 60_000.0),
        })
    }
}

/// Whether a second, small group may pass beside the first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Turns {
    One,
    Small,
}

impl Turns {
    pub(crate) fn read(env: &Env<'_>) -> Result<Self, Refusal> {
        match env.text_or("WORKER_NATIVE_TURNS", "one").as_str() {
            "one" => Ok(Self::One),
            "small" => Ok(Self::Small),
            _ => refuse("WORKER_NATIVE_TURNS must be one or small."),
        }
    }
}

/// How much the jobs for Google Shopping take at a time.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GoogleShopping {
    pub maintenance_batch: f64,
    pub refresh_days: f64,
    pub diagnostics_batch: f64,
    pub previous_issues: f64,
}

impl GoogleShopping {
    pub(crate) fn read(env: &Env<'_>) -> Self {
        let of = |name: &str, default| env.positive(&format!("GOOGLE_SHOPPING_{name}"), default);
        Self {
            maintenance_batch: of("MAINTENANCE_BATCH_SIZE", 100.0),
            refresh_days: of("REFRESH_WINDOW_DAYS", 25.0),
            diagnostics_batch: of("DIAGNOSTICS_BATCH_SIZE", 100.0),
            previous_issues: of("DIAGNOSTICS_PREVIOUS_ISSUE_CHUNK_SIZE", 100.0),
        }
    }
}

/// Whether Catalog's providers are asked only while a send window is armed. Only these exact words.
pub(crate) fn windows(env: &Env<'_>) -> Result<bool, Refusal> {
    const NAME: &str = "CATALOG_PROVIDER_SEND_WINDOW_ENABLED";
    match env.raw(NAME).as_deref() {
        None | Some("false") => Ok(false),
        Some("true") if env.raw("DEPLOYMENT_ENVIRONMENT").as_deref() == Some("staging") => Ok(true),
        Some("true") => refuse("Catalog provider-send window enablement requires staging."),
        Some(_) => refuse("CATALOG_PROVIDER_SEND_WINDOW_ENABLED must be true or false."),
    }
}

/// The names a variable lists, each once.
pub(crate) fn once(env: &Env<'_>, name: &str, kind: &str) -> Result<Vec<String>, Refusal> {
    let names = env.list(name);
    if (1..names.len()).any(|i| names[..i].contains(&names[i])) {
        return Err(Refusal(format!(
            "{name} must list registered native {kind}, each once."
        )));
    }
    Ok(names)
}

pub(crate) fn ignored_wakes(env: &Env<'_>) -> Result<Vec<String>, Refusal> {
    const NAME: &str = "WORKER_WAKE_DISABLED_PROJECTIONS";
    let is_key = |key: &String| {
        let parts = key.split_once(':');
        parts.is_some_and(|(context, name)| !context.is_empty() && !name.is_empty())
    };
    if let Some(key) = env.list(NAME).iter().find(|key| !is_key(key)) {
        return Err(Refusal(format!(
            "{NAME} entries must use the form <target-context>:<projection-name>, got '{key}'."
        )));
    }
    Ok(env.set(NAME))
}

pub(crate) fn recipients(env: &Env<'_>) -> Result<Vec<String>, Refusal> {
    const NAME: &str = "CUSTOMER_FEEDBACK_ATTENTION_TEAM_RECIPIENT_USER_IDS";
    let stranger = env
        .list(NAME)
        .into_iter()
        .find(|id| !id.starts_with("usr_"));
    if let Some(id) = stranger {
        return Err(Refusal(format!(
            "{NAME} entries must be stable user ids, got '{id}'."
        )));
    }
    Ok(env.set(NAME))
}

/// A time as JavaScript writes it, of the years 0 to 9999.
pub(crate) fn utc_time(env: &Env<'_>, name: &str) -> Result<Option<String>, Refusal> {
    let Some(value) = env.text(name) else {
        return Ok(None);
    };
    if is_utc_time(&value) {
        return Ok(Some(value));
    }
    Err(Refusal(format!(
        "{name} must be a UTC time such as 2027-01-15T00:00:00.000Z."
    )))
}

fn is_utc_time(value: &str) -> bool {
    const SHAPE: &[u8] = b"0000-00-00T00:00:00.000Z";
    let has_shape = value.len() == SHAPE.len()
        && value.bytes().zip(SHAPE).all(|(b, shape)| match shape {
            b'0' => b.is_ascii_digit(),
            _ => b == *shape,
        });
    if !has_shape {
        return false;
    }
    let part = |from: usize, to: usize| value[from..to].parse::<u32>().unwrap_or(u32::MAX);
    let (year, month, day) = (part(0, 4), part(5, 7), part(8, 10));
    let is_leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 if is_leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return false,
    };
    (1..=days).contains(&day) && part(11, 13) < 24 && part(14, 16) < 60 && part(17, 19) < 60
}
