import { createCheckpointKey, projectionGroupRowsIncompleteSql } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import contextManifest from "../../../context.json" with { type: "json" };
import {
  evaluateListingEvidencePolicy,
  ListingEvidenceCatalogFactsPendingError,
  LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
  type ListingEvidenceEvaluationFacts,
  type ListingEvidencePolicyEvaluation,
} from "../../listing-evidence-policy/domain/policy";
import {
  createListingEvidenceRequirementSnapshot,
  type ListingEvidenceRequirementSnapshot,
} from "../domain/evidence-requirement-snapshot";
import { ListingItemDetailsLoadingError } from "../domain/listing-error";
import { CATALOG_ITEM_STREAM_PREFIX } from "../integrations/supply/supply-projection";

const catalogItemProjection = "marketplace-catalog-item-projection";
const catalogItemCheckpointKeys = contextManifest.eventSubscriptions
  .filter((subscription) => subscription.projectionName === catalogItemProjection)
  .map((subscription) => createCheckpointKey(subscription));

export type ListingEvidencePolicyEvaluator = Readonly<{
  evaluate(facts: ListingEvidenceEvaluationFacts, at?: string): Promise<ListingEvidencePolicyEvaluation>;
}>;

export type ResolveListingEvidenceRequirementsInput = Readonly<{
  accountId: string;
  catalogItemId: string;
  productId: string;
  selectedOptions: readonly Readonly<{ dimensionId: string; optionId: string }>[];
  gradedItem: boolean;
  priceAmount: string;
  evaluatedAt: string;
  /**
   * Set where the answer puts the Listing on sale or sells it: a rule by Blueprint or Category that cannot be judged
   * yet then throws `ListingItemDetailsLoadingError`. Unset, such a rule is left out.
   */
  requireCatalogFacts?: boolean;
}>;

type ResolverDeps = Readonly<{
  db: PgQueryable;
  listingEvidencePolicyEvaluator?: ListingEvidencePolicyEvaluator;
}>;

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * True while a published item can still miss its Blueprint or a Category: Catalog can assign one after publication, so
 * the row alone cannot tell. The copy is complete once its replay has caught up, unless the item's own stream stopped.
 */
const catalogItemFactsIncompleteSql = `(
         ${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })}
         OR EXISTS (
           SELECT 1
           FROM event_projection_blocked_streams AS stopped
           WHERE stopped.projection_key = ANY($4::text[])
             AND stopped.stream_id = $5
             AND stopped.state IN ('blocked', 'retrying')
         )
       )`;

async function evaluationFacts(
  deps: ResolverDeps,
  input: ResolveListingEvidenceRequirementsInput,
): Promise<ListingEvidenceEvaluationFacts> {
  const catalog = await deps.db.query<{
    blueprint_id: string | null;
    category_ids: unknown;
    status: string | null;
    facts_incomplete: boolean;
  }>(
    `SELECT item.blueprint_id, item.category_ids, item.status, copy.facts_incomplete
       FROM (SELECT ${input.requireCatalogFacts ? catalogItemFactsIncompleteSql : "false"} AS facts_incomplete) AS copy
       LEFT JOIN (
         SELECT blueprint_id, category_ids, status
         FROM marketplace_catalog_items
         WHERE catalog_item_id = $1
       ) AS item ON true`,
    input.requireCatalogFacts
      ? [
          input.catalogItemId,
          "marketplace",
          catalogItemProjection,
          catalogItemCheckpointKeys,
          `${CATALOG_ITEM_STREAM_PREFIX}${input.catalogItemId}`,
        ]
      : [input.catalogItemId],
  );
  const account = await deps.db.query<{ review_count: number; badges: unknown }>(
    `SELECT rating_count_as_seller AS review_count, badges
       FROM marketplace_account_pages
      WHERE account_id = $1`,
    [input.accountId],
  );

  return {
    catalogItemId: input.catalogItemId,
    productId: input.productId,
    blueprintId: catalog.rows[0]?.blueprint_id ?? null,
    categoryIds: stringList(catalog.rows[0]?.category_ids),
    // An item on sale was published once, so a missing or draft row is one whose facts have not arrived either.
    ...(input.requireCatalogFacts &&
    (catalog.rows[0]?.facts_incomplete || (catalog.rows[0]?.status ?? "draft") === "draft")
      ? { catalogFactsPending: true }
      : {}),
    selectedOptions: input.selectedOptions,
    gradedItem: input.gradedItem,
    priceAmount: input.priceAmount,
    seller: {
      reviewCount: Number(account.rows[0]?.review_count ?? 0),
      badgeKeys: stringList(account.rows[0]?.badges),
      riskLevel: null,
    },
  };
}

/** The policy evaluation itself, for a caller that reads more than the Listing Evidence Requirements. */
export async function resolveListingEvidenceEvaluation(
  deps: ResolverDeps,
  input: ResolveListingEvidenceRequirementsInput,
): Promise<ListingEvidencePolicyEvaluation> {
  const facts = deps.listingEvidencePolicyEvaluator
    ? await evaluationFacts(deps, input)
    : {
        catalogItemId: input.catalogItemId,
        productId: input.productId,
        blueprintId: null,
        categoryIds: [],
        selectedOptions: input.selectedOptions,
        gradedItem: input.gradedItem,
        priceAmount: input.priceAmount,
        seller: { reviewCount: 0, badgeKeys: [], riskLevel: null },
      };

  if (deps.listingEvidencePolicyEvaluator) {
    try {
      return await deps.listingEvidencePolicyEvaluator.evaluate(facts, input.evaluatedAt);
    } catch (error) {
      throw error instanceof ListingEvidenceCatalogFactsPendingError ? new ListingItemDetailsLoadingError() : error;
    }
  }
  return evaluateListingEvidencePolicy(LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, facts, {
    policyId: null,
    policyVersion: null,
    effectiveFrom: null,
    effectiveUntil: null,
  });
}

export async function resolveListingEvidenceRequirements(
  deps: ResolverDeps,
  input: ResolveListingEvidenceRequirementsInput,
): Promise<ListingEvidenceRequirementSnapshot> {
  return createListingEvidenceRequirementSnapshot(
    await resolveListingEvidenceEvaluation(deps, input),
    input.evaluatedAt,
  );
}
