//! What the extension answers to a request for the names of a line's sets: `answer` of
//! `source-observation-set-name-requests.ts`. What it saw is kept by whoever calls, between the two.
use super::{
    Closed, Detail, Wanted, close,
    current::{JOB, LIVE, wanted},
    failed, job, outcome, transition,
};
use crate::postgres::{Settings, start::at};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;
use tokio_postgres::types::ToSql;

/// A request, by the id it was given with last, to the grant and the environment it was given to.
pub(super) const GIVEN: &str = "SELECT job_id, generation, product_line_id, closed_at IS NOT NULL,
         answer_digest, receipt, coalesce(attempt_until > clock_timestamp(), false)
     FROM catalog_set_name_requests
     WHERE request_id = $1::text::uuid AND grant_id = $2 AND environment = $3
     FOR UPDATE";
pub(super) const SETTLE: &str = "UPDATE catalog_set_name_requests
     SET closed_at = clock_timestamp(), answer_digest = $3, receipt = $4
     WHERE job_id = $1 AND generation = $2";

/// What the extension may say in place of what it saw: `setNameAnswerFailures`.
pub const FAILURES: [&str; 3] = [
    "provider-request-failed",
    "provider-response-unqualified",
    "extension-unavailable",
];

/// An answer, by what it has to fit.
#[derive(Debug, Clone)]
pub struct Sent {
    pub request: String,
    pub grant: String,
    pub environment: &'static str,
    /// The SHA-256 of its text.
    pub digest: String,
    /// The product line it is about. None for one that says why there is nothing.
    pub line: Option<i32>,
}

/// What becomes of an answer.
#[derive(Debug)]
pub enum Taken {
    /// It may be kept: a request that stays open until this transaction has settled it.
    Open(Open),
    /// It was taken before, and this was said of it.
    Before(Value),
    /// The grant has ended.
    NoGrant,
    /// The request is closed, or is another one's.
    Refused,
    /// The request is for another product line.
    OtherLine,
    /// Nobody wants to know any more, so the request was closed.
    Stale(Closed),
}

#[derive(Debug)]
pub struct Open {
    job: String,
    generation: i32,
    digest: String,
}

/// Looks whether an answer fits the request it names. Only [`Taken::Stale`] has changed something.
pub async fn take(handler: &Handler<'_>, settings: &Settings, sent: &Sent) -> Result<Taken, Error> {
    if handler.rows(LIVE, &[&sent.grant]).await?.is_empty() {
        return Ok(Taken::NoGrant);
    }
    let binds: [&(dyn ToSql + Sync); 3] = [&sent.request, &sent.grant, &sent.environment];
    let rows = handler.rows(GIVEN, &binds).await?;
    let Some(row) = rows.first() else {
        return Ok(Taken::Refused);
    };
    let (job, generation): (String, i32) = (at(row, 0)?, at(row, 1)?);
    let asked = handler.rows(JOB, &[&job]).await?;
    let asked = asked.first().ok_or(Error::State)?;
    let (kind, payload): (String, Value) = (at(asked, 0)?, at(asked, 1)?);
    if kind != Wanted::SetNames.kind() {
        return Ok(Taken::Refused);
    }
    if at(row, 3)? {
        let digest: Option<String> = at(row, 4)?;
        let receipt: Option<Value> = at(row, 5)?;
        let own = receipt.filter(|receipt| receipt.get("observationCount").is_some());
        return Ok(match own {
            Some(receipt) if digest.as_ref() == Some(&sent.digest) => Taken::Before(receipt),
            _ => Taken::Refused,
        });
    }
    if !at::<bool>(row, 6)? {
        return Ok(Taken::Refused);
    }
    let line: i32 = at(row, 2)?;
    if sent.line.is_some_and(|sent| sent != line) {
        return Ok(Taken::OtherLine);
    }
    if wanted(handler, settings, &payload).await?.is_none() {
        let of = (sent.request.as_str(), job.as_str(), generation);
        let closed = close(handler, of, "extension-request-stale", "recheck-refused").await?;
        return Ok(Taken::Stale(closed));
    }
    Ok(Taken::Open(Open {
        job,
        generation,
        digest: sent.digest.clone(),
    }))
}

/// What an answer brought.
#[derive(Debug, Clone, Copy)]
pub enum Brought {
    /// So many options.
    Options(usize),
    /// Nothing, for one of [`FAILURES`].
    Nothing(&'static str),
}

/// Closes a request with what is said of its answer, and ends its job. Says what an operator is told of one
/// that failed.
pub async fn settle(
    handler: &Handler<'_>,
    Open {
        job: id,
        generation,
        digest,
    }: &Open,
    receipt: &Value,
    brought: Brought,
) -> Result<Option<Closed>, Error> {
    let binds: [&(dyn ToSql + Sync); 4] = [id, generation, digest, receipt];
    handler.run(SETTLE, &binds).await?;
    match brought {
        Brought::Nothing(code) => {
            let detail = Detail::default();
            let closed = failed(handler, id, code, "extension-reported", detail).await?;
            Ok(Some(closed))
        }
        Brought::Options(observed) => {
            let result = job::result(1, &[outcome("imported", observed, None)]);
            let progress = job::progress((1, 1), None, Some("imported"), "completed");
            transition(handler, id, "completed", &progress, Some(&result), None).await?;
            Ok(None)
        }
    }
}
