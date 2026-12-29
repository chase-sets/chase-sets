//! `platform-operations.support-request-deadline-sweep` as a leased job.
use super::{TextBind, stopped};
use crate::deadlines::{Step, decide, hours, reached};
pub use chase_sets_projection_runner::postgres::job::{JobPass, Schedule};
use chase_sets_projection_runner::{
    postgres::{
        Endpoint, Error, Handler,
        append::now,
        job::{Job, Write, run_job_fenced},
    },
    time,
};
use std::num::NonZeroU32;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;

/// The most cases a list serves in one pass, the worker's own.
const LIMIT: i64 = 100;

/// `listSupportRequestsPastSellerResponseDeadline`.
pub(crate) const SILENT: &str =
    "SELECT support_request_id, flow_type, opened_at::text AS opened_at,
            seller_response_due_at::text AS seller_response_due_at
     FROM support_request_pages
     WHERE status = 'waiting-on-seller'
       AND seller_response_due_at IS NOT NULL
       AND seller_response_due_at <= $1::timestamptz
     ORDER BY seller_response_due_at ASC, support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsNeedingResponseReminder`.
pub(crate) const RESPONSE: &str =
    "SELECT support_request_id, flow_type, opened_at::text AS opened_at,
            seller_response_due_at::text AS seller_response_due_at
     FROM support_request_pages
     WHERE status = 'waiting-on-seller'
       AND seller_response_reminder_sent_at IS NULL
       AND seller_response_due_at IS NOT NULL
       AND seller_response_due_at > $1::timestamptz
     ORDER BY seller_response_due_at ASC, support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsNeedingReviewReminder`.
pub(crate) const REVIEW: &str =
    "SELECT support_request_id, flow_type, opened_at::text AS opened_at,
            support_review_due_at::text AS support_review_due_at
     FROM support_request_pages
     WHERE status = 'ready-for-support'
       AND support_review_reminder_sent_at IS NULL
       AND support_review_due_at IS NOT NULL
       AND support_review_due_at > $1::timestamptz
     ORDER BY support_review_due_at ASC, support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsOverdueForEscalation`.
pub(crate) const OVERDUE: &str = "SELECT support_request_id
     FROM support_request_pages
     WHERE status NOT IN ('waiting-on-seller', 'ready-for-support', 'resolved', 'closed', 'cancelled')
       AND (
         seller_response_due_at <= $1::timestamptz
         OR support_review_due_at <= $1::timestamptz
       )
     ORDER BY
       LEAST(
         COALESCE(seller_response_due_at, 'infinity'::timestamptz),
         COALESCE(support_review_due_at, 'infinity'::timestamptz)
       ) ASC,
       support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsReadyForAutoClose`.
pub(crate) const CLOSABLE: &str = "SELECT support_request_id
     FROM support_request_pages
     WHERE status = 'resolved'
       AND (closure_eligible = true OR remedy IS NULL)
       AND auto_close_due_at IS NOT NULL
       AND auto_close_due_at <= $1::timestamptz
     ORDER BY auto_close_due_at ASC, support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsWithDeliveredReturn`.
pub(crate) const DELIVERED: &str = "SELECT page.support_request_id, source.updated_at AS delivered_at
     FROM support_request_pages page
     JOIN support_return_label_sources source ON source.support_request_id = page.support_request_id
     WHERE page.return_refund_gate_status = 'awaiting-return-delivery'
       AND remedy IS NULL
       AND COALESCE(remedy_approval->>'status', '') NOT IN ('reservation-pending', 'approval-pending', 'approved')
       AND source.status = 'delivered'
       AND source.updated_at <= $1::timestamptz
     ORDER BY source.updated_at ASC, page.support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsReadyForReturnRefundRelease`.
pub(crate) const RELEASABLE: &str = "SELECT support_request_id
     FROM support_request_pages
     WHERE return_refund_gate_status = 'awaiting-return-inspection'
       AND return_refund_release_due_at IS NOT NULL
       AND return_refund_release_due_at <= $1::timestamptz
       AND remedy IS NULL
       AND COALESCE(remedy_approval->>'status', '') NOT IN ('reservation-pending', 'approval-pending', 'approved')
     ORDER BY return_refund_release_due_at ASC, support_request_id ASC
     LIMIT $2";

/// Whether a case is still on `OVERDUE` when its turn comes. `decide` would
/// still escalate one that has gone back to its seller, which is no longer here.
pub(crate) const STILL_OVERDUE: &str = "SELECT 1
     FROM support_request_pages
     WHERE status NOT IN ('waiting-on-seller', 'ready-for-support', 'resolved', 'closed', 'cancelled')
       AND (
         seller_response_due_at <= $1::timestamptz
         OR support_review_due_at <= $1::timestamptz
       )
       AND support_request_id = $2";

/// The same for `CLOSABLE`: a remedy proposed since makes a case ineligible.
pub(crate) const STILL_CLOSABLE: &str = "SELECT 1
     FROM support_request_pages
     WHERE status = 'resolved'
       AND (closure_eligible = true OR remedy IS NULL)
       AND auto_close_due_at IS NOT NULL
       AND auto_close_due_at <= $1::timestamptz
       AND support_request_id = $2";

/// One leased pass of `platform-operations.support-request-deadline-sweep`.
pub async fn run_deadlines(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&Deadlines, interval_ms, target, control, owner).await
}

/// A case one of the lists has, and the sweep's one time.
pub struct Due {
    id: String,
    step: Step,
    now: String,
}

/// Public so the host's registry reads its schedule.
pub struct Deadlines;
impl Job for Deadlines {
    const SCHEDULE: Schedule = Schedule {
        name: "platform-operations.support-request-deadline-sweep",
        target: "platform-operations",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Due;

    /// The seven lists in the sweep's order. A reminder whose time has not come is
    /// left out after the limit, as the incumbent does.
    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Due>, Error> {
        let now = now()?;
        let lists: [(&str, Read); 7] = [
            (SILENT, silent),
            (RESPONSE, |row, now| {
                reminder(row, 2, Step::RemindSeller, now)
            }),
            (REVIEW, |row, now| {
                reminder(row, 3, Step::RemindSupport, now)
            }),
            (OVERDUE, |_, _| Ok(Some(Step::Overdue))),
            (CLOSABLE, |_, _| Ok(Some(Step::Close))),
            (DELIVERED, |row, _| delivered(row).map(Some)),
            (RELEASABLE, |_, _| Ok(Some(Step::Release))),
        ];
        let mut due = Vec::new();
        for (sql, step) in lists {
            let statement = handler.prepare(sql).await?;
            let rows = handler
                .query(&statement, &[&TextBind(Some(&now)), &LIMIT])
                .await?;
            for row in &rows {
                if let Some(step) = step(row, &now)? {
                    due.push(Due {
                        id: text(row, 0)?.into(),
                        step,
                        now: now.clone(),
                    });
                }
            }
        }
        Ok(due)
    }

    async fn run(&self, handler: &mut Handler<'_>, due: &Due) -> Result<bool, Error> {
        let still = match due.step {
            Step::Overdue => Some(STILL_OVERDUE),
            Step::Close => Some(STILL_CLOSABLE),
            _ => None,
        };
        if let Some(sql) = still {
            let statement = handler.prepare(sql).await?;
            let rows = handler
                .query(&statement, &[&TextBind(Some(&due.now)), &due.id])
                .await?;
            if rows.is_empty() {
                return Ok(false);
            }
        }
        let stream = format!("support.support-request-{}", due.id);
        let history = handler.target_stream(&stream).await?;
        let events = decide(&history, &due.step, &due.now).map_err(stopped)?;
        let write = Write {
            stream,
            length: history.len(),
            events: events.into_iter().collect(),
        };
        handler.append_as_system(vec![write]).await
    }
}

/// What a listed row is due for, or None while it can still wait.
type Read = fn(&Row, &str) -> Result<Option<Step>, Error>;

fn text(row: &Row, at: usize) -> Result<&str, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

fn silent(row: &Row, _: &str) -> Result<Option<Step>, Error> {
    let hours = hours(text(row, 2)?, text(row, 3)?).map_err(stopped)?;
    let flow = text(row, 1)?.into();
    Ok(Some(Step::Silence { flow, hours }))
}

/// The label row's time as the `Date` node-postgres reads: whole milliseconds,
/// the rest cut off.
fn delivered(row: &Row) -> Result<Step, Error> {
    let at: SystemTime = row.try_get(1).map_err(|_| Error::State)?;
    let at = at
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .and_then(time::iso)
        .ok_or(Error::State)?;
    Ok(Step::Delivered { at })
}

fn reminder(row: &Row, quarters: i64, step: Step, now: &str) -> Result<Option<Step>, Error> {
    let reached = reached(text(row, 2)?, text(row, 3)?, quarters, now).map_err(stopped)?;
    Ok(reached.then_some(step))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lists_are_the_incumbent_text() {
        let queries = include_str!("../../../queries.ts").replace("\r\n", "\n");
        // Two of them share a condition.
        let (_, shared) = queries
            .split_once("const refundWaitsForNoRemedySql = `")
            .unwrap();
        let (shared, _) = shared.split_once("`;\n").unwrap();
        let name = "${refundWaitsForNoRemedySql}";
        assert_eq!(queries.matches(name).count(), 2);
        let queries = queries.replace(name, shared);
        for sql in [
            SILENT, RESPONSE, REVIEW, OVERDUE, CLOSABLE, DELIVERED, RELEASABLE,
        ] {
            let bound = format!("`{sql}`,\n    [params.now, normalizeSweepLimit(params.limit)],\n");
            assert_eq!(queries.matches(&bound).count(), 1, "{sql}");
        }
        assert_eq!(LIMIT, 100);
    }

    #[test]
    fn a_case_is_checked_again_by_its_list_s_own_condition() {
        for (list, still) in [(OVERDUE, STILL_OVERDUE), (CLOSABLE, STILL_CLOSABLE)] {
            let condition = still
                .strip_prefix("SELECT 1\n")
                .and_then(|sql| sql.strip_suffix("\n       AND support_request_id = $2"))
                .unwrap();
            let listed = list.strip_prefix("SELECT support_request_id\n").unwrap();
            assert!(listed.starts_with(&format!("{condition}\n     ORDER BY")));
        }
    }
}
