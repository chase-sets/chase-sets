//! Whether bulk prices are on, and where one upload stands: the reads of
//! `bulk-reprice-ingestion/api/route.ts` and `getJob` of its `runtime.ts`.

use crate::{Row, counted, policy, refused, snapshot, text};
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::{Value, json};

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

const JOB: &str = "SELECT job_id, job_kind, status, payload->'rowCount' AS row_count, progress, result, error_message, \
        created_at, started_at, completed_at, updated_at \
    FROM pricing_bulk_reprice_jobs WHERE job_id = $1 AND payload->>'accountId' = $2";

const OUTCOMES: &str = "SELECT outcome, COUNT(*)::text AS count FROM pricing_bulk_reprice_rows \
    WHERE job_id = $1 GROUP BY outcome";

/// While bulk prices are off, none of their addresses is there, whoever asks.
async fn missing(db: &Pool) -> Result<Option<Answer>, Failed> {
    let on = policy::bulk_prices_are_on(db, &now()).await?;
    Ok((!on).then(|| refused(StatusCode::NOT_FOUND, "not_found")))
}

fn signed_out() -> Answer {
    let status = StatusCode::UNAUTHORIZED;
    Answer::error(status, "authentication_required", SIGNED_OUT)
}

/// `GET /account/bulk-reprice`
pub async fn is_on(db: &Pool, caller: Option<&Caller>) -> Result<Answer, Failed> {
    if let Some(missing) = missing(db).await? {
        return Ok(missing);
    }
    Ok(match caller {
        Some(_) => Answer::ok(json!({ "enabled": true })),
        None => signed_out(),
    })
}

/// `GET /account/bulk-reprice/jobs/{jobId}`
pub async fn job(db: &Pool, caller: Option<&Caller>, id: &str) -> Result<Answer, Failed> {
    if let Some(missing) = missing(db).await? {
        return Ok(missing);
    }
    let Some(caller) = caller else {
        return Ok(signed_out());
    };
    if !caller.may("listings.manage") {
        let status = StatusCode::FORBIDDEN;
        return Ok(Answer::error(status, "authorization_forbidden", FORBIDDEN));
    }
    let of = [Bind::Text(id), Bind::Text(&caller.account_id)];
    let Some(job) = rows::all(db, JOB, &of).await?.pop() else {
        return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND));
    };
    let outcomes = if is_ended(text(&job, "status")?) {
        Some(rows::all(db, OUTCOMES, &[Bind::Text(id)]).await?)
    } else {
        None
    };
    told(job, outcomes.as_deref()).map(Answer::ok)
}

fn is_ended(status: &str) -> bool {
    ["completed", "failed"].contains(&status)
}

/// `toBulkRepriceJobStatus` of `withRowCounts`: the counts and the message of a job that has ended
/// follow its rows, so they include a result that came after its end.
fn told(mut job: Row, outcomes: Option<&[Row]>) -> Result<Value, Failed> {
    if let Some(outcomes) = outcomes {
        let of = |outcome: &str| {
            let row = outcomes.iter().find(|row| row["outcome"] == outcome);
            row.map_or(Ok(0), |row| counted(row, "count"))
        };
        let [applied, unchanged, failed] = [of("applied")?, of("unchanged")?, of("failed")?];
        let total = counted(&job, "row_count")?;
        let settled = applied + unchanged + failed;
        let unconfirmed = (total - settled).max(0);
        let message = |stored: &Value| {
            let is_settled =
                unconfirmed == 0 && (stored == UNCONFIRMED || stored == STOPPED && failed == 0);
            if is_settled {
                Value::from(SETTLED)
            } else {
                stored.clone()
            }
        };
        let progress = job.get_mut("progress").and_then(Value::as_object_mut);
        let progress = progress.ok_or_else(rows::unread)?;
        let told = progress.get("message").map(message);
        progress.insert("completed".into(), settled.into());
        progress.insert("total".into(), total.into());
        if let Some(told) = told {
            progress.insert("message".into(), told);
        }
        let error = message(&job["error_message"]);
        job.insert("error_message".into(), error);
        let result = json!({
            "applied": applied,
            "unchanged": unchanged,
            "failed": failed,
            "unconfirmed": unconfirmed,
            "total": total,
        });
        job.insert("result".into(), result);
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
