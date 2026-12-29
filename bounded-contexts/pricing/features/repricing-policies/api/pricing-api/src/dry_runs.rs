//! What a policy would do before it is in force: the reads of `repricing-engine/api/dry-run-route.ts`
//! and `dry-run.ts`.

use crate::{activity, invalid, limit, refused};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::Value;

const OUTCOMES: [&str; 4] = ["changed", "skipped", "pause-requested", "notify-only"];

/// A run whose job has failed is told as failed, whatever its own row says.
const RUNS: &str = "SELECT run.dry_run_id AS \"dryRunId\", run.body, run.body_hash AS \"bodyHash\", \
        run.replacing_policy_id AS \"replacingPolicyId\", \
        CASE WHEN job.status = 'failed' THEN job.status ELSE run.status END AS status, \
        run.requested_at::text AS \"requestedAt\", run.completed_at::text AS \"completedAt\", \
        run.consumed_at::text AS \"consumedAt\", run.summary, run.health, run.cursor, \
        run.updated_at::text AS \"updatedAt\" \
    FROM pricing_repricing_dry_runs AS run \
    JOIN pricing_repricing_dry_run_jobs AS job \
        ON job.job_id = run.dry_run_id AND job.payload->>'sellerAccountId' = run.seller_account_id \
    WHERE run.seller_account_id = $1";

const TRACES: &str = "SELECT item.trace FROM pricing_repricing_dry_run_traces AS item \
    WHERE item.seller_account_id = $1 AND item.dry_run_id = $2 \
        AND ($3::text = '' OR item.outcome = $3) AND item.listing_id > $4 \
    ORDER BY item.listing_id LIMIT $5";

/// `parseLimit`
fn asked(query: &Query, usual: i64) -> Option<i64> {
    match query.get("limit") {
        Some(text) => limit(text, 100),
        None => Some(usual),
    }
}

/// `GET /account/repricing-policies/dry-runs`
pub async fn all(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let Some(limit) = asked(query, 25) else {
        return Ok(invalid());
    };
    let sql = format!("{RUNS} ORDER BY run.requested_at DESC, run.dry_run_id DESC LIMIT $2");
    let runs = rows::all(db, &sql, &[Bind::Text(account), Bind::Whole(limit)]).await?;
    Ok(Answer::ok(runs.into_iter().map(Value::Object).collect()))
}

/// `getDryRun`
pub async fn found(db: &Pool, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    let sql = format!("{RUNS} AND run.dry_run_id = $2");
    let run = rows::all(db, &sql, &[Bind::Text(account), Bind::Text(id)]).await?;
    Ok(run.into_iter().next().map(Value::Object))
}

/// `GET /account/repricing-policies/dry-runs/{dryRunId}`
pub async fn one(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let run = found(db, account, id).await?;
    Ok(run.map_or_else(missing, Answer::ok))
}

fn missing() -> Answer {
    refused(StatusCode::NOT_FOUND, "not_found")
}

/// `GET /account/repricing-policies/dry-runs/{dryRunId}/traces`: what the run made of each listing.
pub async fn traces(db: &Pool, account: &str, id: &str, query: &Query) -> Result<Answer, Failed> {
    if found(db, account, id).await?.is_none() {
        return Ok(missing());
    }
    let outcome = query.get("outcome");
    let is_known = outcome.is_none_or(|outcome| OUTCOMES.contains(&outcome));
    let Some(limit) = asked(query, 100).filter(|_| is_known) else {
        return Ok(invalid());
    };
    let of = [
        Bind::Text(account),
        Bind::Text(id),
        Bind::Text(outcome.unwrap_or_default()),
        // Every id comes after nothing.
        Bind::Text(query.get("after").unwrap_or_default()),
        Bind::Whole(limit),
    ];
    let traces = rows::all(db, TRACES, &of)
        .await?
        .into_iter()
        .map(|mut row| {
            let mut trace = row.remove("trace").ok_or_else(rows::unread)?;
            activity::add_benefit(trace.as_object_mut().ok_or_else(rows::unread)?)?;
            Ok(trace)
        });
    let traces: Result<Vec<Value>, Failed> = traces.collect();
    traces.map(|traces| Answer::ok(traces.into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_is_one_to_a_hundred() {
        let asked = |query: &str| asked(&Query::parse(Some(query)), 25);
        for (query, told) in [
            ("", Some(25)),
            ("after=x", Some(25)),
            ("limit=1", Some(1)),
            ("limit=100", Some(100)),
            ("limit=101", None),
            ("limit=0", None),
            ("limit=01", None),
            ("limit=%2B1", None),
            ("limit=-1", None),
            ("limit=1.0", None),
            ("limit=1e1", None),
            ("limit=", None),
            ("limit", None),
            ("limit=99999999999999999999", None),
        ] {
            assert_eq!(asked(query), told, "{query}");
        }
    }
}
