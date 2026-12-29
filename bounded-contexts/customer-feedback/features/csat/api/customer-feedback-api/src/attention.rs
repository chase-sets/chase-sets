//! `GET /attention`: the cases someone has to look at, and how long they take. `attention/api/route.ts`
//! with `attention/read-model/queries.ts` and the deadlines of `attention/domain/attention.ts`.

use crate::{Binds, Row, counted};
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};

/// `triageSlaMinutes`
const MINUTES: [(&str, i64); 4] = [
    ("urgent", 60),
    ("high", 240),
    ("normal", 1_440),
    ("low", 2_880),
];
const UNDELIVERED: &str = "('failed', 'suppressed', 'retry-exhausted', 'no-recipient')";

/// `parseOptionalTypedIdBoundary` of the case.
fn case(query: &Query) -> Result<Option<&str>, Answer> {
    let Some(case) = query.decoded("caseId").filter(|case| !case.is_empty()) else {
        return Ok(None);
    };
    let case = js::trim(case);
    if case.starts_with("fbcase_") {
        return Ok(Some(case));
    }
    Err(Answer::new(
        StatusCode::BAD_REQUEST,
        json!({ "error": {
            "code": "validation_failed",
            "message": "caseId must start with fbcase_.",
            "details": [{
                "field": "caseId",
                "code": "invalid_id_prefix",
                "message": "Expected an ID starting with fbcase_.",
            }],
        } }),
    ))
}

struct Asked<'a> {
    case: Option<&'a str>,
    owner: Option<&'a str>,
    is_overdue: bool,
    limit: i64,
}

impl<'a> Asked<'a> {
    fn new(query: &'a Query) -> Result<Self, Answer> {
        let case = case(query)?;
        let limit = Page::limit(query, 100.0, 500.0)?;
        Ok(Self {
            case,
            owner: query.decoded("ownerId"),
            is_overdue: query.decoded("overdueOnly") == Some("true"),
            limit,
        })
    }
}

/// `GET /attention`
pub async fn read(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let asked = match Asked::new(query) {
        Ok(asked) => asked,
        Err(refusal) => return Ok(refusal),
    };
    let at = now();
    let items = items(db, &asked, &at).await?;
    let metrics = metrics(db, &at).await?;
    Ok(Answer::ok(json!({ "items": items, "metrics": metrics })))
}

/// The columns a deadline is made of: when a case was opened, its priority, when someone took it up,
/// and when it is due.
struct Columns([&'static str; 4]);

const STORED: Columns = Columns(["opened_at", "priority", "triaged_at", "due_at"]);
const DERIVED: Columns = Columns([
    "derived_sla_attention.\"openedAt\"",
    "derived_sla_attention.priority",
    "derived_sla_attention.\"triagedAt\"",
    "derived_sla_attention.\"dueAt\"",
]);
const QUEUED: Columns = Columns([
    "attention_queue.\"openedAt\"",
    "attention_queue.priority",
    "attention_queue.\"triagedAt\"",
    "attention_queue.\"dueAt\"",
]);

impl Columns {
    /// `feedbackTriageDeadlineSql`
    fn deadline(&self) -> String {
        let [opened, priority, ..] = self.0;
        let [urgent, high, normal, low] = MINUTES.map(|(_, minutes)| minutes);
        format!(
            "({opened} + CASE {priority} WHEN 'urgent' THEN interval '{urgent} minutes' \
             WHEN 'high' THEN interval '{high} minutes' \
             WHEN 'normal' THEN interval '{normal} minutes' ELSE interval '{low} minutes' END)"
        )
    }

    /// `feedbackOverdueSql`, at the moment every statement here has as its first parameter.
    fn overdue(&self) -> String {
        let [_, _, triaged, due] = self.0;
        let deadline = self.deadline();
        format!(
            "(({triaged} IS NULL AND {deadline} < $1::timestamptz) \
             OR ({due} IS NOT NULL AND {due} < $1::timestamptz))"
        )
    }
}

/// `listFeedbackAttention`: what was raised, and every open case that is late without having been.
async fn items(db: &Pool, asked: &Asked<'_>, at: &str) -> Result<Vec<Value>, Failed> {
    let mut binds = Binds::default();
    binds.add(Bind::Text(at));
    let mut only = String::new();
    if asked.is_overdue {
        only += &format!("AND {} ", QUEUED.overdue());
    }
    for (column, wanted) in [("ownerId", asked.owner), ("caseId", asked.case)] {
        if let Some(wanted) = wanted {
            let wanted = binds.add(Bind::Text(wanted));
            only += &format!("AND attention_queue.\"{column}\" = {wanted} ");
        }
    }
    let limit = binds.add(Bind::Whole(asked.limit));
    let (deadline, late) = (STORED.deadline(), DERIVED.overdue());
    let sql = format!(
        "WITH derived_sla_attention AS ( \
            SELECT case_id AS \"caseId\", rating, priority, owner_id AS \"ownerId\", \
                opened_at AS \"openedAt\", triaged_at AS \"triagedAt\", due_at AS \"dueAt\", \
                closed_at AS \"closedAt\", {deadline} AS \"triageDueAt\" \
            FROM customer_feedback_feedback_cases AS cases \
            WHERE status <> 'closed' AND NOT EXISTS ( \
                SELECT 1 FROM customer_feedback_case_attention AS existing \
                WHERE existing.case_id = cases.case_id AND existing.state = 'active') \
        ), attention_queue AS ( \
            SELECT attention_id AS \"attentionId\", case_id AS \"caseId\", state, reason, \
                rule_version AS \"ruleVersion\", rating, priority, owner_id AS \"ownerId\", \
                opened_at AS \"openedAt\", triaged_at AS \"triagedAt\", due_at AS \"dueAt\", \
                triage_due_at AS \"triageDueAt\", closed_at AS \"closedAt\", \
                delivery_status AS \"deliveryStatus\", delivery_reference AS \"deliveryReference\", \
                delivery_reported_at AS \"deliveryReportedAt\" \
            FROM customer_feedback_case_attention WHERE state = 'active' \
            UNION ALL \
            SELECT 'sla:' || \"caseId\", \"caseId\", 'active', 'sla-breach', 'triage-sla-v1', rating, \
                priority, \"ownerId\", \"openedAt\", \"triagedAt\", \"dueAt\", \"triageDueAt\", \
                \"closedAt\", 'pending', NULL, NULL \
            FROM derived_sla_attention WHERE {late} \
        ) \
        SELECT attention_queue.*, cases.follow_up_delivery_status AS \"followUpDeliveryStatus\", \
            cases.follow_up_channel AS \"followUpChannel\" \
        FROM attention_queue \
        JOIN customer_feedback_feedback_cases AS cases \
            ON cases.case_id = attention_queue.\"caseId\" \
        WHERE attention_queue.state = 'active' {only}\
        ORDER BY CASE attention_queue.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 \
            WHEN 'normal' THEN 2 ELSE 1 END DESC, \
            COALESCE(attention_queue.\"dueAt\", attention_queue.\"triageDueAt\"), \
            attention_queue.\"attentionId\" \
        LIMIT {limit}"
    );
    let rows = rows::all(db, &sql, &binds.0).await?;
    let at = stamp(&at.into())?.ok_or_else(rows::unread)?;
    let told = rows.into_iter().map(|mut row| {
        let deadlines = deadlines(&row, at)?;
        row.insert("sla".to_owned(), deadlines);
        Ok(Value::Object(row))
    });
    told.collect()
}

/// The milliseconds of a time as it is told, which can be none.
fn stamp(value: &Value) -> Result<Option<i64>, Failed> {
    match value.as_str().map(time::parse) {
        None if value.is_null() => Ok(None),
        Some(Parsed::Ms(ms)) => Ok(Some(ms)),
        _ => Err(rows::unread()),
    }
}

/// `feedbackCaseSlaState`
fn deadlines(row: &Row, now: i64) -> Result<Value, Failed> {
    let time = |column: &str| stamp(row.get(column).ok_or_else(rows::unread)?);
    let opened = time("openedAt")?.ok_or_else(rows::unread)?;
    let (triaged, due) = (time("triagedAt")?, time("dueAt")?);
    let priority = row.get("priority").and_then(Value::as_str);
    let mut known = MINUTES.iter();
    let minutes = known.find(|(name, _)| Some(*name) == priority);
    let (_, minutes) = minutes.ok_or_else(rows::unread)?;
    let triage_due = opened + minutes * 60_000;
    let until = due.or(triaged.is_none().then_some(triage_due));
    let breach = if time("closedAt")?.is_some() {
        None
    } else if triaged.is_none() && now > triage_due {
        Some("triage")
    } else {
        due.filter(|due| now > *due).map(|_| "due")
    };
    Ok(json!({
        "triageDueAt": time::iso(triage_due),
        "effectiveDueAt": until.and_then(time::iso),
        "timeToTriageMs": triaged.map(|triaged| (triaged - opened).max(0)),
        "breach": breach,
        "overdue": breach.is_some(),
    }))
}

/// `readMetrics`
async fn metrics(db: &Pool, at: &str) -> Result<Value, Failed> {
    let (deadline, late) = (STORED.deadline(), STORED.overdue());
    let sql = format!(
        "WITH attention_metrics AS ( \
            SELECT COUNT(*) FILTER (WHERE state = 'active')::text AS active_count, \
                COUNT(*) FILTER (WHERE state = 'active' AND {late})::text AS overdue_count, \
                MAX(EXTRACT(EPOCH FROM ($1::timestamptz - CASE \
                    WHEN due_at < $1::timestamptz THEN due_at \
                    WHEN triaged_at IS NULL AND {deadline} < $1::timestamptz THEN {deadline} \
                END)) * 1000) FILTER (WHERE state = 'active' AND {late}) AS oldest_overdue_ms, \
                COUNT(*) FILTER (WHERE delivery_status = 'sent') AS delivered, \
                COUNT(*) FILTER (WHERE delivery_status IN {UNDELIVERED}) AS undelivered \
            FROM customer_feedback_case_attention \
        ), case_metrics AS ( \
            SELECT percentile_cont(0.5) WITHIN GROUP \
                    (ORDER BY EXTRACT(EPOCH FROM (triaged_at - opened_at)) * 1000) \
                    FILTER (WHERE triaged_at IS NOT NULL) AS median_triage_ms, \
                percentile_cont(0.5) WITHIN GROUP \
                    (ORDER BY EXTRACT(EPOCH FROM (closed_at - opened_at)) * 1000) \
                    FILTER (WHERE closed_at IS NOT NULL) AS median_close_ms, \
                COUNT(*) FILTER (WHERE follow_up_delivery_status = 'sent') AS delivered, \
                COUNT(*) FILTER (WHERE follow_up_delivery_status IN {UNDELIVERED}) AS undelivered \
            FROM customer_feedback_feedback_cases \
        ), digest_metrics AS ( \
            SELECT COUNT(*) FILTER (WHERE status = 'pending')::text AS digest_pending, \
                COUNT(*) FILTER (WHERE status IN {UNDELIVERED})::text AS digest_failures, \
                MAX(window_end)::text AS latest_digest_at \
            FROM customer_feedback_attention_digest_runs \
        ) \
        SELECT active_count, overdue_count, oldest_overdue_ms::text AS oldest_overdue_ms, \
            median_triage_ms, median_close_ms, \
            (attention_metrics.delivered + case_metrics.delivered)::text AS delivery_successes, \
            (attention_metrics.undelivered + case_metrics.undelivered)::text AS delivery_failures, \
            digest_pending, digest_failures, latest_digest_at \
        FROM attention_metrics CROSS JOIN case_metrics CROSS JOIN digest_metrics"
    );
    let rows = rows::all(db, &sql, &[Bind::Text(at)]).await?;
    let row = rows.first().ok_or_else(rows::unread)?;
    Ok(json!({
        "activeCount": counted(row, "active_count")?,
        "overdueCount": counted(row, "overdue_count")?,
        "medianTimeToTriageMs": row.get("median_triage_ms"),
        "medianTimeToCloseMs": row.get("median_close_ms"),
        // The driver of the TypeScript gives a numeric as its text.
        "oldestOverdueMs": row.get("oldest_overdue_ms"),
        "deliverySuccesses": counted(row, "delivery_successes")?,
        "deliveryFailures": counted(row, "delivery_failures")?,
        "digestPending": counted(row, "digest_pending")?,
        "digestFailures": counted(row, "digest_failures")?,
        "latestDigestAt": row.get("latest_digest_at"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_798_452_000_000; // 2026-12-28T10:00:00.000Z

    fn row(priority: &str, triaged: Option<&str>, due: Option<&str>, closed: Option<&str>) -> Row {
        let row = json!({
            "priority": priority,
            "openedAt": "2026-12-28T09:00:00.000Z",
            "triagedAt": triaged,
            "dueAt": due,
            "closedAt": closed,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_case_is_late_after_its_deadline_and_not_at_it() {
        const TAKEN: Option<&str> = Some("2026-12-28T09:30:00.250Z");
        const DUE: Option<&str> = Some("2026-12-28T10:00:00.000Z");
        let told = |row: Row, now: i64| {
            let told = deadlines(&row, now).unwrap();
            let text = |name: &str| told[name].as_str().map(|text| text[11..16].to_owned());
            assert_eq!(told["overdue"], !told["breach"].is_null());
            let breach = told["breach"].as_str().map(str::to_owned);
            let taken = told["timeToTriageMs"].as_i64();
            [
                text("triageDueAt"),
                text("effectiveDueAt"),
                breach,
                taken.map(|ms| ms.to_string()),
            ]
        };
        for (row, now, wanted) in [
            (
                row("urgent", None, None, None),
                NOW,
                [Some("10:00"), Some("10:00"), None, None],
            ),
            (
                row("urgent", None, None, None),
                NOW + 1,
                [Some("10:00"), Some("10:00"), Some("triage"), None],
            ),
            (
                row("urgent", None, DUE, None),
                NOW + 1,
                [Some("10:00"), Some("10:00"), Some("triage"), None],
            ),
            (
                row("high", None, DUE, None),
                NOW + 1,
                [Some("13:00"), Some("10:00"), Some("due"), None],
            ),
            (
                row("normal", TAKEN, None, None),
                NOW * 2,
                [Some("09:00"), None, None, Some("1800250")],
            ),
            (
                row("low", TAKEN, DUE, None),
                NOW,
                [Some("09:00"), Some("10:00"), None, Some("1800250")],
            ),
            (
                row("low", Some("2026-12-28T08:00:00.000Z"), DUE, None),
                NOW + 1,
                [Some("09:00"), Some("10:00"), Some("due"), Some("0")],
            ),
            (
                row("urgent", None, DUE, DUE),
                NOW + 1,
                [Some("10:00"), Some("10:00"), None, None],
            ),
        ] {
            let wanted = wanted.map(|text| text.map(str::to_owned));
            assert_eq!(told(row.clone(), now), wanted, "{row:?} {now}");
        }
        assert!(deadlines(&row("none", None, None, None), NOW).is_err());
    }

    #[test]
    fn a_case_is_asked_for_by_its_own_kind_of_identity() {
        for (query, case) in [
            ("", Ok(None)),
            ("caseId=", Ok(None)),
            ("caseId=%20fbcase_1%20", Ok(Some("fbcase_1"))),
            ("caseId=fbcase_", Ok(Some("fbcase_"))),
            ("caseId=%20", Err("validation_failed")),
            ("caseId=csi_1&limit=ten", Err("validation_failed")),
            ("limit=ten", Err("invalid_query")),
        ] {
            let query = Query::parse(Some(query));
            let told = Asked::new(&query);
            let told = told.as_ref().map(|asked| asked.case);
            let code = told.map_err(|answer| answer.body["error"]["code"].as_str().unwrap());
            assert_eq!(code, case, "{query:?}");
        }
        let query = Query::parse(Some("ownerId=&overdueOnly=TRUE&limit=1e9"));
        let asked = Asked::new(&query).unwrap();
        assert_eq!(
            (asked.owner, asked.is_overdue, asked.limit),
            (Some(""), false, 500)
        );
    }
}
