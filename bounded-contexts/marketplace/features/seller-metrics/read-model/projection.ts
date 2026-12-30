import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import {
  marketplaceSellerBehavioralMetricsPolicy,
  MARKETPLACE_SELLER_BEHAVIORAL_METRICS_LAUNCH_POLICY_VALUE,
} from "../domain/behavioral-metrics-policy";
import { SELLER_CAUSED_CANCELLATION_REASON } from "../domain/common";
import type { SellerBehavioralMetricsSummaryRow } from "./queries";

export type ResolvePolicy = PolicyRuntime["resolvePolicy"];

function rate(numerator: number, denominator: number): string | null {
  return denominator > 0 ? (numerator / denominator).toFixed(4) : null;
}

/**
 * A dispute that held an order `o` at the time in `at`: it had opened and was not won yet. An inquiry holds nothing,
 * and a lost dispute holds the order until it is cancelled.
 */
const heldAtSql = (at: string) => `EXISTS (
           SELECT 1 FROM marketplace_seller_metrics_payment_disputes AS dispute
           WHERE dispute.order_id = o.order_id
             AND dispute.disputed_at <= ${at}
             AND (dispute.state <> 'won' OR ${at} < dispute.ended_at)
         )`;

/**
 * Counts one seller's behavior in the rolling window that ends at `now`, from
 * this slice's own source mirrors. Rows outside the window are not read.
 *
 * Denominators are metric-specific, not one blended order count (see the
 * policy's doc comment and read-model/queries.ts's per-metric N-gate):
 * - On-time-shipment rate: shipments dispatched in the window (cancelled
 *   orders that never shipped are cancellation-rate's concern, not this
 *   metric's -- conflating the two would penalize a seller twice for one
 *   failure and blur two distinct signals the AC asks for separately).
 *   While a payment dispute holds an order its seller can't ship, so the time to ship starts again when the last such
 *   dispute is won.
 * - Cancellation rate: all orders created in the window. A cancellation made while a dispute holds the order does not
 *   count against the seller.
 * - Seller-responsible issue rate (the externally-named "dispute rate"): all
 *   orders created in the window, same denominator as cancellation rate (not
 *   the count of orders whose support request resolved in the window) --
 *   bounding the denominator by resolution date instead would let a seller
 *   dilute the rate by driving order volume up without changing the issue
 *   count, since a busy window could out-run the resolutions that trail it.
 *
 * The numerator measures seller-controlled outcomes, not remedy direction: it
 * counts distinct seller orders whose resolved Support responsibility fact is
 * `seller`. Carrier, platform, buyer, shared, and undetermined causes are
 * excluded, and one order counts at most once no matter how many support
 * requests it accrued. A missing/unrecognized responsibility fails safe to
 * exclusion and is surfaced as `missing_responsibility_count`.
 */
export async function computeSellerBehavioralMetrics(
  db: PgQueryable,
  sellerAccountId: string,
  now: string,
  resolvePolicy?: ResolvePolicy,
): Promise<Omit<SellerBehavioralMetricsSummaryRow, "computed_at" | "updated_at">> {
  const policyValue = resolvePolicy
    ? (await resolvePolicy(marketplaceSellerBehavioralMetricsPolicy, { at: now })).value
    : MARKETPLACE_SELLER_BEHAVIORAL_METRICS_LAUNCH_POLICY_VALUE;

  const ordersResult = await db.query<{
    orders_created_count: string;
    seller_cancelled_count: string;
  }>(
    `SELECT
       COUNT(*)::int AS orders_created_count,
       COUNT(*) FILTER (
         WHERE cancellation_reason = $4
           AND NOT ${heldAtSql("o.cancelled_at")}
       )::int AS seller_cancelled_count
     FROM marketplace_seller_metrics_order_sources AS o
     WHERE seller_account_id = $1
       AND created_at >= $2::timestamptz - make_interval(days => $3)`,
    [sellerAccountId, now, policyValue.windowDays, SELLER_CAUSED_CANCELLATION_REASON],
  );
  const orders = ordersResult.rows[0] ?? { orders_created_count: "0", seller_cancelled_count: "0" };

  const shipmentsResult = await db.query<{
    shipments_dispatched_count: string;
    shipments_on_time_count: string;
  }>(
    `SELECT
       COUNT(*)::int AS shipments_dispatched_count,
       COUNT(*) FILTER (
         WHERE o.ready_for_fulfillment_at IS NOT NULL
           AND s.dispatched_at <= GREATEST(o.ready_for_fulfillment_at, held.ended_at) + make_interval(hours => $4)
       )::int AS shipments_on_time_count
     FROM marketplace_seller_metrics_shipment_sources s
     LEFT JOIN marketplace_seller_metrics_order_sources o ON o.order_id = s.order_id
     LEFT JOIN LATERAL (
       SELECT MAX(dispute.ended_at) AS ended_at
       FROM marketplace_seller_metrics_payment_disputes AS dispute
       WHERE dispute.order_id = s.order_id
         AND dispute.state = 'won'
         AND dispute.disputed_at IS NOT NULL
         AND dispute.ended_at <= s.dispatched_at
     ) AS held ON true
     WHERE s.seller_account_id = $1
       AND s.dispatched_at IS NOT NULL
       AND s.dispatched_at >= $2::timestamptz - make_interval(days => $3)`,
    [sellerAccountId, now, policyValue.windowDays, policyValue.dispatchWindowHours],
  );
  const shipments = shipmentsResult.rows[0] ?? { shipments_dispatched_count: "0", shipments_on_time_count: "0" };

  // Seller-responsibility classification comes straight from Support's
  // explicit responsibility fact -- no remedy inference. The numerator is an
  // order-level rollup: COUNT(DISTINCT order_id) so multiple requests on one
  // order (or duplicate/replayed events) can never count twice, and only the
  // `seller` cause contributes. Excluded causes and missing facts are counted
  // separately for reporting.
  const supportResult = await db.query<{
    resolved_count: string;
    resolved_order_count: string;
    seller_responsible_order_count: string;
    missing_responsibility_count: string;
  }>(
    `SELECT
       COUNT(*)::int AS resolved_count,
       COUNT(DISTINCT order_id)::int AS resolved_order_count,
       COUNT(DISTINCT order_id) FILTER (WHERE responsibility = 'seller')::int AS seller_responsible_order_count,
       COUNT(*) FILTER (WHERE responsibility IS NULL)::int AS missing_responsibility_count
     FROM marketplace_seller_metrics_support_request_sources
     WHERE seller_account_id = $1
       AND resolved_at IS NOT NULL
       AND resolved_at >= $2::timestamptz - make_interval(days => $3)`,
    [sellerAccountId, now, policyValue.windowDays],
  );
  const support = supportResult.rows[0] ?? {
    resolved_count: "0",
    resolved_order_count: "0",
    seller_responsible_order_count: "0",
    missing_responsibility_count: "0",
  };
  const disputesResolvedCount = Number(support.resolved_count);
  const disputesAgainstSellerCount = Number(support.seller_responsible_order_count);
  const missingResponsibilityCount = Number(support.missing_responsibility_count);

  // Impossible-double-count guard: an order-level numerator can never exceed
  // the count of distinct orders that resolved in the window. A violation
  // signals a projection bug (e.g. row-level counting creeping back in).
  if (disputesAgainstSellerCount > Number(support.resolved_order_count)) {
    throw new Error(
      "Seller-responsible issue count exceeded the distinct resolved-order count; numerator is double-counting.",
    );
  }

  const ordersCreatedCount = Number(orders.orders_created_count);
  const sellerCancelledCount = Number(orders.seller_cancelled_count);
  const shipmentsDispatchedCount = Number(shipments.shipments_dispatched_count);
  const shipmentsOnTimeCount = Number(shipments.shipments_on_time_count);

  return {
    seller_account_id: sellerAccountId,
    window_days: policyValue.windowDays,
    orders_created_count: ordersCreatedCount,
    seller_cancelled_count: sellerCancelledCount,
    cancellation_rate: rate(sellerCancelledCount, ordersCreatedCount),
    shipments_dispatched_count: shipmentsDispatchedCount,
    shipments_on_time_count: shipmentsOnTimeCount,
    on_time_shipment_rate: rate(shipmentsOnTimeCount, shipmentsDispatchedCount),
    disputes_resolved_count: disputesResolvedCount,
    disputes_against_seller_count: disputesAgainstSellerCount,
    dispute_rate: rate(disputesAgainstSellerCount, ordersCreatedCount),
    missing_responsibility_count: missingResponsibilityCount,
  };
}

/**
 * Recomputes and stores one seller's summary. A full recompute scoped to one
 * seller on every relevant event -- the same idiom as reviews'
 * `refreshReviewSummary` and risk-alerts' `refreshAccountAlerts` -- rather
 * than incremental counters, so replay is trivially correct.
 */
export async function refreshSellerBehavioralMetrics(
  db: PgQueryable,
  sellerAccountId: string,
  now: string,
  resolvePolicy?: ResolvePolicy,
): Promise<void> {
  const metrics = await computeSellerBehavioralMetrics(db, sellerAccountId, now, resolvePolicy);

  await db.query(
    `INSERT INTO marketplace_seller_metrics_summary_pages (
       seller_account_id,
       window_days,
       orders_created_count,
       seller_cancelled_count,
       cancellation_rate,
       shipments_dispatched_count,
       shipments_on_time_count,
       on_time_shipment_rate,
       disputes_resolved_count,
       disputes_against_seller_count,
       dispute_rate,
       missing_responsibility_count,
       computed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)
     ON CONFLICT (seller_account_id) DO UPDATE SET
       window_days = EXCLUDED.window_days,
       orders_created_count = EXCLUDED.orders_created_count,
       seller_cancelled_count = EXCLUDED.seller_cancelled_count,
       cancellation_rate = EXCLUDED.cancellation_rate,
       shipments_dispatched_count = EXCLUDED.shipments_dispatched_count,
       shipments_on_time_count = EXCLUDED.shipments_on_time_count,
       on_time_shipment_rate = EXCLUDED.on_time_shipment_rate,
       disputes_resolved_count = EXCLUDED.disputes_resolved_count,
       disputes_against_seller_count = EXCLUDED.disputes_against_seller_count,
       dispute_rate = EXCLUDED.dispute_rate,
       missing_responsibility_count = EXCLUDED.missing_responsibility_count,
       computed_at = EXCLUDED.computed_at,
       updated_at = EXCLUDED.updated_at`,
    [
      metrics.seller_account_id,
      metrics.window_days,
      metrics.orders_created_count,
      metrics.seller_cancelled_count,
      metrics.cancellation_rate,
      metrics.shipments_dispatched_count,
      metrics.shipments_on_time_count,
      metrics.on_time_shipment_rate,
      metrics.disputes_resolved_count,
      metrics.disputes_against_seller_count,
      metrics.dispute_rate,
      metrics.missing_responsibility_count,
      now,
    ],
  );
}
