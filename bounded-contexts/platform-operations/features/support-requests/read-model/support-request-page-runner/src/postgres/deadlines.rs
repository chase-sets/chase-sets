//! `platform-operations.support-request-deadline-sweep` as a leased job.
use super::{TextBind, stopped};
use crate::{
    Stop,
    deadlines::{Basis, Step, cents, decide, hours, needs_basis, reached},
};
pub use chase_sets_projection_runner::postgres::job::{JobPass, Schedule};
use chase_sets_projection_runner::{
    postgres::{
        Endpoint, Error, Handler,
        append::now,
        job::{Job, Write, run_job_fenced},
    },
    time,
};
use serde_json::Value;
use std::num::NonZeroU32;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;

/// The most cases a list serves in one pass, the worker's own.
const LIMIT: i64 = 100;

/// `listSupportRequestsPastSellerResponseDeadline`.
pub(crate) const SILENT: &str =
    "SELECT support_request_id, order_id, flow_type, opened_at::text AS opened_at,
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

/// `getSupportOrderRefundBasis`: what the buyer paid for an order and what was
/// refunded, and whether the rows can miss an amount. One statement, so the rows
/// and their state are read together.
pub(crate) const REFUND_BASIS: &str = "SELECT
       source.line_ids,
       source.item_subtotal_amount::text AS item_subtotal_amount,
       source.sales_tax_amount::text AS sales_tax_amount,
       COALESCE(source.taxable_amount, source.item_subtotal_amount)::text AS taxable_amount,
       COALESCE(payment.paid_amount, source.total_amount)::text AS paid_amount,
       COALESCE(payment.refunded_amount, 0)::numeric(12,2)::text AS refunded_amount,
       source.order_id IS NULL
       OR (NOT EXISTS (
    SELECT 1
    FROM event_projection_group_generations AS generation
    WHERE generation.target_context_name = $2
      AND generation.projection_name = $3
      AND generation.state = 'active'
  ) OR EXISTS (
    SELECT 1
    FROM unnest($4::text[]) AS requested(checkpoint_key)
    LEFT JOIN event_subscription_checkpoints AS checkpoint
      ON checkpoint.checkpoint_key = requested.checkpoint_key
    LEFT JOIN event_projection_recovery_markers AS recovery
      ON recovery.projection_kind = 'subscription'
     AND recovery.projection_key = requested.checkpoint_key
    WHERE CASE
      WHEN checkpoint.last_global_position > 0
        THEN recovery.last_global_position IS NULL OR recovery.last_global_position < checkpoint.last_global_position
      ELSE recovery.last_global_position IS NULL AND (
      SELECT application.updated_at
      FROM event_subscription_applications AS application
      WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied'
      ORDER BY application.updated_at
      LIMIT 1
    ) IS NOT NULL
    END
  ))
       OR EXISTS (
         SELECT 1
         FROM event_projection_blocked_streams AS stopped
         WHERE stopped.projection_key = ANY($4::text[])
           AND stopped.state IN ('blocked', 'retrying')
           AND (
             stopped.stream_id = 'ordering.order-' || $1
             OR stopped.stream_id IN (
               SELECT 'payments.payment-' || known.payment_id
               FROM support_order_refund_payments AS known
               WHERE known.order_id = $1
             )
           )
       ) AS refund_unknown
     FROM (SELECT 1) AS one
     LEFT JOIN support_order_refund_sources AS source ON source.order_id = $1
     LEFT JOIN LATERAL (
       SELECT candidate.paid_amount, candidate.refunded_amount
       FROM support_order_refund_payments AS candidate
       WHERE candidate.order_id = $1 AND candidate.captured_at IS NOT NULL
       ORDER BY candidate.captured_at DESC, candidate.payment_id DESC
       LIMIT 1
     ) AS payment ON true";
/// `orderRefundSourceProjection`, which the TypeScript worker runs, and its
/// checkpoints.
const REFUND_SOURCE: &str = "support-order-refund-source-projection";
const REFUND_CHECKPOINTS: [&str; 2] = [
    "support-order-refund-source-projection:ordering:v1",
    "support-order-refund-source-projection:payments:v1",
];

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
        let basis = match &due.step {
            Step::Silence { flow, order, .. } if needs_basis(flow) => {
                match refund_basis(handler, order).await? {
                    // Ordering and Payments are not read far enough. The case waits for the next pass.
                    Paid::Unknown => return Ok(false),
                    Paid::Unrecorded => None,
                    Paid::Known(basis) => Some(basis),
                }
            }
            _ => None,
        };
        let stream = format!("support.support-request-{}", due.id);
        let history = handler.target_stream(&stream).await?;
        let events = decide(&history, &due.step, basis.as_ref(), &due.now).map_err(stopped)?;
        let write = Write {
            stream,
            length: history.len(),
            events: events.into_iter().collect(),
        };
        handler.append_as_system(vec![write]).await
    }
}

/// What `getSupportOrderRefundBasis` answers.
enum Paid {
    /// The rows can miss an amount.
    Unknown,
    /// The order's own events are too old to say.
    Unrecorded,
    Known(Basis),
}

async fn refund_basis(handler: &mut Handler<'_>, order: &String) -> Result<Paid, Error> {
    let statement = handler.prepare(REFUND_BASIS).await?;
    let checkpoints = &REFUND_CHECKPOINTS[..];
    let rows = handler
        .query(
            &statement,
            &[order, &"platform-operations", &REFUND_SOURCE, &checkpoints],
        )
        .await?;
    let [row] = &rows[..] else {
        return Err(Error::State);
    };
    if row.try_get(6).map_err(|_| Error::State)? {
        return Ok(Paid::Unknown);
    }
    let lines: Option<Value> = row.try_get(0).map_err(|_| Error::State)?;
    let lines: Vec<String> = match lines {
        None => Vec::new(),
        Some(lines) => serde_json::from_value(lines).map_err(|_| Error::State)?,
    };
    let mut amounts = [0; 5];
    for (at, amount) in amounts.iter_mut().enumerate() {
        let text: Option<&str> = row.try_get(at + 1).map_err(|_| Error::State)?;
        let Some(text) = text else {
            return Ok(Paid::Unrecorded);
        };
        *amount = cents(text).ok_or_else(|| stopped(Stop::Poison))?;
    }
    if lines.is_empty() {
        return Ok(Paid::Unrecorded);
    }
    let [items, tax, taxable, paid, refunded] = amounts;
    Ok(Paid::Known(Basis {
        lines,
        items,
        tax,
        taxable,
        paid,
        refunded,
    }))
}

/// What a listed row is due for, or None while it can still wait.
type Read = fn(&Row, &str) -> Result<Option<Step>, Error>;

fn text(row: &Row, at: usize) -> Result<&str, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

fn silent(row: &Row, _: &str) -> Result<Option<Step>, Error> {
    let hours = hours(text(row, 3)?, text(row, 4)?).map_err(stopped)?;
    let (order, flow) = (text(row, 1)?.into(), text(row, 2)?.into());
    Ok(Some(Step::Silence { flow, hours, order }))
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
    fn the_refund_basis_is_the_incumbent_text() {
        let source = |text: &str| text.replace("\r\n", "\n");
        let reads = source(include_str!("../../../order-refund.ts"));
        let groups = source(include_str!(
            "../../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
        ));
        let store = source(include_str!(
            "../../../../../../../../infrastructure/bounded-context-runtime/subscription-store.ts"
        ));
        let between = |text: &str, from: &str, to: &str| {
            let (_, rest) = text.split_once(from).unwrap();
            rest.split_once(to).unwrap().0.to_owned()
        };
        let recovery = between(
            &store,
            "export function subscriptionCheckpointsRequireRecoverySql(parameterIndex: number): string {\n  return `",
            "`;\n}",
        )
        .replace(
            "${subscriptionAppliedSql(\"requested.checkpoint_key\")}",
            &between(
                &store,
                "const subscriptionAppliedSql = (projectionKeySql: string) => `",
                "`;",
            )
            .replace("${projectionKeySql}", "requested.checkpoint_key"),
        )
        .replace("${SUBSCRIPTION_CHECKPOINTS_TABLE}", "event_subscription_checkpoints")
        .replace(
            "${PROJECTION_RECOVERY_MARKERS_TABLE}",
            "event_projection_recovery_markers",
        )
        .replace("${parameterIndex}", "4");
        let (_, incomplete) = groups
            .split_once("export function projectionGroupRowsIncompleteSql(")
            .unwrap();
        let incomplete = between(incomplete, "  return `", "`;\n}")
            .replace(
                "${PROJECTION_GROUP_GENERATIONS_TABLE}",
                "event_projection_group_generations",
            )
            .replace("${parameters.targetContextName}", "2")
            .replace("${parameters.projectionName}", "3")
            .replace(
                "${subscriptionCheckpointsRequireRecoverySql(parameters.checkpointKeys)}",
                &recovery,
            );
        let incumbent = between(&reads, "db.query<OrderRefundRow>(\n    `", "`,\n").replace(
            "${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })}",
            &incomplete,
        );
        assert_eq!(REFUND_BASIS, incumbent);
        assert!(reads.contains(
            "[orderId, \"platform-operations\", orderRefundSourceProjection, orderRefundSourceCheckpointKeys]"
        ));
        // What `refund_basis` makes of the row.
        let (_, answer) = reads.split_once("  const row = result.rows[0];\n").unwrap();
        let answer = answer.strip_suffix("}\n").unwrap();
        assert_eq!(
            answer,
            r#"  if (!row) throw new Error("The order refund read returned no row.");
  if (row.refund_unknown) return "unknown";
  if (
    !row.line_ids?.length ||
    row.item_subtotal_amount === null ||
    row.sales_tax_amount === null ||
    row.taxable_amount === null ||
    row.paid_amount === null ||
    row.refunded_amount === null
  )
    return null;
  return {
    lineIds: row.line_ids,
    itemSubtotalAmount: row.item_subtotal_amount,
    salesTaxAmount: row.sales_tax_amount,
    taxableAmount: row.taxable_amount,
    paidAmount: row.paid_amount,
    refundedAmount: row.refunded_amount,
  };
"#
        );
        let graph = include_str!("../../../../../../tests/worker-graph.contract.json");
        for key in REFUND_CHECKPOINTS {
            assert!(key.starts_with(REFUND_SOURCE));
            assert!(graph.contains(&format!("\"checkpointKey\": \"{key}\"")));
        }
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
