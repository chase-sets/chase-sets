import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { computeSellerBehavioralMetrics, type ResolvePolicy } from "./projection";

export type SellerBehavioralMetricsSummaryRow = Readonly<{
  seller_account_id: string;
  window_days: number;
  orders_created_count: number;
  seller_cancelled_count: number;
  cancellation_rate: string | null;
  shipments_dispatched_count: number;
  shipments_on_time_count: number;
  on_time_shipment_rate: string | null;
  disputes_resolved_count: number;
  /** Distinct seller orders with a resolved Support outcome whose responsibility fact is `seller` (the seller-responsible issue numerator). */
  disputes_against_seller_count: number;
  /** Seller-responsible issue rate, published under the "dispute rate" product name. Never derived from remedy direction. */
  dispute_rate: string | null;
  /** Operational signal: resolved outcomes in the window whose responsibility fact was missing or unrecognized (excluded from the numerator). */
  missing_responsibility_count: number;
  computed_at: string;
  updated_at: string;
}>;

/**
 * Full detail for the seller's own dashboard -- no display gating; a seller may always see their own raw counts.
 *
 * The stored summary only changes when the seller gets a new event. Once it is
 * older than its own window it describes none of the window ending at `now`,
 * so the metrics are counted again instead. Counting, rather than assuming no
 * activity, stays right after a replay, which can leave the summary computed
 * at an event older than the seller's latest one.
 */
export async function getSellerBehavioralMetricsSummary(
  db: PgQueryable,
  sellerAccountId: string,
  now: string,
  resolvePolicy?: ResolvePolicy,
): Promise<SellerBehavioralMetricsSummaryRow | null> {
  const result = await db.query<SellerBehavioralMetricsSummaryRow & { window_has_passed: boolean }>(
    `SELECT
       seller_account_id,
       window_days,
       orders_created_count,
       seller_cancelled_count,
       cancellation_rate::text AS cancellation_rate,
       shipments_dispatched_count,
       shipments_on_time_count,
       on_time_shipment_rate::text AS on_time_shipment_rate,
       disputes_resolved_count,
       disputes_against_seller_count,
       dispute_rate::text AS dispute_rate,
       missing_responsibility_count,
       computed_at::text AS computed_at,
       updated_at::text AS updated_at,
       computed_at < $2::timestamptz - make_interval(days => window_days) AS window_has_passed
     FROM marketplace_seller_metrics_summary_pages
     WHERE seller_account_id = $1`,
    [sellerAccountId, now],
  );

  const row = result.rows[0];
  if (!row) return null;
  const { window_has_passed: windowHasPassed, ...summary } = row;
  if (!windowHasPassed) return summary;

  const metrics = await computeSellerBehavioralMetrics(db, sellerAccountId, now, resolvePolicy);
  return { ...metrics, computed_at: now, updated_at: summary.updated_at };
}

export type SellerMetricsResponsibilityHealthRow = Readonly<{
  seller_account_id: string;
  missing_responsibility_count: number;
  computed_at: string;
}>;

/**
 * Operational monitoring read: sellers whose latest recompute saw one or more
 * resolved support outcomes with a missing/unrecognized responsibility fact.
 * A non-empty result means the upstream Support contract is not delivering
 * responsibility for some resolutions -- those outcomes fail safe to exclusion,
 * so the numerator is never inflated, but the gap must be investigated.
 */
export async function listSellersWithMissingResponsibility(
  db: PgQueryable,
  limit = 100,
): Promise<readonly SellerMetricsResponsibilityHealthRow[]> {
  const result = await db.query<SellerMetricsResponsibilityHealthRow>(
    `SELECT seller_account_id, missing_responsibility_count, computed_at::text AS computed_at
     FROM marketplace_seller_metrics_summary_pages
     WHERE missing_responsibility_count > 0
     ORDER BY missing_responsibility_count DESC, seller_account_id ASC
     LIMIT $1`,
    [limit],
  );

  return result.rows;
}

export type SellerBehavioralMetricsChips = Readonly<{
  sellerAccountId: string;
  /** Null when shipments_dispatched_count is under the display threshold -- no chip, not a misleading 100%/0% on a tiny sample. */
  shipsOnTime: boolean | null;
  /** Null when orders_created_count is under the display threshold. */
  lowCancellationRate: boolean | null;
  /** Null when orders_created_count is under the display threshold. */
  lowDisputeRate: boolean | null;
}>;

/**
 * Buyer-facing qualitative chips (AC: "chips, not raw percentages"). No
 * numeric rate crosses this function's return boundary -- only
 * threshold-gated booleans, so a caller cannot accidentally leak a raw
 * small-sample percentage onto a public surface. `minDisplayOrderCount` is
 * applied per metric against that metric's own denominator.
 *
 * The qualitative cutoffs (what counts as "ships on time") are the same
 * bar this slice's own summary treats as a pass: at or above the metric's
 * complement of a generous default. Kept here (query layer) rather than on
 * the policy, since these are display-copy decisions, not the
 * window/threshold business values the policy owns.
 */
export async function getSellerBehavioralMetricsChips(
  db: PgQueryable,
  sellerAccountId: string,
  minDisplayOrderCount: number,
  now: string,
  resolvePolicy?: ResolvePolicy,
): Promise<SellerBehavioralMetricsChips> {
  const summary = await getSellerBehavioralMetricsSummary(db, sellerAccountId, now, resolvePolicy);
  if (!summary) {
    return { sellerAccountId, shipsOnTime: null, lowCancellationRate: null, lowDisputeRate: null };
  }

  const shipsOnTime =
    summary.shipments_dispatched_count >= minDisplayOrderCount && summary.on_time_shipment_rate !== null
      ? Number(summary.on_time_shipment_rate) >= 0.9
      : null;
  const lowCancellationRate =
    summary.orders_created_count >= minDisplayOrderCount && summary.cancellation_rate !== null
      ? Number(summary.cancellation_rate) <= 0.05
      : null;
  const lowDisputeRate =
    summary.orders_created_count >= minDisplayOrderCount && summary.dispute_rate !== null
      ? Number(summary.dispute_rate) <= 0.02
      : null;

  return { sellerAccountId, shipsOnTime, lowCancellationRate, lowDisputeRate };
}
