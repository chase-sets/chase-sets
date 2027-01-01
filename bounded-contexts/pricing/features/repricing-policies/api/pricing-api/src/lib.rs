//! What a seller, and anybody, reads of Pricing, and what a seller changes of it, for the platform API's
//! native host. README.md lists them, those left to the TypeScript, and the database access they need.

mod activity;
pub mod agents;
mod attention;
mod authored;
mod authoring;
mod budget;
mod bulk;
mod cancel;
mod categories;
mod changes;
mod configuration;
mod drafts;
mod dry_runs;
mod economics;
mod governed;
mod health;
mod history;
#[cfg(test)]
mod incumbent_tests;
mod jobs;
mod maker;
mod market;
mod market_pages;
mod overrides;
mod policies;
mod policy;
mod recommendations;
mod requests;
mod results;
mod routes;
mod rules;
mod shipping_terms;
mod signals;
mod streams;
mod suggestion;
mod upload;
mod writer;

pub use attention::summary_at as repricing_attention;
pub use governed::GOVERNED as POLICIES;
pub use routes::CONTEXT;

use chase_sets_api_mounts::{Answer, Failed, rows};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The context, as events, databases and counters name it.
const NAME: &str = "pricing";
/// Who says what is above a category.
const CATALOG: &str = "catalog";
/// Who says what a seller is charged.
const TERMS: &str = "commercial-terms";
/// Whose names the listings of a repricing activity have.
const MARKETPLACE: &str = "marketplace";

type Row = Map<String, Value>;

/// Most of Pricing's refusals have a code and no message.
fn refused(status: StatusCode, code: &str) -> Answer {
    Answer::refused(status, code, None)
}

fn invalid() -> Answer {
    refused(StatusCode::BAD_REQUEST, "validation_failed")
}

/// How many rows are asked for, as a whole number written the usual way.
fn limit(text: &str, most: i64) -> Option<i64> {
    let is_written = !text.starts_with('0') && text.bytes().all(|it| it.is_ascii_digit());
    let limit = text.parse().ok().filter(|_| is_written)?;
    (1..=most).contains(&limit).then_some(limit)
}

/// `toDurableJobPublicSnapshot`: a job as its caller sees it.
fn snapshot(job: &Row) -> Value {
    json!({
        "jobId": job["job_id"],
        "jobKind": job["job_kind"],
        "status": job["status"],
        "progress": job["progress"],
        "result": job["result"],
        "errorMessage": job["error_message"],
        "createdAt": job["created_at"],
        "startedAt": job["started_at"],
        "completedAt": job["completed_at"],
        "updatedAt": job["updated_at"],
    })
}

/// A column that is text in every row.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    row.get(column)
        .and_then(Value::as_str)
        .ok_or_else(rows::unread)
}

/// A count, which a statement answers as a number or, from `bigint`, as text.
fn counted(row: &Row, column: &str) -> Result<i64, Failed> {
    let count = match row.get(column) {
        Some(Value::String(text)) => text.parse().ok(),
        Some(value) => value.as_i64(),
        None => None,
    };
    count.ok_or_else(rows::unread)
}
