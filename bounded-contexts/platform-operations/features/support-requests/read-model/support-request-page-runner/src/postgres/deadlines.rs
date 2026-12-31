//! `platform-operations.support-request-deadline-sweep` as a leased job.
use super::{
    TextBind,
    place::{self, Place},
    stopped,
};
use crate::{
    Stop,
    clock::{due, start},
    deadlines::{Basis, Event, Step, cents, decide, hours, needs_basis},
};
pub use chase_sets_projection_runner::postgres::{
    job::{JobPass, Schedule},
    sweeps::{Done, Failed},
};
use chase_sets_projection_runner::{
    postgres::{
        Endpoint, Error, Handler,
        append::now,
        job::Write,
        steps::{Completion, Fault, Steps, run_steps_fenced},
    },
    time,
};
use serde_json::Value;
use std::num::NonZeroU32;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;

const CONTEXT: &str = "platform-operations";
/// The most cases a list serves in one pass, the worker's own.
const LIMIT: i64 = 100;

/// `listSupportRequestsPastSellerResponseDeadline`.
pub(crate) const SILENT: &str = concat!(
    "SELECT support_request_id, order_id, flow_type, ",
    start!(),
    "::text AS opened_at,
            ",
    due!(),
    "::text AS seller_response_due_at,
            support_request_pages.seller_response_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'waiting-on-seller'
       AND seller_response_due_at IS NOT NULL
       AND seller_response_due_at <= $1::timestamptz
       AND ",
    due!(),
    " <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (support_request_pages.seller_response_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY support_request_pages.seller_response_due_at ASC, support_request_id ASC
     LIMIT $2",
);

/// `listSupportRequestsNeedingResponseReminder`.
pub(crate) const RESPONSE: &str = concat!(
    "SELECT support_request_id, flow_type, ",
    start!(),
    "::text AS opened_at,
            ",
    due!(),
    "::text AS seller_response_due_at,
            support_request_pages.seller_response_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'waiting-on-seller'
       AND seller_response_reminder_sent_at IS NULL
       AND seller_response_due_at IS NOT NULL
       AND ",
    due!(),
    " > $1::timestamptz
       AND ",
    due!(),
    " - (support_request_pages.seller_response_due_at - support_request_pages.opened_at) * 0.5
         <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (support_request_pages.seller_response_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY support_request_pages.seller_response_due_at ASC, support_request_id ASC
     LIMIT $2",
);

/// `listSupportRequestsNeedingReviewReminder`.
pub(crate) const REVIEW: &str = "SELECT support_request_id, flow_type, opened_at::text AS opened_at,
            support_review_due_at::text AS support_review_due_at,
            support_review_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'ready-for-support'
       AND support_review_reminder_sent_at IS NULL
       AND support_review_due_at IS NOT NULL
       AND support_review_due_at > $1::timestamptz
       AND opened_at + (support_review_due_at - opened_at) * 0.75 <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (support_review_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY support_review_due_at ASC, support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsOverdueForEscalation`.
pub(crate) const OVERDUE: &str = concat!(
    "SELECT support_request_id,
            LEAST(
              COALESCE(seller_response_due_at, 'infinity'::timestamptz),
              COALESCE(support_review_due_at, 'infinity'::timestamptz)
            )::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status NOT IN ('waiting-on-seller', 'ready-for-support', 'resolved', 'closed', 'cancelled')
       AND (
         ",
    due!(),
    " <= $1::timestamptz
         OR support_review_due_at <= $1::timestamptz
       )
       AND ($3::timestamptz IS NULL OR (LEAST(
         COALESCE(seller_response_due_at, 'infinity'::timestamptz),
         COALESCE(support_review_due_at, 'infinity'::timestamptz)
       ), support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY
       LEAST(
         COALESCE(seller_response_due_at, 'infinity'::timestamptz),
         COALESCE(support_review_due_at, 'infinity'::timestamptz)
       ) ASC,
       support_request_id ASC
     LIMIT $2",
);

/// `listSupportRequestsReadyForAutoClose`.
pub(crate) const CLOSABLE: &str = "SELECT support_request_id,
            auto_close_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'resolved'
       AND (closure_eligible = true OR remedy IS NULL)
       AND auto_close_due_at IS NOT NULL
       AND auto_close_due_at <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (auto_close_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY auto_close_due_at ASC, support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsWithDeliveredReturn`.
pub(crate) const DELIVERED: &str = "SELECT page.support_request_id, source.updated_at AS delivered_at,
            source.updated_at::text AS sweep_at, page.support_request_id AS sweep_id
     FROM support_request_pages page
     JOIN support_return_label_sources source ON source.support_request_id = page.support_request_id
     WHERE page.return_refund_gate_status = 'awaiting-return-delivery'
       AND remedy IS NULL
       AND COALESCE(remedy_approval->>'status', '') NOT IN ('reservation-pending', 'approval-pending', 'approved')
       AND source.status = 'delivered'
       AND source.updated_at <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (source.updated_at, page.support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY source.updated_at ASC, page.support_request_id ASC
     LIMIT $2";

/// `listSupportRequestsReadyForReturnRefundRelease`.
pub(crate) const RELEASABLE: &str = "SELECT support_request_id,
            return_refund_release_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE return_refund_gate_status = 'awaiting-return-inspection'
       AND return_refund_release_due_at IS NOT NULL
       AND return_refund_release_due_at <= $1::timestamptz
       AND remedy IS NULL
       AND COALESCE(remedy_approval->>'status', '') NOT IN ('reservation-pending', 'approval-pending', 'approved')
       AND ($3::timestamptz IS NULL OR (return_refund_release_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY return_refund_release_due_at ASC, support_request_id ASC
     LIMIT $2";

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

/// The version of a stream, which nobody else moves until the transaction ends.
const HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";

/// What cannot be read of a case, or of its order.
pub(crate) const UNREADABLE: &str = "case-unreadable";

/// Public so the host's registry reads its schedule.
pub struct Deadlines;

impl Deadlines {
    pub const SCHEDULE: Schedule = Schedule {
        name: "platform-operations.support-request-deadline-sweep",
        target: CONTEXT,
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of `platform-operations.support-request-deadline-sweep`.
///
/// Of the pass it returns, `due` counts the cases that are listed, `ran` those it is done with
/// and `acted` those of them it appended to. `failed` names each one that met an error. One that
/// somebody else moved at the same moment is in neither, and the next pass looks at it.
pub async fn run_deadlines(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = &Deadlines::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, sweep).await
}

/// One of the sweep's lists: the name its place is kept under, and what a listed row is due for.
struct List {
    sweep: &'static str,
    sql: &'static str,
    step: fn(&Row) -> Result<Step, Error>,
}

/// In the sweep's order.
const LISTS: [List; 7] = [
    List {
        sweep: "seller-silence",
        sql: SILENT,
        step: silent,
    },
    List {
        sweep: "response-reminder",
        sql: RESPONSE,
        step: |_| Ok(Step::RemindSeller),
    },
    List {
        sweep: "review-reminder",
        sql: REVIEW,
        step: |_| Ok(Step::RemindSupport),
    },
    List {
        sweep: "overdue-escalation",
        sql: OVERDUE,
        step: |_| Ok(Step::Overdue),
    },
    List {
        sweep: "auto-close",
        sql: CLOSABLE,
        step: |_| Ok(Step::Close),
    },
    List {
        sweep: "delivered-return",
        sql: DELIVERED,
        step: delivered,
    },
    List {
        sweep: "return-refund-release",
        sql: RELEASABLE,
        step: |_| Ok(Step::Release),
    },
];

/// A case on one of the lists.
struct Due {
    /// Its id is the case's.
    place: Place,
    /// None where the row has a time that cannot be read.
    step: Option<Step>,
}

/// What came of a listed case.
enum Served {
    /// The sweep is done with it, and whether it appended anything.
    Done(bool),
    /// Somebody else changed it at the same moment. The next pass looks at it again.
    Moved,
    /// It, or its order's amounts, cannot be read.
    Unreadable,
}

/// Every list, a page of each. No case is begun once half of the pass's time is gone.
async fn sweep(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let now = now()?;
    let spent = |steps: &Steps<'_>| steps.elapsed() >= Deadlines::SCHEDULE.pass_timeout / 2;
    let (mut due, mut examined, mut ran, mut acted) = (0, 0, 0, 0);
    let mut failed = Vec::new();
    for list in &LISTS {
        if spent(steps) {
            break;
        }
        let listing = async |handler: &mut Handler<'_>| page(handler, list, &now).await;
        let page = steps.on(CONTEXT, listing).await?;
        due += page.rows.len() as u64;
        let mut served = 0;
        for case in &page.rows {
            if spent(steps) {
                break;
            }
            served += 1;
            let serving = async |handler: &mut Handler<'_>| serve(handler, case, &now).await;
            let code = match steps.on(CONTEXT, serving).await.map_err(Fault::from) {
                Ok(Served::Done(appended)) => {
                    ran += 1;
                    acted += u64::from(appended);
                    continue;
                }
                Ok(Served::Moved) => continue,
                Ok(Served::Unreadable) => UNREADABLE.into(),
                Err(Fault::Failed(code)) => code,
                Err(Fault::Ends(error)) => return Err(error),
            };
            failed.push(Failed {
                item: case.place.id.clone(),
                code: Some(code),
            });
        }
        examined += served;
        let next = page.next(served, LIMIT, |case| &case.place);
        if next != place::Next::Same {
            let keeping = async |handler: &mut Handler<'_>| {
                place::go_on(handler, list.sweep, &next, &now).await
            };
            steps.on(CONTEXT, keeping).await?;
        }
    }
    // One case with an error does not fail a pass that got through others.
    if !failed.is_empty() && failed.len() == examined {
        steps.complete_as(Completion::Skip);
    }
    Ok(Done {
        pass: JobPass::Ran { due, ran, acted },
        failed,
        amounts: Vec::new(),
    })
}

async fn page(handler: &Handler<'_>, list: &List, now: &str) -> Result<place::Page<Due>, Error> {
    let statement = handler.prepare(list.sql).await?;
    place::page(handler, list.sweep, async |after: Option<&Place>| {
        let (at, id) = after.map(|place| (&*place.at, &*place.id)).unzip();
        let rows = handler
            .query(
                &statement,
                &[&TextBind(Some(now)), &LIMIT, &TextBind(at), &id],
            )
            .await?;
        rows.iter()
            .map(|row| {
                Ok(Due {
                    place: Place::of(row)?,
                    step: (list.step)(row).ok(),
                })
            })
            .collect()
    })
    .await
}

async fn serve(handler: &mut Handler<'_>, case: &Due, now: &str) -> Result<Served, Error> {
    let Some(step) = &case.step else {
        return Ok(Served::Unreadable);
    };
    let stream = format!("support.support-request-{}", case.place.id);
    let (length, event) = match decided(handler, &stream, step, now).await {
        Ok(Some((length, Some(event)))) => (length, event),
        Ok(_) => return Ok(Served::Done(false)),
        Err(Error::Handler | Error::State) => return Ok(Served::Unreadable),
        Err(error) => return Err(error),
    };
    let head = handler.prepare(HEAD).await?;
    let head = handler.query(&head, &[&stream]).await?;
    let version: Option<i64> = match head.first() {
        None => None,
        Some(row) => Some(row.try_get(0).map_err(|_| Error::State)?),
    };
    if version != i64::try_from(length).ok() {
        return Ok(Served::Moved);
    }
    let write = Write {
        stream,
        length,
        events: vec![event],
    };
    handler
        .append_as_system(vec![write])
        .await
        .map(Served::Done)
}

/// How many events the case has and what the step appends to them. None while the case waits for
/// its order's amounts.
async fn decided(
    handler: &mut Handler<'_>,
    stream: &str,
    step: &Step,
    now: &str,
) -> Result<Option<(usize, Option<Event>)>, Error> {
    let basis = match step {
        Step::Silence { flow, order, .. } if needs_basis(flow) => {
            match refund_basis(handler, order).await? {
                // Ordering and Payments are not read far enough.
                Paid::Unknown => return Ok(None),
                Paid::Unrecorded => None,
                Paid::Known(basis) => Some(basis),
            }
        }
        _ => None,
    };
    let history = handler.target_stream(stream).await?;
    let event = decide(&history, step, basis.as_ref(), now).map_err(stopped)?;
    Ok(Some((history.len(), event)))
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

fn text(row: &Row, at: usize) -> Result<&str, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

fn silent(row: &Row) -> Result<Step, Error> {
    let hours = hours(text(row, 3)?, text(row, 4)?).map_err(stopped)?;
    let (order, flow) = (text(row, 1)?.into(), text(row, 2)?.into());
    Ok(Step::Silence { flow, hours, order })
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
        // The moved due date is a text of its own there.
        let queries = queries
            .replace("${sellerResponseDueSql}", due!())
            .replace("${sellerResponseStartSql}", start!());
        let runtime = include_str!("../../../../api/runtime.ts").replace("\r\n", "\n");
        let served: Vec<_> = runtime.split("await serveList(\"").skip(1).collect();
        assert_eq!(served.len(), LISTS.len());
        for (served, List { sweep, sql, .. }) in served.iter().zip(&LISTS) {
            // `<sweep>", <the list's function>, async (candidate) => {`
            let list = served.strip_prefix(&format!("{sweep}\", ")).unwrap();
            let (list, _) = list.split_once(", async (candidate) => {\n").unwrap();
            let (_, body) = queries
                .split_once(&format!("export async function {list}(\n"))
                .unwrap();
            let (body, _) = body.split_once("\n}\n").unwrap();
            assert!(
                body.contains(&format!("`{sql}`,\n    sweepPageValues(params),\n")),
                "{sweep}"
            );
        }
        assert!(queries.contains(
            "  return [now, normalizeSweepLimit(limit), after?.at ?? null, after?.id ?? null];\n"
        ));
        let jobs = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
        assert!(jobs.contains(&format!(
            "await sweepSupportRequestDeadlines({{ limit: {LIMIT} }}, SYSTEM_CONTEXT)"
        )));
        assert!(jobs.contains("if (result.failed > 0 && result.failed === result.examined)"));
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
}
