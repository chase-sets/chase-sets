import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { centsToMoneyAmount, moneyToCents, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { EconomicsServices } from "../../economics/api/services";
import { TermsNotRecordedError, type TermsWaitReason } from "../../economics/domain/recorded-terms";
import type { RepricingRule } from "../../repricing-policies/domain/domain";
import { planRepricingRound } from "../domain/round";
import type { RepricingEnginePolicyValue } from "../domain/policy";
import {
  loadRepricingRoundInputsPage,
  RepricingEconomicsResolveError,
  repricingProductKey,
  type RepricingRoundInputs,
  type RepricingRoundListing,
} from "../read-model/queries";
import type { SellerMarketCurvePolicies } from "../read-model/seller-market-curve";
import type { ChannelUnitsSoldTogetherReader } from "../read-model/channel-units-sold-together";
import type { OwnMarketNamesReader } from "../read-model/seller-market-names";

/** Stock a seller has not listed yet, under the listing id it would be created with. */
export type UnlistedStock = Readonly<{
  listingId: string;
  inventoryItemId: string;
  catalogItemId: string;
  productId: string;
  grading: "graded" | "raw" | null;
  quantity: number;
}>;

/** What the seller's rules, or without rules the current market price, would list the stock at. */
export type OpeningPrice = Readonly<{ listingId: string }> &
  (
    | Readonly<{ amount: string; currencyCode: string; basis: "rules" | "market" }>
    | Readonly<{ amount: null; currencyCode: string | null; reason: "no-market-price" | "rules-set-no-price" }>
  );

/** No item has a price yet: a rule of the seller needs fees that Commercial Terms has not recorded. Ask again later. */
export type OpeningPricesWait = Readonly<{ waitsFor: TermsWaitReason }>;

export type OpeningPriceServices = Readonly<{
  /** At most 500 items; one result per item, in the order given, or none of them while the seller's fees are missing. */
  priceUnlistedStock: (
    input: Readonly<{ sellerAccountId: string; items: readonly UnlistedStock[] }>,
  ) => Promise<readonly OpeningPrice[] | OpeningPricesWait>;
}>;

type AssignedPolicy = Readonly<{
  policy_id: string;
  scope_kind: "all-listings" | "catalog-filter";
  scope_category_ids: readonly string[] | null;
  policy_revision: string;
  rules: readonly RepricingRule[] | string;
  max_changes_per_day: number;
}>;

/** Stands in for the price an unlisted item does not have; no policy output is measured against it. */
const NO_CURRENT_PRICE = "0.01";

/**
 * Prices unlisted stock with the same round the engine runs for listings, so the price a seller
 * confirms is the one their policy would have set. Nothing here records a round or changes a price.
 *
 * The seller's own listings of the same product take no part, so a portfolio goal, which weighs copies against each
 * other, may move the price in the engine's next round.
 */
export function createOpeningPriceServices(
  deps: Readonly<{
    db: PgQueryable;
    economics: Pick<EconomicsServices, "resolveFromRecordedTerms">;
    resolvePolicy: () => Promise<RepricingEnginePolicyValue>;
    resolveSellerMarketPolicies: () => Promise<SellerMarketCurvePolicies>;
    sellerMarketNames?: OwnMarketNamesReader | undefined;
    channelUnitsSoldTogether?: ChannelUnitsSoldTogetherReader | undefined;
  }>,
): OpeningPriceServices {
  return {
    priceUnlistedStock: async ({ sellerAccountId, items }) => {
      if (items.length === 0) return [];
      const [policies, facts, policy, sellerMarketPolicies] = await Promise.all([
        listAssignablePolicies(deps.db, sellerAccountId),
        readStockFacts(deps.db, sellerAccountId, items),
        deps.resolvePolicy(),
        deps.resolveSellerMarketPolicies(),
      ]);
      const capturedAt = new Date().toISOString();
      const proposed = items.flatMap((item): RepricingRoundListing[] => {
        const categoryIds = facts.categories.get(item.catalogItemId) ?? [];
        // Policies arrive most specific first, so the first that covers the item is the one it will be assigned.
        const assigned = policies.find(
          (candidate) =>
            candidate.scope_kind === "all-listings" ||
            candidate.scope_category_ids?.some((categoryId) => categoryIds.includes(categoryId)),
        );
        if (!assigned) return [];
        const rules: readonly RepricingRule[] =
          typeof assigned.rules === "string" ? JSON.parse(assigned.rules) : assigned.rules;
        const cost = facts.costs.get(item.inventoryItemId);
        return [
          {
            listingId: item.listingId,
            sellerAccountId,
            inventoryItemId: item.inventoryItemId,
            catalogItemId: item.catalogItemId,
            productId: item.productId,
            priceAmount: NO_CURRENT_PRICE,
            priceCurrencyCode: rules[0]?.directive.currencyCode?.trim().toUpperCase() ?? null,
            quantityCap: item.quantity,
            listingVersion: 1,
            listingStatus: "active",
            pauseReason: null,
            categoryIds,
            grading: item.grading,
            createdAt: capturedAt,
            costBasisAmount: cost?.amount ?? null,
            costBasisCurrencyCode: cost?.currencyCode ?? null,
            policyId: assigned.policy_id,
            policyRevision: assigned.policy_revision,
            // A move limit is measured from a current price, and this item has none.
            rules: rules.map((rule) => ({ ...rule, directive: { ...rule.directive, maxMovePercent: null } })),
            maxChangesPerDay: assigned.max_changes_per_day,
            economics: null,
          },
        ];
      });
      const rounds = await loadRepricingRoundInputsPage(deps.db, {
        products: items,
        proposedListings: proposed,
        capturedAt,
        policy,
        sellerMarketPolicies,
        economics: { resolve: deps.economics.resolveFromRecordedTerms },
        ...(deps.sellerMarketNames ? { sellerMarketNames: deps.sellerMarketNames } : {}),
        ...(deps.channelUnitsSoldTogether ? { channelUnitsSoldTogether: deps.channelUnitsSoldTogether } : {}),
      }).catch((error: unknown) => {
        const cause = error instanceof RepricingEconomicsResolveError ? error.cause : null;
        if (cause instanceof TermsNotRecordedError) return { waitsFor: cause.reason };
        throw error;
      });
      if ("waitsFor" in rounds) return rounds;
      const priced = new Map<string, OpeningPrice>();
      for (const round of rounds.values()) {
        const listings = round.listings.map((listing) => ({ ...listing, priceAmount: startingAmount(round, listing) }));
        for (const [index, evaluation] of planRepricingRound({ ...round, listings }, capturedAt, policy).entries()) {
          const currencyCode = listings[index]!.priceCurrencyCode;
          const cents = evaluation.targetPriceAmount === null ? 0n : moneyToCents(evaluation.targetPriceAmount);
          priced.set(
            evaluation.listingId,
            cents > 0n && currencyCode !== null
              ? { listingId: evaluation.listingId, amount: centsToMoneyAmount(cents), currencyCode, basis: "rules" }
              : { listingId: evaluation.listingId, amount: null, currencyCode, reason: "rules-set-no-price" },
          );
        }
      }
      return items.map(
        (item) =>
          priced.get(item.listingId) ??
          marketOpeningPrice(item.listingId, rounds.get(repricingProductKey(item))!, capturedAt),
      );
    },
  };
}

/** Portfolio goals weigh a price against the current one, so they start from what the market says. */
function startingAmount(round: RepricingRoundInputs, listing: RepricingRoundListing): string {
  const amounts = [
    ...(round.marketEstimate ? [round.marketEstimate] : []),
    ...round.competingAsks.filter((ask) => ask.sellerAccountId !== listing.sellerAccountId),
  ];
  const market = amounts.find(({ currencyCode }) => currencyCode?.toUpperCase() === listing.priceCurrencyCode);
  return market && (tryMoneyToCents(market.amount) ?? 0n) > 0n ? market.amount : listing.priceAmount;
}

function marketOpeningPrice(listingId: string, round: RepricingRoundInputs, capturedAt: string): OpeningPrice {
  const estimate = round.marketEstimate;
  const cents = estimate ? (tryMoneyToCents(estimate.amount) ?? 0n) : 0n;
  return estimate && cents > 0n && Date.parse(estimate.freshUntil) >= Date.parse(capturedAt)
    ? { listingId, amount: centsToMoneyAmount(cents), currencyCode: estimate.currencyCode, basis: "market" }
    : { listingId, amount: null, currencyCode: null, reason: "no-market-price" };
}

/**
 * The seller's policies that can cover a listing nobody has created yet, in the precedence
 * `pricing_repricing_policy_assignments` gives them. A listing set names existing listings only. A halt is no
 * reason to leave a policy out, unlike there: it stops price changes, and without its policy an item would open at
 * the market price, below the seller's own floor.
 */
async function listAssignablePolicies(db: PgQueryable, sellerAccountId: string): Promise<readonly AssignedPolicy[]> {
  const result = await db.query<AssignedPolicy>(
    `SELECT policy.policy_id, policy.scope_kind, policy.scope_category_ids,
       policy.updated_at::text AS policy_revision, policy.rules, policy.max_changes_per_day
     FROM pricing_repricing_policies AS policy
     WHERE policy.seller_account_id = $1 AND policy.status = 'active'
       AND policy.scope_kind IN ('all-listings', 'catalog-filter')
     ORDER BY CASE policy.scope_kind WHEN 'catalog-filter' THEN 1 ELSE 0 END DESC,
       policy.updated_at DESC, policy.policy_id DESC`,
    [sellerAccountId],
  );
  return result.rows;
}

async function readStockFacts(db: PgQueryable, sellerAccountId: string, items: readonly UnlistedStock[]) {
  const [catalog, inventory] = await Promise.all([
    db.query<{ catalog_item_id: string; category_ids: readonly string[] | null }>(
      `SELECT catalog_item.catalog_item_id, catalog_item.category_ids
       FROM pricing_catalog_item_inputs AS catalog_item
       WHERE catalog_item.catalog_item_id = ANY($1::text[])`,
      [[...new Set(items.map((item) => item.catalogItemId))]],
    ),
    db.query<{ item_id: string; amount: string | null; currency_code: string | null }>(
      `SELECT inventory.item_id, inventory.acquisition_cost_amount::text AS amount,
         inventory.acquisition_cost_currency_code AS currency_code
       FROM pricing_inventory_item_inputs AS inventory
       WHERE inventory.seller_account_id = $1 AND inventory.item_id = ANY($2::text[])`,
      [sellerAccountId, items.map((item) => item.inventoryItemId)],
    ),
  ]);
  return {
    categories: new Map(catalog.rows.map((row) => [row.catalog_item_id, row.category_ids ?? []])),
    costs: new Map(inventory.rows.map((row) => [row.item_id, { amount: row.amount, currencyCode: row.currency_code }])),
  };
}
