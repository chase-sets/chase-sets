import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { RepricingEvaluationSkipReason, RepricingPolicyListingTrace } from "../domain/fact";

const skipFilterSql = {
  "within-tolerance": "outcome.trace->>'skipReason' = 'within-tolerance'",
  "anchor-chain-exhausted": "outcome.trace->>'skipReason' = 'anchor-chain-exhausted'",
  "terminal-hold": "outcome.trace->>'skipReason' = 'terminal-hold'",
  "no-wrapper-rule": "outcome.trace->>'skipReason' = 'no-wrapper-rule'",
  "terminal-pause": "outcome.trace->>'skipReason' = 'terminal-pause'",
  "terminal-notify-only": "outcome.trace->>'skipReason' = 'terminal-notify-only'",
  "currency-input-incomplete-or-mismatched": "outcome.trace->>'skipReason' = 'currency-input-incomplete-or-mismatched'",
  "budget-exhausted": "outcome.trace->>'skipReason' = 'budget-exhausted'",
  "manual-edit-conflict": "outcome.trace->>'skipReason' = 'manual-edit-conflict'",
  "domain-no-op": "outcome.trace->>'skipReason' = 'domain-no-op'",
  "policy-precondition-failed": "outcome.trace->>'skipReason' = 'policy-precondition-failed'",
  "spiral-breaker-frozen": "outcome.trace->>'skipReason' = 'spiral-breaker-frozen'",
  "resume-hysteresis": "outcome.trace->>'skipReason' = 'resume-hysteresis'",
  "repause-cooldown": "outcome.trace->>'skipReason' = 'repause-cooldown'",
  "command-error": "outcome.trace->>'skipReason' = 'command-error'",
  "hopeless-forecast-hold": "outcome.trace->>'skipReason' = 'hopeless-forecast-hold'",
} satisfies Record<RepricingEvaluationSkipReason, string>;

export const activityFilterSql = {
  changed: "outcome.trace->>'outcome' = 'changed'",
  ...skipFilterSql,
  "paused-for-missing-input": "pause.listing_id IS NOT NULL AND pause.resumed_at IS NULL",
  "floor-binding": "outcome.floor_binding_since IS NOT NULL",
  "spiral-breaker": "outcome.frozen_until > $3::timestamptz",
} as const;
export type RepricingActivityFilter = keyof typeof activityFilterSql;
export const repricingActivityFilters = Object.keys(activityFilterSql) as RepricingActivityFilter[];

export type RepricingActivityRow = Readonly<{
  listingId: string;
  evaluationId: string;
  policyId: string;
  productKey: Readonly<{ catalogItemId: string; productId: string }>;
  evaluatedAt: string;
  trace: RepricingPolicyListingTrace;
  /** Subsequent orders observed at this published price, not causal attribution. */
  shippingThresholdSales?: Readonly<{
    evaluationId: string;
    appliedAt: string;
    priceAmount: string;
    decision: "snapped" | "kept" | "floor";
    /** Sales counted in the applied currency; null when the applied change recorded no currency, so none are counted. */
    units: number | null;
    firstSoldAt: string | null;
    /**
     * The currency the price was applied in, never the listing's current one or the policy's current rule's;
     * null for a change recorded before the currency was traced.
     */
    currencyCode: string | null;
    /** Added by the route: the threshold a snapped price sits under, null for kept or floor. */
    thresholdAmount?: string | null;
  }>;
  floorBindingSince: string | null;
  frozenUntil: string | null;
  affectedListingCount: number;
}>;

const activityFromSql = `FROM pricing_repricing_listing_outcomes AS outcome
  LEFT JOIN pricing_repricing_policy_listing_pauses AS pause
    ON pause.listing_id = outcome.listing_id AND pause.policy_id = outcome.policy_id
  WHERE outcome.seller_account_id = $1 AND outcome.policy_id = $2`;

export async function listRepricingActivity(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    policyId: string;
    filter?: RepricingActivityFilter;
    after?: string;
    limit: number;
    now: string;
  }>,
) {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50) {
    throw new Error("Activity limit must be between 1 and 50.");
  }
  const values = [input.accountId, input.policyId, input.now];
  const countColumns = repricingActivityFilters
    .map((filter) => `count(*) FILTER (WHERE ${activityFilterSql[filter]})::integer AS "${filter}"`)
    .join(", ");
  const counts = await db.query<Record<RepricingActivityFilter, number>>(
    `SELECT ${countColumns} ${activityFromSql}`,
    values,
  );
  const page = await db.query<{ row: RepricingActivityRow }>(
    `WITH frozen AS (
       SELECT catalog_catalog_item_id, product_id, count(*)::integer AS affected
       FROM pricing_repricing_listing_outcomes
       WHERE seller_account_id = $1 AND frozen_until > $3::timestamptz
       GROUP BY catalog_catalog_item_id, product_id
     ) SELECT jsonb_build_object(
       'listingId', outcome.listing_id, 'evaluationId', outcome.evaluation_id, 'policyId', outcome.policy_id,
       'productKey', jsonb_build_object('catalogItemId', outcome.catalog_catalog_item_id, 'productId', outcome.product_id),
       'evaluatedAt', outcome.evaluated_at, 'trace', outcome.trace,
       'floorBindingSince', outcome.floor_binding_since, 'frozenUntil', outcome.frozen_until,
       'affectedListingCount', COALESCE((SELECT frozen.affected FROM frozen
         WHERE frozen.catalog_catalog_item_id = outcome.catalog_catalog_item_id
           AND frozen.product_id = outcome.product_id), 0))
       || CASE WHEN outcome.shipping_application->>'sellerAccountId' = outcome.seller_account_id
         AND outcome.shipping_application->>'policyId' = outcome.policy_id
         THEN jsonb_build_object('shippingThresholdSales',
           (outcome.shipping_application - 'sellerAccountId' - 'policyId') || (
           SELECT jsonb_build_object('units', CASE WHEN outcome.shipping_application->>'currencyCode' IS NOT NULL
               THEN COALESCE(sum(trade.quantity), 0) END, 'firstSoldAt', min(trade.sold_at),
             'currencyCode', outcome.shipping_application->'currencyCode')
           FROM pricing_market_listing_inputs AS listing
           JOIN pricing_market_trades AS trade
             ON trade.seller_account_id = listing.seller_account_id AND trade.inventory_item_id = listing.inventory_item_id
           WHERE listing.listing_id = outcome.listing_id AND listing.seller_account_id = outcome.seller_account_id
             AND trade.catalog_catalog_item_id = outcome.catalog_catalog_item_id AND trade.product_id = outcome.product_id
             AND trade.currency_code = outcome.shipping_application->>'currencyCode' AND NOT trade.excluded
             AND trade.unit_price_amount = (outcome.shipping_application->>'priceAmount')::numeric
             AND trade.order_created_at > (outcome.shipping_application->>'appliedAt')::timestamptz
             AND trade.sold_at <= $3::timestamptz
         )) ELSE '{}'::jsonb END AS row
     ${activityFromSql}
       AND (${input.filter ? activityFilterSql[input.filter] : "true"})
       AND ($4::text IS NULL OR outcome.listing_id > $4)
     ORDER BY outcome.listing_id LIMIT $5`,
    [...values, input.after ?? null, input.limit + 1],
  );
  const rows = page.rows.slice(0, input.limit).map(({ row }) => row);
  return {
    rows,
    next: page.rows.length > input.limit ? rows.at(-1)!.listingId : null,
    filterCounts: counts.rows[0]!,
  };
}

export async function getRepricingAttentionSummary(
  db: PgQueryable,
  input: Readonly<{ accountId: string; floorBindingAlertDays: number; now: string }>,
) {
  const floor = await db.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM pricing_repricing_listing_outcomes
     WHERE seller_account_id = $1 AND floor_binding_since <= $2::timestamptz - make_interval(days => $3)`,
    [input.accountId, input.now, input.floorBindingAlertDays],
  );
  const paused = await db.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM pricing_repricing_policy_listing_pauses AS pause
     JOIN pricing_repricing_policies AS policy ON policy.policy_id = pause.policy_id
     WHERE policy.seller_account_id = $1 AND pause.resumed_at IS NULL`,
    [input.accountId],
  );
  // Only the last day: a listing that sold or left its policy keeps its last outcome for good.
  const notify = await db.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM pricing_repricing_listing_outcomes
     WHERE seller_account_id = $1 AND trace->>'skipReason' = 'terminal-notify-only'
       AND evaluated_at > $2::timestamptz - interval '1 day' AND evaluated_at <= $2::timestamptz`,
    [input.accountId, input.now],
  );
  const budget = await db.query<{ policyId: string; count: number }>(
    `SELECT policy_id AS "policyId", count(*)::integer AS count
     FROM pricing_repricing_listing_outcomes
     WHERE seller_account_id = $1 AND trace->>'skipReason' = 'budget-exhausted'
       AND evaluated_at >= date_trunc('day', $2::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       AND evaluated_at < (($2::timestamptz AT TIME ZONE 'UTC')::date + 1)::timestamp AT TIME ZONE 'UTC'
     GROUP BY policy_id ORDER BY policy_id`,
    [input.accountId, input.now],
  );
  const halt = await db.query<{ engaged: boolean }>(
    `SELECT engaged FROM pricing_repricing_halts WHERE seller_account_id = $1`,
    [input.accountId],
  );
  const frozen = await db.query<{
    productKey: RepricingActivityRow["productKey"];
    listingCount: number;
    frozenUntil: Date;
  }>(
    `SELECT jsonb_build_object('catalogItemId', catalog_catalog_item_id, 'productId', product_id) AS "productKey",
       count(*)::integer AS "listingCount", max(frozen_until) AS "frozenUntil"
     FROM pricing_repricing_listing_outcomes WHERE seller_account_id = $1 AND frozen_until > $2::timestamptz
     GROUP BY catalog_catalog_item_id, product_id ORDER BY catalog_catalog_item_id, product_id`,
    [input.accountId, input.now],
  );
  return {
    floorBinding: floor.rows[0]!.count,
    pausedForMissingInput: paused.rows[0]!.count,
    notifyRequested: notify.rows[0]!.count,
    budgetExhaustedToday: budget.rows,
    haltEngaged: halt.rows[0]?.engaged ?? false,
    frozenProducts: frozen.rows.map((row) => ({ ...row, frozenUntil: row.frozenUntil.toISOString() })),
  };
}
