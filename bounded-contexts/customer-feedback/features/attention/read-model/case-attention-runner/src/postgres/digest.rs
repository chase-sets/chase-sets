//! `customer-feedback.attention-digest` as a leased job.
use super::TextBind;
use crate::{
    DIGEST_REQUESTED,
    digest::{Case, Request, Window, requests},
};
pub use chase_sets_projection_runner::postgres::job::{JobPass, Schedule};
use chase_sets_projection_runner::{
    postgres::{
        Audit, Endpoint, Error, Handler,
        append::{Context, Decided, now},
        job::{Job, run_job_fenced},
    },
    time,
};
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};
use tokio_postgres::Row;

/// The most cases one run reads, the incumbent's own.
const LIMIT: i64 = 500;

/// `listFeedbackAttention` without filters, for the columns a digest uses. A
/// `Date` holds milliseconds, so the due date is cut to them.
pub(crate) const ATTENTION: &str = r#"WITH derived_sla_attention AS (
       SELECT case_id AS "caseId", rating, priority, owner_id AS "ownerId", opened_at AS "openedAt",
              triaged_at AS "triagedAt", due_at AS "dueAt", closed_at AS "closedAt",
              (cases.opened_at + CASE cases.priority
    WHEN 'urgent' THEN interval '60 minutes'
    WHEN 'high' THEN interval '240 minutes'
    WHEN 'normal' THEN interval '1440 minutes'
    ELSE interval '2880 minutes'
  END) AS "triageDueAt"
       FROM customer_feedback_feedback_cases AS cases
       WHERE status <> 'closed'
         AND NOT EXISTS (
           SELECT 1
           FROM customer_feedback_case_attention AS existing
           WHERE existing.case_id = cases.case_id AND existing.state = 'active'
         )
     ), attention_queue AS (
      SELECT attention_id AS "attentionId", case_id AS "caseId", state, reason,
              rule_version AS "ruleVersion", rating, priority, owner_id AS "ownerId",
              opened_at AS "openedAt", triaged_at AS "triagedAt", due_at AS "dueAt",
              triage_due_at AS "triageDueAt", closed_at AS "closedAt",
              delivery_status AS "deliveryStatus", delivery_reference AS "deliveryReference",
              delivery_reported_at AS "deliveryReportedAt"
       FROM customer_feedback_case_attention
       WHERE state = 'active'
       UNION ALL
       SELECT 'sla:' || "caseId", "caseId", 'active', 'sla-breach', 'triage-sla-v1', rating, priority, "ownerId",
              "openedAt", "triagedAt", "dueAt", "triageDueAt", "closedAt", 'pending', NULL, NULL
       FROM derived_sla_attention
       WHERE ((derived_sla_attention."triagedAt" IS NULL AND (derived_sla_attention."openedAt" + CASE derived_sla_attention.priority
    WHEN 'urgent' THEN interval '60 minutes'
    WHEN 'high' THEN interval '240 minutes'
    WHEN 'normal' THEN interval '1440 minutes'
    ELSE interval '2880 minutes'
  END) < $1::timestamptz) OR (derived_sla_attention."dueAt" IS NOT NULL AND derived_sla_attention."dueAt" < $1::timestamptz))
     )
     SELECT attention_queue."attentionId", attention_queue."caseId", attention_queue."ownerId",
            attention_queue.priority, attention_queue.reason,
            (extract(epoch FROM date_trunc('milliseconds', attention_queue."dueAt")) * 1000)::bigint
     FROM attention_queue
     JOIN customer_feedback_feedback_cases AS cases ON cases.case_id = attention_queue."caseId"
     WHERE attention_queue.state = 'active'
     ORDER BY CASE attention_queue.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END DESC,
              COALESCE(attention_queue."dueAt", attention_queue."triageDueAt"), attention_queue."attentionId"
     LIMIT $2"#;

static TEAM: OnceLock<Vec<String>> = OnceLock::new();

/// Who a digest of cases without an owner goes to, once per process and before
/// its first pass. False when it was already set.
pub fn address_team(recipients: Vec<String>) -> bool {
    TEAM.set(recipients).is_ok()
}

/// One leased pass of `customer-feedback.attention-digest`.
pub async fn run_digest(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(
        &AttentionDigest { interval_ms },
        interval_ms,
        target,
        control,
        owner,
    )
    .await
}

/// Public so the host's registry reads its schedule. The interval is also the
/// length of the window a digest covers.
pub struct AttentionDigest {
    interval_ms: i32,
}

impl Job for AttentionDigest {
    const SCHEDULE: Schedule = Schedule {
        name: "customer-feedback.attention-digest",
        target: "customer-feedback",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Request;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Request>, Error> {
        // Without its recipients a digest would be recorded as having none.
        let team = TEAM.get().ok_or(Error::State)?;
        let time::Parsed::Ms(now) = time::parse(&now()?) else {
            return Err(Error::State);
        };
        let window = Window::before(now, self.interval_ms).ok_or(Error::State)?;
        let statement = handler.prepare(ATTENTION).await?;
        let rows = handler
            .query(&statement, &[&TextBind(Some(&window.end)), &LIMIT])
            .await?;
        let cases = rows.iter().map(case).collect::<Result<Vec<_>, _>>()?;
        Ok(requests(&cases, &window, team))
    }

    /// A digest's stream holds its request once it was made, which the incumbent
    /// meets as a concurrency conflict and counts as already requested.
    async fn run(&self, handler: &mut Handler<'_>, request: &Request) -> Result<bool, Error> {
        if !handler.target_stream(&request.stream).await?.is_empty() {
            return Ok(false);
        }
        let event = Decided {
            kind: DIGEST_REQUESTED,
            payload: request.payload.clone(),
        };
        handler
            .append_at(&system(), &request.stream, 0, Some(&request.at), &[event])
            .await?;
        Ok(true)
    }
}

/// The incumbent's `SYSTEM_CONTEXT`.
fn system() -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: "acc_identity_system".into(),
            tenant_id: "tnt_identity".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

fn case(row: &Row) -> Result<Case, Error> {
    let read = || {
        Ok::<_, tokio_postgres::Error>(Case {
            attention: row.try_get(0)?,
            case: row.try_get(1)?,
            owner: row.try_get(2)?,
            priority: row.try_get(3)?,
            reason: row.try_get(4)?,
            due: row.try_get(5)?,
        })
    };
    read().map_err(|_| Error::State)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `feedbackTriageDeadlineSql`, whose source the test below pins.
    fn deadline(opened: &str, priority: &str) -> String {
        format!(
            "({opened} + CASE {priority}
    WHEN 'urgent' THEN interval '60 minutes'
    WHEN 'high' THEN interval '240 minutes'
    WHEN 'normal' THEN interval '1440 minutes'
    ELSE interval '2880 minutes'
  END)"
        )
    }

    #[test]
    fn the_list_is_the_incumbent_s_without_filters() {
        let queries = include_str!("../../../queries.ts").replace("\r\n", "\n");
        let deadline_text = deadline("${columns.openedAt}", "${columns.priority}")
            .replace(
                "60 minutes'\n    WHEN 'high'",
                "${minutes.urgent} minutes'\n    WHEN 'high'",
            )
            .replace("240 minutes", "${minutes.high} minutes")
            .replace("1440 minutes", "${minutes.normal} minutes")
            .replace("2880 minutes", "${minutes.low} minutes");
        assert!(queries.contains(&format!("return `{deadline_text}`;")));
        assert!(queries.contains(
            "return `((${columns.triagedAt} IS NULL AND ${feedbackTriageDeadlineSql(columns)} < ${now}) OR (${columns.dueAt} IS NOT NULL AND ${columns.dueAt} < ${now}))`;"
        ));
        let rule = include_str!("../../../../domain/attention.ts").replace("\r\n", "\n");
        assert!(rule.contains("urgent: 60,\n    high: 240,\n    normal: 1_440,\n    low: 2_880,"));

        let start = queries.find("WITH derived_sla_attention").unwrap();
        let length = queries[start..].find("LIMIT $${values.length}`").unwrap();
        let derived = |column: &str| format!("derived_sla_attention.{column}");
        let (opened, triaged, due) = ("\"openedAt\"", "\"triagedAt\"", "\"dueAt\"");
        let overdue = format!(
            "(({} IS NULL AND {} < $1::timestamptz) OR ({} IS NOT NULL AND {} < $1::timestamptz))",
            derived(triaged),
            deadline(&derived(opened), &derived("priority")),
            derived(due),
            derived(due),
        );
        let list = queries[start..start + length]
            .replace(
                "${feedbackTriageDeadlineSql({ openedAt: \"cases.opened_at\", priority: \"cases.priority\" })}",
                &deadline("cases.opened_at", "cases.priority"),
            )
            .replace(
                "${feedbackOverdueSql(derivedSlaColumns, \"$1::timestamptz\")}",
                &overdue,
            )
            .replace("\n       ${overdueClause}", "")
            .replace("\n       ${ownerClause}", "")
            .replace("\n       ${caseClause}", "");
        let columns = |sql: &str| {
            let from = sql.rfind("     SELECT attention_queue").unwrap();
            let to = sql.find("     FROM attention_queue\n").unwrap();
            (sql[..from].to_owned(), sql[to..].to_owned())
        };
        assert_eq!(columns(ATTENTION), {
            let (before, after) = columns(&list);
            (before, after + "LIMIT $2")
        });
        assert!(queries.contains("Math.min(Math.max(filters.limit ?? 100, 1), 500)"));
        assert_eq!(LIMIT, 500);
    }

    #[test]
    fn the_team_is_addressed_once() {
        assert!(address_team(vec!["usr_a".into()]));
        assert!(!address_team(Vec::new()));
        assert_eq!(TEAM.get().unwrap(), &["usr_a"]);
    }
}
