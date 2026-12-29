//! What was reported and has to be looked at. `reported-content/api/http.ts` with
//! `reported-content/read-model/queries.ts`.

use crate::list::{List, Row, counted, not_found};
use chase_sets_api_mounts::{Answer, Failed, Query, rows};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// Also what an alert nobody knows is answered with.
pub const NOT_FOUND: &str = "Reported content was not found.";

/// Without a report a row only holds an action until its report comes.
const REPORTED: List = List {
    table: "platform_operations_reported_content_queue_pages",
    columns: "CASE WHEN policy_revision IS NULL OR policy_code = 'policy-incomplete' THEN 'critical' \
            ELSE COALESCE(severity, 'critical') END AS severity, \
        policy_revision, \
        CASE WHEN policy_revision IS NULL THEN 'policy-incomplete' ELSE policy_code END AS policy_code, \
        response_started_at::text AS response_started_at, acknowledged_at::text AS acknowledged_at, \
        acknowledge_due_at::text AS acknowledge_due_at, \
        disposition_due_at::text AS disposition_due_at, \
        COALESCE(accountable_role, 'Founder') AS accountable_role, response_open, \
        (response_open AND (policy_revision IS NULL OR policy_code = 'policy-incomplete' \
            OR acknowledge_due_at <= now() OR disposition_due_at <= now())) IS TRUE AS overdue, \
        target_type, target_id, target_owner_account_id, status, report_count, reasons, \
        first_reported_at::text AS first_reported_at, last_reported_at::text AS last_reported_at, \
        auto_unlisted_at::text AS auto_unlisted_at, auto_unlist_report_id, auto_unlist_threshold, \
        last_action, last_action_at::text AS last_action_at, last_action_note, \
        last_action_by_user_id, updated_at::text AS updated_at",
    rows: "report_count > 0",
    order: "CASE WHEN policy_revision IS NULL OR policy_code = 'policy-incomplete' THEN 0 \
            ELSE CASE COALESCE(severity, 'critical') WHEN 'critical' THEN 0 WHEN 'high' THEN 1 \
                ELSE 2 END END, \
        LEAST(acknowledge_due_at, disposition_due_at) ASC NULLS FIRST, target_id ASC",
    filters: &[("status", "status"), ("targetType", "target_type")],
};

/// Open, and grave or late, with nothing done about it since it was reported.
const UNANSWERED: &str = "report_count > 0 AND response_open AND ( \
        COALESCE(severity, 'critical') IN ('critical', 'high') OR policy_revision IS NULL \
        OR policy_code = 'policy-incomplete' OR acknowledge_due_at <= now() \
        OR disposition_due_at <= now()) \
    AND NOT EXISTS (SELECT 1 FROM event_store_events e \
        WHERE e.stream_id = \
                'platform-operations.reported-content-' || target_type || '-' || target_id \
            AND e.event_type = 'platform-operations.reported-content.action-recorded' \
            AND (e.payload->>'recordedAt')::timestamptz \
                >= COALESCE(response_started_at, first_reported_at))";

/// `GET /reported-content`
pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let rows = match query.get("attentionOnly") {
        Some("true") => UNANSWERED,
        _ => REPORTED.rows,
    };
    REPORTED.page(db, query, rows).await
}

/// `GET /reported-content/metrics`
pub async fn metrics(db: &Pool) -> Result<Answer, Failed> {
    let sql = "SELECT count(*) AS total, count(*) FILTER (WHERE status = 'needs-review') AS open, \
            count(*) FILTER (WHERE status = 'auto-unlisted') AS unlisted \
        FROM platform_operations_reported_content_queue_pages WHERE report_count > 0";
    let rows = rows::all(db, sql, &[]).await?;
    let count = |column| counted(rows.first(), column);
    Ok(Answer::ok(json!({
        "total_count": count("total")?,
        "needs_review_count": count("open")?,
        "auto_unlisted_count": count("unlisted")?,
    })))
}

/// `GET /reported-content/{targetType}/{targetId}`
pub async fn detail(db: &Pool, target_type: &str, target_id: &str) -> Result<Answer, Failed> {
    let columns = format!("{}, reports", REPORTED.columns);
    let keys = [("target_type", target_type), ("target_id", target_id)];
    let row = REPORTED.one(db, &columns, &keys).await?;
    let told = row.map(with_reports).transpose()?;
    Ok(told.map_or_else(
        || not_found(NOT_FOUND),
        |told| Answer::ok(Value::Object(told)),
    ))
}

/// What an operator is told of a report. Who sent it is not part of it.
const TOLD: [&str; 5] = [
    "reportId",
    "reporterKind",
    "reason",
    "details",
    "submittedAt",
];

/// The row with its reports as they are told, and how many reporters they are from.
fn with_reports(mut row: Row) -> Result<Row, Failed> {
    let reports = match row.shift_remove("reports") {
        Some(Value::Array(reports)) => reports,
        Some(_) => Vec::new(),
        None => return Err(rows::unread()),
    };
    if reports.iter().any(Value::is_null) {
        return Err(rows::unread());
    }
    let reporters: HashSet<Option<&str>> = reports
        .iter()
        .map(|report| report.get("reporterKey").and_then(Value::as_str))
        .collect();
    let count = reporters.len();
    let told = reports.iter().map(|report| {
        let told = TOLD.into_iter().filter_map(|name| {
            let value = report.get(name)?;
            Some((name.to_owned(), value.clone()))
        });
        Value::Object(told.collect::<Map<_, _>>())
    });
    row.insert("reports".to_owned(), told.collect());
    row.insert("distinct_reporter_count".to_owned(), count.into());
    Ok(row)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(reports: Value) -> Result<Value, Failed> {
        let row = json!({ "target_id": "lst_1", "reports": reports });
        with_reports(row.as_object().unwrap().clone()).map(Value::Object)
    }

    #[test]
    fn a_report_is_told_without_its_reporter() {
        let report = |reporter: &str, id: &str| {
            json!({
                "submittedAt": "2026-12-28T10:00:00.000Z",
                "details": null,
                "reporterKey": reporter,
                "reporterAccountId": reporter,
                "reason": "counterfeit",
                "reporterKind": "account",
                "reportId": id,
            })
        };
        let row = told(json!([
            report("account:acc_1", "r1"),
            report("account:acc_2", "r2"),
            report("account:acc_1", "r3"),
            { "reportId": "r4" },
            {},
        ]));
        let row = row.unwrap();
        assert_eq!(row["distinct_reporter_count"], 3);
        let names: Vec<&String> = row.as_object().unwrap().keys().collect();
        assert_eq!(names, ["target_id", "reports", "distinct_reporter_count"]);
        assert_eq!(
            row["reports"][0].to_string(),
            r#"{"reportId":"r1","reporterKind":"account","reason":"counterfeit","details":null,"submittedAt":"2026-12-28T10:00:00.000Z"}"#
        );
        assert_eq!(row["reports"][3], json!({ "reportId": "r4" }));
        assert_eq!(row["reports"][4], json!({}));
        assert!(!row.to_string().contains("acc_"));
    }

    #[test]
    fn what_is_no_list_of_reports_is_none() {
        for (reports, count) in [(json!([]), 0), (json!({}), 0), (json!(null), 0)] {
            let row = told(reports).unwrap();
            assert_eq!(row["reports"], json!([]));
            assert_eq!(row["distinct_reporter_count"], count);
        }
        assert!(told(json!([null])).is_err());
    }
}
