//! The wallet, payout and payout setup reads of the platform API and the policies behind them, for its native host.
//! README.md lists the routes and the database access they need.

/// A column's time as `toISOString` writes it.
macro_rules! iso {
    ($column:expr) => {
        concat!(
            "to_char(",
            $column,
            " AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

/// A JSON object of columns, each under its own name: as it is, as `text`, or as a `time`.
macro_rules! object {
    (@ $name:ident) => {
        concat!("'", stringify!($name), "', ", stringify!($name))
    };
    (@ $name:ident text) => {
        concat!("'", stringify!($name), "', ", stringify!($name), "::text")
    };
    (@ $name:ident time) => {
        concat!("'", stringify!($name), "', ", iso!(stringify!($name)))
    };
    ($first:ident $($first_as:ident)? $(, $name:ident $($as:ident)?)* $(,)?) => {
        concat!(
            "json_build_object(",
            object!(@ $first $($first_as)?),
            $(", ", object!(@ $name $($as)?),)*
            ")"
        )
    };
}

/// `toDurableJobPublicSnapshot` of a reconciliation job.
macro_rules! job {
    () => {
        concat!(
            "json_build_object('jobId', job_id, 'jobKind', job_kind, 'status', status, 'progress', progress, \
                'result', result, 'errorMessage', error_message, 'createdAt', ",
            iso!("created_at"),
            ", 'startedAt', ",
            iso!("started_at"),
            ", 'completedAt', ",
            iso!("completed_at"),
            ", 'updatedAt', ",
            iso!("updated_at"),
            ")"
        )
    };
}

mod account;
mod adjusting;
mod adjustment;
mod adjustments;
pub mod agents;
mod asking;
mod attention;
mod collections;
pub mod first_policies;
pub mod for_checkout;
mod fundings;
mod health;
mod holds;
#[cfg(test)]
mod incumbent_tests;
mod jobs;
mod kept;
pub mod label_postage;
mod notice;
mod onboarding;
mod operations;
mod operator;
mod page;
mod payouts;
mod policies;
mod prepaid;
mod preview;
mod readiness;
mod reconciliation;
mod reported;
mod request;
mod routes;
mod rules;
mod seller;
mod setup;
mod signals;
mod snapshot;
mod status;
mod support_holds;
mod wallet;
mod webhook;

pub use payouts::blocked_at as blocked_payouts;
pub use policies::GOVERNED as POLICIES;
pub use routes::{ASKING_STRIPE, CONTEXT, WEBHOOK};

use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{DbError, Param, Row, Session, column};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_settlement_fulfillment_source_runner::wallet::signed_cents;
use chase_sets_settlement_payout_review_hold::memberships;
use http::StatusCode;
use serde_json::{Value, json};

/// The context, as events, databases and counters name it.
const NAME: &str = "settlement";

/// Why there is nothing to answer with: a refusal its caller is told, or a failure that is only logged.
#[derive(Debug)]
enum Stop {
    Refused(Answer),
    Failed(Failed),
}

impl From<Answer> for Stop {
    fn from(refused: Answer) -> Self {
        Self::Refused(refused)
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

fn not_found(message: &str) -> Stop {
    Stop::Refused(Answer::error(StatusCode::NOT_FOUND, "not_found", message))
}

/// How the domain's own errors are answered: as a wrong request.
fn refused(message: &str) -> Stop {
    Stop::Refused(Answer::error(
        StatusCode::BAD_REQUEST,
        "validation_failed",
        message,
    ))
}

/// `normalizeMoneyAmount`, in cents.
fn cents(text: &str, field: &str, may_be_zero: bool) -> Result<i64, String> {
    let is_signed = js::trim(text).starts_with('-');
    match signed_cents(text).filter(|_| !is_signed) {
        None => Err(format!("{field} must be a valid decimal.")),
        Some(0) if !may_be_zero => Err(format!("{field} must be greater than zero.")),
        Some(cents) => Ok(cents),
    }
}

/// How a change that cannot be made is refused.
fn conflict(message: &str) -> Stop {
    Stop::Refused(Answer::error(StatusCode::CONFLICT, "conflict", message))
}

/// The one JSON column of every row.
fn objects(rows: &[Row]) -> Result<Vec<Value>, DbError> {
    rows.iter().map(|row| column(row, 0)).collect()
}

/// The JSON column of the only row there can be.
async fn one(db: &mut Session, sql: &str, params: &[Param<'_>]) -> Result<Option<Value>, DbError> {
    let rows = db.query(sql, params).await?;
    rows.first().map(|row| column(row, 0)).transpose()
}

async fn count(db: &mut Session, sql: &str, params: &[Param<'_>]) -> Result<i64, DbError> {
    let rows = db.query(sql, params).await?;
    column(rows.first().ok_or(DbError::Column)?, 0)
}

/// A time as `iso!` writes it, in milliseconds.
fn milliseconds(text: &str) -> Result<i64, DbError> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN | Parsed::Unknown => Err(DbError::Column),
    }
}

/// The same as `Date.parse` reads it of a `Date`: to the whole second.
fn seconds(text: &str) -> Result<i64, DbError> {
    Ok(milliseconds(text)?.div_euclid(1_000) * 1_000)
}

/// A list as every route answers one: `total` is how many there are, `count` how many are here.
fn list(items: Vec<Value>, total: i64) -> Value {
    json!({ "count": items.len(), "items": items, "total": total })
}
