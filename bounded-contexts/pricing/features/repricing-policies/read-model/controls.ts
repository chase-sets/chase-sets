import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { GoalAdoption } from "../../forecast-ledger/domain/adoption-gate";
import { repricingCandidateCte } from "../../repricing-engine/read-model/queries";
import type { CategoryLabel } from "../domain/category-labels";
import type { RepricingPolicyScope } from "../domain/domain";
import type { RepricingEditorDefaults, RepricingPresetControls } from "../domain/authoring-intent";
import { candidateAssignmentSql, repricingPolicyAssignmentsSql, scopeMatchSql } from "./schema";

export type RepricingAuthoringFacts = Readonly<{
  listingCurrencyCodes: readonly string[];
  hasCostBasis: boolean;
}>;

/**
 * The account's authoring facts, and which registered goal versions the
 * Adoption Gate lets a seller select and why; the platform-wide grades it
 * compared stay out of a seller's response. The preset catalog and the
 * editor's starting currency and floor come with them, so every client
 * authors from the same presets.
 */
export type RepricingAuthoringPrerequisites = RepricingAuthoringFacts &
  Readonly<{
    goalAdoption: readonly Omit<GoalAdoption, "grades">[];
    presets: readonly RepricingPresetControls[];
    editorDefaults: RepricingEditorDefaults;
  }>;

export async function getRepricingAuthoringFacts(db: PgQueryable, accountId: string): Promise<RepricingAuthoringFacts> {
  const result = await db.query<RepricingAuthoringFacts>(
    `-- #7905 Option A discovers account-wide facts, including withdrawn listings.
     SELECT COALESCE(array_agg(DISTINCT listing.price_currency_code ORDER BY listing.price_currency_code)
       FILTER (WHERE listing.price_currency_code IS NOT NULL), ARRAY[]::text[]) AS "listingCurrencyCodes",
       EXISTS (
         SELECT 1 FROM pricing_market_listing_inputs AS cost_listing
         JOIN pricing_inventory_item_inputs AS inventory
           ON inventory.item_id = cost_listing.inventory_item_id
           AND inventory.seller_account_id = cost_listing.seller_account_id
         WHERE cost_listing.seller_account_id = $1 AND inventory.acquisition_cost_amount IS NOT NULL
       ) AS "hasCostBasis"
     FROM pricing_market_listing_inputs AS listing
     WHERE listing.seller_account_id = $1`,
    [accountId],
  );
  return result.rows[0]!;
}

export async function getRepricingBudget(db: PgQueryable, accountId: string, day: string) {
  const row = (
    await db.query<{ changes_reserved: number }>(
      `SELECT changes_reserved FROM pricing_repricing_daily_change_budgets
     WHERE seller_account_id = $1 AND budget_day = $2::date`,
      [accountId, day],
    )
  ).rows[0];
  return { day, changesUsed: row?.changes_reserved ?? 0 };
}

export type RepricingCategoryRow = Readonly<{ id: string; name: string; status: string; listingCount: number }>;

/** A category a policy can use, with a label no other category of the list has. */
export type RepricingCategory = RepricingCategoryRow & CategoryLabel;

export async function listRepricingCategories(
  db: PgQueryable,
  accountId: string,
): Promise<readonly RepricingCategoryRow[]> {
  return (
    await db.query<RepricingCategoryRow>(
      `SELECT category.category_id AS id, category.name, category.status,
       count(listing.listing_id)::integer AS "listingCount"
     FROM pricing_catalog_category_inputs AS category
     LEFT JOIN pricing_catalog_item_inputs AS catalog_item ON category.category_id = ANY(catalog_item.category_ids)
     LEFT JOIN pricing_market_listing_inputs AS listing
       ON listing.catalog_catalog_item_id = catalog_item.catalog_item_id
       AND listing.seller_account_id = $1 AND listing.status <> 'withdrawn'
     GROUP BY category.category_id ORDER BY category.name, category.category_id`,
      [accountId],
    )
  ).rows;
}

export type RepricingScopePreviewInput = Readonly<{
  accountId: string;
  scope: RepricingPolicyScope;
  excludedListingIds?: readonly string[];
  replacingPolicyId?: string;
}>;
type PolicyCount = Readonly<{ policyId: string; name: string; count: number }>;
export type RepricingScopePreview = Readonly<{
  matching: number;
  governed: number;
  shadowedBy: readonly PolicyCount[];
  takenFrom: readonly PolicyCount[];
}>;

export async function previewRepricingScope(
  db: PgQueryable,
  input: RepricingScopePreviewInput,
): Promise<RepricingScopePreview> {
  const result = await db.query<RepricingScopePreview>(
    `WITH ${repricingCandidateCte}, remaining_assignments AS (${repricingPolicyAssignmentsSql("$2::text")}), matches AS (
       SELECT listing.listing_id, assignment.policy_id, policy.name,
         remaining.policy_id AS remaining_policy_id, remaining_policy.name AS remaining_policy_name,
         (${candidateAssignmentSql}) AND NOT EXISTS (
           SELECT 1 FROM pricing_repricing_halts AS halt
           WHERE halt.seller_account_id = candidate.seller_account_id AND halt.engaged
         ) AS governed
       FROM pricing_market_listing_inputs AS listing CROSS JOIN candidate
       LEFT JOIN pricing_catalog_item_inputs AS catalog_item ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id
       LEFT JOIN pricing_repricing_policy_assignments AS assignment ON assignment.listing_id = listing.listing_id
       LEFT JOIN pricing_repricing_policies AS policy ON policy.policy_id = assignment.policy_id
       LEFT JOIN remaining_assignments AS remaining ON remaining.listing_id = listing.listing_id
       LEFT JOIN pricing_repricing_policies AS remaining_policy ON remaining_policy.policy_id = remaining.policy_id
       WHERE listing.seller_account_id = $1 AND candidate.replacing_policy_id IS NOT DISTINCT FROM $2::text
         AND listing.status <> 'withdrawn' AND ${scopeMatchSql("candidate")}
     ), affected AS (
       SELECT CASE WHEN governed THEN policy_id ELSE remaining_policy_id END AS policy_id,
         CASE WHEN governed THEN name ELSE remaining_policy_name END AS name, governed FROM matches
     ), counts AS (
       SELECT policy_id, name, governed, count(*)::integer AS count FROM affected
       WHERE policy_id IS NOT NULL AND policy_id IS DISTINCT FROM $2::text
       GROUP BY policy_id, name, governed
     ) SELECT (SELECT count(*)::integer FROM matches) AS matching,
       (SELECT count(*)::integer FROM matches WHERE governed) AS governed,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('policyId', policy_id, 'name', name, 'count', count) ORDER BY policy_id)
         FROM counts WHERE NOT governed), '[]'::jsonb) AS "shadowedBy",
       COALESCE((SELECT jsonb_agg(jsonb_build_object('policyId', policy_id, 'name', name, 'count', count) ORDER BY policy_id)
         FROM counts WHERE governed), '[]'::jsonb) AS "takenFrom"`,
    [
      input.accountId,
      input.replacingPolicyId ?? null,
      JSON.stringify({
        sellerAccountId: input.accountId,
        replacingPolicyId: input.replacingPolicyId,
        body: { scope: input.scope, excludedListingIds: input.excludedListingIds ?? [] },
      }),
    ],
  );
  return result.rows[0]!;
}
