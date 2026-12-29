//! The accounts whose activity stands out. `risk-alerts/api/http.ts` with `risk-alerts/read-model/queries.ts`.

use crate::list::{List, counted, not_found};
use chase_sets_api_mounts::{Answer, Failed, Query, rows};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

pub const NOT_FOUND: &str =
    "This alert isn't in the queue any more. Go back to Risk Alerts and open it from the list.";

const ALERTS: List = List {
    table: "platform_operations_risk_alert_queue_pages",
    columns: "alert_id, account_id, alert_kind, status, severity, manual_payout_review_candidate, \
        evidence, threshold, first_triggered_at::text AS first_triggered_at, \
        last_triggered_at::text AS last_triggered_at, last_action, \
        last_action_at::text AS last_action_at, last_action_note, last_action_by_user_id, \
        updated_at::text AS updated_at",
    rows: "TRUE",
    order: "CASE WHEN status = 'needs-review' THEN 0 ELSE 1 END, \
        CASE WHEN severity = 'high' THEN 0 ELSE 1 END, last_triggered_at DESC, alert_id ASC",
    filters: &[("status", "status"), ("alertKind", "alert_kind")],
};

/// `GET /risk-alerts`
pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    ALERTS.page(db, query, ALERTS.rows).await
}

/// `GET /risk-alerts/{alertId}`
pub async fn detail(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let alert = ALERTS.one(db, ALERTS.columns, &[("alert_id", id)]).await?;
    let told = alert.map(|alert| Answer::ok(Value::Object(alert)));
    Ok(told.unwrap_or_else(|| not_found(NOT_FOUND)))
}

/// `GET /risk-alerts/metrics`
pub async fn metrics(db: &Pool) -> Result<Answer, Failed> {
    let sql = "SELECT count(*) AS total, count(*) FILTER (WHERE status = 'needs-review') AS open, \
            count(*) FILTER (WHERE manual_payout_review_candidate) AS candidates \
        FROM platform_operations_risk_alert_queue_pages";
    let rows = rows::all(db, sql, &[]).await?;
    let count = |column| counted(rows.first(), column);
    Ok(Answer::ok(json!({
        "total_count": count("total")?,
        "needs_review_count": count("open")?,
        "manual_payout_review_candidate_count": count("candidates")?,
    })))
}
