//! How far what was sold and what was booked are apart, month by month.
//! `insights-dashboards/api/ops-http.ts` with `listGmvReconciliationRuns`.

use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::json;

/// `GET /insights/ops/reconciliation-runs`
pub async fn runs(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let limit = match Page::limit(query, 24.0, 100.0) {
        Ok(limit) => limit,
        Err(refusal) => return Ok(refusal),
    };
    let sql = "SELECT reconciliation_run_id AS \"reconciliationRunId\", year_month AS \"yearMonth\", \
            tape_gmv_amount::text AS \"tapeGmvAmount\", \
            ledger_sale_amount::text AS \"ledgerSaleAmount\", delta_amount::text AS \"deltaAmount\", \
            delta_ratio::text AS \"deltaRatio\", status, started_at AS \"startedAt\", \
            completed_at AS \"completedAt\" \
        FROM platform_operations_gmv_reconciliation_runs \
        ORDER BY year_month DESC, completed_at DESC LIMIT $1";
    let runs = rows::all(db, sql, &[Bind::Whole(limit)]).await?;
    let count = runs.len();
    Ok(Answer::ok(json!({ "items": runs, "count": count })))
}
