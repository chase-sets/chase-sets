//! What a policy would do before it is in force: `repricing-engine/api/dry-run-route.ts` and what it
//! asks of `dry-run.ts`.

use crate::{
    Row, activity,
    authored::{self, Refused},
    health, invalid,
    jobs::{Job, Queue, uuid},
    limit,
    maker::Maker,
    refused,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type};
use chase_sets_pricing_repricing_round_planner::sha256;
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Value, json};

pub const REFUSED: &str = "Invalid policy command.";

const OUTCOMES: [&str; 4] = ["changed", "skipped", "pause-requested", "notify-only"];

/// What a run is told by, but for its status.
macro_rules! told {
    ($status:literal) => {
        concat!(
            "run.dry_run_id AS \"dryRunId\", run.body, run.body_hash AS \"bodyHash\", ",
            "run.replacing_policy_id AS \"replacingPolicyId\", ",
            $status,
            ", run.requested_at::text AS \"requestedAt\", run.completed_at::text AS \"completedAt\", ",
            "run.consumed_at::text AS \"consumedAt\", run.summary, run.health, run.cursor, ",
            "run.updated_at::text AS \"updatedAt\"",
        )
    };
}

/// A run whose job has failed is told as failed, whatever its own row says.
const RUNS: &str = concat!(
    "SELECT ",
    told!("CASE WHEN job.status = 'failed' THEN job.status ELSE run.status END AS status"),
    " FROM pricing_repricing_dry_runs AS run JOIN pricing_repricing_dry_run_jobs AS job ",
    "ON job.job_id = run.dry_run_id AND job.payload->>'sellerAccountId' = run.seller_account_id ",
    "WHERE run.seller_account_id = $1",
);

const OWNED: &str = "SELECT policy_id FROM pricing_repricing_policies \
    WHERE seller_account_id = $1 AND policy_id = $2";

const ADD: &str = concat!(
    "INSERT INTO pricing_repricing_dry_runs AS run ",
    "(dry_run_id, seller_account_id, replacing_policy_id, body, body_hash, status, requested_at, updated_at) ",
    "VALUES ($1, $2, $3, $4::jsonb, $5, 'queued', clock_timestamp(), clock_timestamp()) RETURNING ",
    told!("run.status"),
);

const QUEUE: Queue = Queue {
    jobs: "pricing_repricing_dry_run_jobs",
    events: "pricing_repricing_dry_run_job_events",
};
/// Which workers take a run, and what its caller knows its job as.
const KIND: &str = "repricing-dry-run";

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

/// `POST /account/repricing-policies/dry-runs`
pub async fn request(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let given = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some(given) = given.filter(|given| !given.is_null()) else {
        return Ok(invalid());
    };
    let replacing = match given.get("replacingPolicyId") {
        None => None,
        Some(Value::String(policy)) => Some(policy.as_str()),
        Some(_) => return Ok(invalid()),
    };
    let kept = match authored::kept(&given) {
        Ok(kept) => kept,
        Err(refused) => return Ok(unkept(refused)),
    };
    match ask(&mut db.session().await?, maker, &kept, replacing).await {
        Ok(run) => Ok(run.map_or_else(missing, |run| Answer::new(StatusCode::ACCEPTED, run))),
        // A text that no column can hold.
        Err(DbError::Refused(code)) if code.starts_with("22") => Ok(invalid()),
        Err(error) => Err(error.into()),
    }
}

/// What is wrong with a body no policy keeps.
pub fn unkept(refused: Refused) -> Answer {
    let Refused::Told(message) = refused else {
        return invalid();
    };
    let error = json!({
        "code": "validation_failed",
        "message": REFUSED,
        "details": [{ "message": message }],
    });
    Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
}

/// Has the workers run a body that can be kept, and tells the run: `enqueueDryRun`. None when the
/// policy it would take the place of is not the seller's.
pub async fn ask(
    session: &mut Session,
    maker: &Maker,
    kept: &Value,
    replacing: Option<&str>,
) -> Result<Option<Value>, DbError> {
    let account = maker.account();
    session.begin().await?;
    if let Some(policy) = replacing {
        let of: [Param<'_>; 2] = [(&account, Type::TEXT), (&policy, Type::TEXT)];
        if session.query(OWNED, &of).await?.is_empty() {
            session.rollback().await?;
            return Ok(None);
        }
    }
    let id = format!("{KIND}:{}", uuid());
    let hash = sha256(&health::body(kept.as_object().ok_or(DbError::Column)?));
    let text = js::stringify(kept);
    let of: [Param<'_>; 5] = [
        (&id, Type::TEXT),
        (&account, Type::TEXT),
        (&replacing, Type::TEXT),
        (&text, Type::TEXT),
        (&hash, Type::TEXT),
    ];
    let added = session.query(ADD, &of).await?;
    let told: Row = node_row(added.first().ok_or(DbError::Column)?).map_err(|_| DbError::Column)?;
    let job = Job {
        id: &id,
        kind: KIND,
        shown: KIND,
        payload: &json!({ "dryRunId": id, "sellerAccountId": account }),
        progress: &json!({ "phase": "queued" }),
        context: &maker.json(),
    };
    QUEUE.add(session, job).await?;
    session.commit().await?;
    Ok(Some(told.into()))
}

pub fn missing() -> Answer {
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
