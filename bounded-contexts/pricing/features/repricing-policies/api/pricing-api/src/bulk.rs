//! Whether bulk prices are on, and where one upload stands: the reads of
//! `bulk-reprice-ingestion/api/route.ts` and `getJob` of its `runtime.ts`. `upload.rs` and `cancel.rs`
//! have its changes, and `results.rs` its files.

use crate::{Row, counted, jobs::Queue, policy, refused, snapshot, text};
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::{Value, json};

/// What a seller needs for anything about bulk prices.
pub const MANAGE: &str = "listings.manage";
pub const SIGNED_OUT: &str = "Authentication required.";
pub const FORBIDDEN: &str = "Forbidden.";
pub const NOT_FOUND: &str = "Bulk reprice job not found.";
/// What a seller read when every row was tried but some results were not known.
pub const UNCONFIRMED: &str =
    "We couldn't confirm every price. Download the results to see which listings to check.";
/// What a seller read when a job stopped.
pub const STOPPED: &str = "We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again.";
/// What a seller reads once later results have settled everything either of them was about.
pub const SETTLED: &str = "Every price now has a result. Download the results to see what changed.";

pub const QUEUE: Queue = Queue {
    jobs: "pricing_bulk_reprice_jobs",
    events: "pricing_bulk_reprice_job_events",
};

const JOB: &str = "SELECT job_id, job_kind, status, payload->'rowCount' AS row_count, \
        payload->>'inputId' AS input_id, payload->>'rowsHash' AS rows_hash, progress, result, error_message, \
        created_at, started_at, completed_at, updated_at \
    FROM pricing_bulk_reprice_jobs WHERE job_id = $1 AND payload->>'accountId' = $2";

pub const OUTCOMES: &str = "SELECT outcome, COUNT(*)::text AS count FROM pricing_bulk_reprice_rows \
    WHERE job_id = $1 GROUP BY outcome";

/// While bulk prices are off, none of their addresses is there, whoever asks.
pub async fn policy(db: &Pool) -> Result<Result<policy::Bulk, Answer>, Failed> {
    let policy = policy::bulk_prices(db, &now()).await?;
    let missing = || refused(StatusCode::NOT_FOUND, "not_found");
    Ok(policy.is_on.then_some(policy).ok_or_else(missing))
}

/// `requireBulkRepriceAccess`
pub fn seller(caller: Option<&Caller>) -> Result<&Caller, Answer> {
    let caller = caller.ok_or_else(signed_out)?;
    let forbidden = || Answer::error(StatusCode::FORBIDDEN, "authorization_forbidden", FORBIDDEN);
    let may = caller.may(MANAGE);
    may.then_some(caller).ok_or_else(forbidden)
}

fn signed_out() -> Answer {
    let status = StatusCode::UNAUTHORIZED;
    Answer::error(status, "authentication_required", SIGNED_OUT)
}

/// `GET /account/bulk-reprice`
pub async fn is_on(db: &Pool, caller: Option<&Caller>) -> Result<Answer, Failed> {
    if let Err(missing) = policy(db).await? {
        return Ok(missing);
    }
    Ok(match caller {
        Some(_) => Answer::ok(json!({ "enabled": true })),
        None => signed_out(),
    })
}

/// `GET /account/bulk-reprice/jobs/{jobId}`
pub async fn job(db: &Pool, caller: Option<&Caller>, id: &str) -> Result<Answer, Failed> {
    if let Err(missing) = policy(db).await? {
        return Ok(missing);
    }
    let caller = match seller(caller) {
        Ok(caller) => caller,
        Err(refused) => return Ok(refused),
    };
    match find(db, &caller.account_id, id).await? {
        Some(job) => counts(db, job).await.map(Answer::ok),
        None => Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND)),
    }
}

/// A job of the account.
pub async fn find(db: &Pool, account: &str, id: &str) -> Result<Option<Row>, Failed> {
    let of = [Bind::Text(id), Bind::Text(account)];
    Ok(rows::all(db, JOB, &of).await?.pop())
}

/// `withRowCounts`: a job as its seller sees it.
pub async fn counts(db: &Pool, job: Row) -> Result<Value, Failed> {
    let outcomes = if is_ended(text(&job, "status")?) {
        let of = [Bind::Text(text(&job, "job_id")?)];
        Some(rows::all(db, OUTCOMES, &of).await?)
    } else {
        None
    };
    told(job, outcomes.as_deref())
}

pub fn is_ended(status: &str) -> bool {
    ["completed", "failed"].contains(&status)
}

/// How many rows of a job have each of the results that are known.
#[derive(Clone, Copy)]
pub struct Counts {
    applied: i64,
    unchanged: i64,
    failed: i64,
}

impl Counts {
    /// Of the rows of `OUTCOMES`.
    pub fn of(outcomes: &[Row]) -> Result<Self, Failed> {
        let of = |outcome: &str| {
            let row = outcomes.iter().find(|row| row["outcome"] == outcome);
            row.map_or(Ok(0), |row| counted(row, "count"))
        };
        Ok(Self {
            applied: of("applied")?,
            unchanged: of("unchanged")?,
            failed: of("failed")?,
        })
    }

    pub fn settled(self) -> i64 {
        self.applied + self.unchanged + self.failed
    }

    fn unconfirmed(self, total: i64) -> i64 {
        (total - self.settled()).max(0)
    }

    /// `endedJobResult`
    pub fn result(self, total: i64) -> Value {
        json!({
            "applied": self.applied,
            "unchanged": self.unchanged,
            "failed": self.failed,
            "unconfirmed": self.unconfirmed(total),
            "total": total,
        })
    }
}

/// `toBulkRepriceJobStatus`: the counts and the message of a job that has ended
/// follow its rows, so they include a result that came after its end.
fn told(mut job: Row, outcomes: Option<&[Row]>) -> Result<Value, Failed> {
    if let Some(outcomes) = outcomes {
        let counts = Counts::of(outcomes)?;
        let total = counted(&job, "row_count")?;
        let unconfirmed = counts.unconfirmed(total);
        let message = |stored: &Value| {
            let is_settled = unconfirmed == 0
                && (stored == UNCONFIRMED || stored == STOPPED && counts.failed == 0);
            if is_settled {
                Value::from(SETTLED)
            } else {
                stored.clone()
            }
        };
        let progress = job.get_mut("progress").and_then(Value::as_object_mut);
        let progress = progress.ok_or_else(rows::unread)?;
        let told = progress.get("message").map(message);
        progress.insert("completed".into(), counts.settled().into());
        progress.insert("total".into(), total.into());
        if let Some(told) = told {
            progress.insert("message".into(), told);
        }
        let error = message(&job["error_message"]);
        job.insert("error_message".into(), error);
        job.insert("result".into(), counts.result(total));
    }
    Ok(snapshot(&job))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(value: Value) -> Row {
        value.as_object().unwrap().clone()
    }

    fn job(status: &str, message: Value, rows: Value) -> Row {
        row(json!({
            "job_id": "job_1", "job_kind": "bulk-reprice", "status": status, "row_count": rows,
            "progress": { "phase": status, "completed": 1, "total": 9, "message": message, "returnedAttempts": 2 },
            "result": null, "error_message": message, "created_at": "2026-12-01T00:00:00.000Z",
            "started_at": null, "completed_at": null, "updated_at": "2026-12-01T00:00:00.000Z",
        }))
    }

    fn outcomes(counts: &[(&str, &str)]) -> Vec<Row> {
        let counts = counts.iter();
        counts
            .map(|(outcome, count)| row(json!({ "outcome": outcome, "count": count })))
            .collect()
    }

    #[test]
    fn a_job_that_goes_on_is_told_as_it_is_stored() {
        let told = told(job("running", Value::Null, json!(3)), None).unwrap();
        assert_eq!(told["progress"]["completed"], 1);
        assert_eq!(told["progress"]["total"], 9);
        assert_eq!(told["result"], Value::Null);
        assert_eq!(told["errorMessage"], Value::Null);
    }

    #[test]
    fn a_job_that_ended_is_counted_from_its_rows() {
        let all = outcomes(&[("applied", "2"), ("unchanged", "1"), ("failed", "1")]);
        let told = told(job("completed", Value::Null, json!(6)), Some(&all)).unwrap();
        let counts =
            json!({ "applied": 2, "unchanged": 1, "failed": 1, "unconfirmed": 2, "total": 6 });
        assert_eq!(told["result"], counts);
        let progress = json!({ "phase": "completed", "completed": 4, "total": 6, "message": null, "returnedAttempts": 2 });
        assert_eq!(told["progress"], progress);
        // More results than rows are not counted as fewer than none.
        let ended = job("completed", Value::Null, json!(3));
        let counted = super::told(ended, Some(&all)).unwrap();
        assert_eq!(counted["result"]["unconfirmed"], 0);
        let unread = super::told(job("completed", Value::Null, Value::Null), Some(&all));
        assert_eq!(unread, Err(rows::unread()));
    }

    #[test]
    fn a_warning_goes_once_later_results_have_settled_it() {
        let applied: &[(&str, &str)] = &[("applied", "2")];
        for (message, counts, told_as) in [
            (UNCONFIRMED, applied, SETTLED),
            (UNCONFIRMED, &[("applied", "1"), ("failed", "1")], SETTLED),
            (
                UNCONFIRMED,
                &[("applied", "1"), ("unconfirmed", "1")],
                UNCONFIRMED,
            ),
            (STOPPED, applied, SETTLED),
            (STOPPED, &[("applied", "1"), ("failed", "1")], STOPPED),
            (STOPPED, &[], STOPPED),
            ("Cancelled by account.", applied, "Cancelled by account."),
        ] {
            let ended = job("failed", message.into(), json!(2));
            let told = told(ended, Some(&outcomes(counts))).unwrap();
            assert_eq!(told["errorMessage"], told_as, "{message} {counts:?}");
            assert_eq!(told["progress"]["message"], told_as, "{message} {counts:?}");
        }
    }
}
