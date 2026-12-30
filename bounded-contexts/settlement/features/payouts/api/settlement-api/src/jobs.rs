//! `POST /payouts/reconciliation/run`: `enqueuePayoutReconciliationJob` of `payout-reconciliation-jobs.ts`, with the
//! `enqueue` of both durable job stores. It only adds a job. Its worker is what asks the provider about a payout.

use crate::{Stop, one, operations, operator::Operator};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_event_store::{DbError, Param, Session, Type, column, create_id, now};
use chase_sets_platform_runtime::{DURABLE_JOB_STORE_SOURCE, durable_job_event_notice};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

const KIND: &str = "payout-reconciliation";
const QUEUED: &str = "Payout reconciliation queued.";
const USUAL: f64 = 100.0;
const MOST: f64 = 500.0;

const ADD: &str = concat!(
    "INSERT INTO settlement_payout_reconciliation_jobs \
        (job_id, job_kind, status, payload, progress, event_context, created_at, updated_at) \
    VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now()) RETURNING ",
    job!()
);

const SAY: &str = "INSERT INTO settlement_payout_reconciliation_job_events \
        (job_id, sequence, event_name, snapshot, created_at) \
    SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now() \
    FROM settlement_payout_reconciliation_job_events WHERE job_id = $1 \
    RETURNING sequence";

const NOTIFY: &str = "SELECT pg_notify('durable_job_events', $1)";

/// Each payout is a piece of work of its own.
const UNITS: &str = "INSERT INTO settlement_payout_reconciliation_work_units \
        (job_id, unit_id, unit_kind, state, payload, created_at, updated_at) \
    SELECT $1, unit_id, unit_kind, 'queued', payload, now(), now() \
    FROM jsonb_to_recordset($2::jsonb) AS unit(unit_id text, unit_kind text, payload jsonb) \
    ON CONFLICT (job_id, unit_id) DO NOTHING";

/// How many payouts a run may look at. None where the TypeScript fails on the body or the database on the limit.
pub fn limit(body: &Value) -> Option<i64> {
    let asked = match body.get("limit") {
        _ if body.is_null() => return None,
        None | Some(Value::Null) => USUAL,
        Some(asked) => coerce::number(asked)?,
    };
    // What is no number stays none, and has a fraction that is none either.
    let limit = asked.clamp(1.0, MOST);
    (limit.fract() == 0.0).then_some(limit as i64)
}

fn units(payouts: &[Value]) -> Value {
    let units = payouts.iter().map(|payout| {
        json!({
            "unit_id": payout["payout_id"],
            "unit_kind": KIND,
            "payload": {
                "payoutId": payout["payout_id"],
                "providerPayoutReference": payout["provider_payout_reference"],
            },
        })
    });
    units.collect()
}

impl Operator {
    /// The payouts of the operator's own account that are not finished, to be looked at by the workers.
    pub async fn run(&self, limit: i64) -> Result<Answer, Stop> {
        let account = self.account.as_str();
        let mut session = self.db.session().await?;
        let payouts = operations::due(&mut session, account, limit).await?;
        let progress = json!({
            "phase": "queued",
            "completed": 0,
            "total": payouts.len(),
            "message": QUEUED,
        });
        let payload = json!({ "accountId": account, "limit": limit });
        let id = create_id("job");
        let texts = [&payload, &progress, &self.context].map(js::stringify);
        session.begin().await?;
        let job = add(&mut session, &id, &texts).await?;
        session.commit().await?;
        // Added on their own, as in the TypeScript: a worker that finds a job without them looks for its payouts itself.
        if !payouts.is_empty() {
            let units = js::stringify(&units(&payouts));
            let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&units, Type::TEXT)];
            session.execute(UNITS, &of).await?;
        }
        Ok(Answer::new(StatusCode::ACCEPTED, job))
    }
}

/// Adds a job and says so to whoever follows it. It answers the job as its caller sees it.
async fn add(
    session: &mut Session,
    id: &str,
    [payload, progress, context]: &[String; 3],
) -> Result<Value, Failed> {
    let of: [Param<'_>; 5] = [
        (&id, Type::TEXT),
        (&KIND, Type::TEXT),
        (payload, Type::TEXT),
        (progress, Type::TEXT),
        (context, Type::TEXT),
    ];
    let job = one(session, ADD, &of).await?.ok_or(DbError::Column)?;
    let text = js::stringify(&job);
    let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&text, Type::TEXT)];
    let said = session.query(SAY, &of).await?;
    let sequence: i32 = column(said.first().ok_or(DbError::Column)?, 0)?;
    let notice = durable_job_event_notice(DURABLE_JOB_STORE_SOURCE, id, sequence, &now());
    let notice = notice.ok_or(DbError::Column)?;
    session.query(NOTIFY, &[(&notice, Type::TEXT)]).await?;
    Ok(job)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_is_whole_and_within_what_a_run_takes() {
        for (body, told) in [
            (json!({}), Some(100)),
            (json!([]), Some(100)),
            (json!("x"), Some(100)),
            (json!({ "limit": null }), Some(100)),
            (json!({ "limit": 0 }), Some(1)),
            (json!({ "limit": -5 }), Some(1)),
            (json!({ "limit": 0.5 }), Some(1)),
            (json!({ "limit": "" }), Some(1)),
            (json!({ "limit": " 0x10 " }), Some(16)),
            (json!({ "limit": [7] }), Some(7)),
            (json!({ "limit": 500.5 }), Some(500)),
            (json!({ "limit": "Infinity" }), Some(500)),
            (json!({ "limit": 2.5 }), None),
            (json!({ "limit": "ten" }), None),
            (json!({ "limit": {} }), None),
            (json!({ "limit": { "toString": 1 } }), None),
            (Value::Null, None),
        ] {
            assert_eq!(limit(&body), told, "{body}");
        }
    }

    #[test]
    fn each_payout_is_a_piece_of_work() {
        let payouts = [
            json!({ "payout_id": "pay_1", "provider_payout_reference": "po_1", "status": "failed" }),
            json!({ "payout_id": "pay_2", "provider_payout_reference": null }),
        ];
        let unit = |id: &str, reference: Value| {
            json!({
                "unit_id": id,
                "unit_kind": "payout-reconciliation",
                "payload": { "payoutId": id, "providerPayoutReference": reference },
            })
        };
        let told = json!([unit("pay_1", json!("po_1")), unit("pay_2", Value::Null)]);
        assert_eq!(units(&payouts), told);
    }
}
