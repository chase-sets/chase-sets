import { pricingGoalDefinitions, resolvePricingGoal, type RepricingRule } from "../../repricing-policies/domain/domain";
import { validateParameters, type PricingGoalDefinition } from "../../repricing-policies/domain/goals/registry";
import type { PortfolioListing } from "../../repricing-policies/domain/portfolio/portfolio";
import { usesShippingThreshold } from "../../repricing-policies/domain/guardrails/shipping-threshold-snap";
import {
  evaluateRepricingListing,
  knownGrading,
  matchRepricingRule,
  reachPortfolioAnchor,
  ruleEvidence,
  usesDemandCurve,
  usesExportPrices,
  type RepricingListingEvaluation,
  type RepricingListingEvaluationInput,
  type RepricingMarketInputSnapshot,
  type RepricingPortfolioAssignment,
  type RepricingPortfolioReach,
} from "./evaluate";
import type { RepricingEvaluationSkipReason, RepricingPolicyListingTrace, ShadowGoalTrace } from "./fact";
import type { RepricingEnginePolicyValue } from "./policy";
import type { RepricingRoundInputs, RepricingRoundListing } from "../read-model/queries";

/** Whether a seller's rules read TCGplayer's market price from that seller's own Live export. */
export function readsExportPrices(rules: readonly RepricingRule[]): boolean {
  return rules.some(({ directive }) => usesExportPrices(directive));
}

export function planRepricingRound(
  round: RepricingRoundInputs,
  capturedAt: string,
  policy: RepricingEnginePolicyValue,
): readonly RepricingListingEvaluation[] {
  const entries = round.listings.map((listing) => ({
    listing,
    input: evaluationInput(listing),
    snapshot: listingSnapshot(round, listing, capturedAt, policy),
  }));
  const portfolios = planRoundPortfolios(entries);
  return entries.map(({ input, snapshot }) =>
    evaluateRepricingListing(input, snapshot, undefined, portfolios.get(input.listingId)),
  );
}

/**
 * One Portfolio Plan per policy and portfolio goal anchor in the round,
 * resolved once over every listing whose chain reaches that anchor, then
 * applied to each through its own stages. A plan never spans policies, so one
 * seller's listings never move another's.
 */
function planRoundPortfolios(
  entries: readonly Readonly<{
    listing: RepricingRoundListing;
    input: RepricingListingEvaluationInput;
    snapshot: RepricingMarketInputSnapshot;
  }>[],
): ReadonlyMap<string, RepricingPortfolioAssignment> {
  const groups = new Map<
    string,
    { reach: RepricingPortfolioReach; members: { listingId: string; reach: RepricingPortfolioReach }[] }
  >();
  for (const { listing, input, snapshot } of entries) {
    const reach = reachPortfolioAnchor(input, snapshot);
    if (reach === null) continue;
    const parameters = Object.entries(reach.parameters).sort(([left], [right]) => (left < right ? -1 : 1));
    const key = JSON.stringify([listing.policyId, reach.currencyCode, reach.goal.id, reach.goal.version, parameters]);
    const group = groups.get(key) ?? { reach, members: [] };
    group.members.push({ listingId: listing.listingId, reach });
    groups.set(key, group);
  }
  const assignments = new Map<string, RepricingPortfolioAssignment>();
  for (const { reach, members } of groups.values()) {
    const plan = reach.goal.solvePortfolio!({
      currencyCode: reach.currencyCode,
      listings: members.map(
        ({ listingId, reach: member }): PortfolioListing => ({
          listingId,
          currentPriceAmount: member.currentPriceAmount,
          curve: member.curve,
          constraint: member.constraint,
        }),
      ),
      parameters: reach.parameters,
    });
    const results = new Map(plan.listings.map((result) => [result.listingId, result]));
    for (const { listingId, reach: member } of members)
      assignments.set(listingId, {
        planId: plan.planId,
        anchorIndex: member.anchorIndex,
        result: results.get(listingId)!,
      });
  }
  return assignments;
}

/** Live-only evidence, separate from the incumbent plan consumed by every money path. */
export function planRepricingShadows(
  round: RepricingRoundInputs,
  capturedAt: string,
  policy: RepricingEnginePolicyValue,
): ReadonlyMap<string, readonly ShadowGoalTrace[]> {
  const shadows = pricingGoalDefinitions().filter((goal) => goal.lifecycle === "shadow");
  const traces = new Map<string, readonly ShadowGoalTrace[]>();
  if (shadows.length === 0) return traces;
  for (const listing of round.listings) {
    const entries = evaluateShadowGoals(
      evaluationInput(listing),
      listingSnapshot(round, listing, capturedAt, policy),
      shadows,
    );
    if (entries.length > 0) traces.set(listing.listingId, entries);
  }
  return traces;
}

export function evaluateShadowGoals(
  listing: RepricingListingEvaluationInput,
  snapshot: RepricingMarketInputSnapshot,
  definitions: readonly PricingGoalDefinition[],
): readonly ShadowGoalTrace[] {
  const shadows = definitions.filter((goal) => goal.lifecycle === "shadow");
  if (shadows.length === 0) return [];
  const match = matchRepricingRule(listing, snapshot);
  if (match === null) return [];
  return match.rule.directive.anchorChain.flatMap((anchor, anchorIndex): ShadowGoalTrace[] => {
    if (anchor.source !== "curve-objective") return [];
    const shadow = shadows.find((goal) => goal.id === anchor.goalId);
    if (!shadow) return [];
    const identity = { goalId: shadow.id, goalVersion: shadow.version, anchorIndex };
    if (validateParameters(shadow.parameterSchema, anchor.parameters).kind === "rejected") {
      return [
        {
          ...identity,
          curveVersion: null,
          targetPriceAmount: null,
          action: null,
          skipReason: null,
          anchor: null,
          flags: [],
          skipped: "parameters-incompatible",
        },
      ];
    }
    const rules = listing.rules.map((rule, ruleIndex) =>
      ruleIndex !== match.ruleIndex
        ? rule
        : {
            ...rule,
            directive: {
              ...rule.directive,
              anchorChain: rule.directive.anchorChain.map((candidate, index) =>
                index === anchorIndex ? { ...anchor, goalVersion: shadow.version } : candidate,
              ),
            },
          },
    );
    const {
      targetPriceAmount,
      action,
      skipReason,
      anchor: resolvedAnchor,
      flags,
    } = evaluateRepricingListing({ ...listing, rules }, snapshot, anchorIndex);
    return [
      {
        ...identity,
        curveVersion: ruleEvidence(match.rule.directive, snapshot).demandCurve?.version ?? null,
        targetPriceAmount,
        action,
        skipReason,
        anchor: resolvedAnchor,
        flags,
        skipped: null,
      },
    ];
  });
}

/** Where the Demand Curve of the rule that matched a listing (`ruleIndex`) comes from, if that rule reads one. */
export function demandCurveSource(
  round: Pick<RepricingRoundInputs, "sellerMarketCurves" | "demandCurve">,
  { listingId, grading, rules }: Pick<RepricingRoundListing, "listingId" | "grading" | "rules">,
  ruleIndex: number,
): RepricingPolicyListingTrace["marketSource"] {
  const matched = knownGrading(grading) ? rules.slice(ruleIndex, ruleIndex + 1) : [];
  if (!readsDemandCurve(matched)) return undefined;
  if (round.sellerMarketCurves?.has(listingId)) return "seller-tcgplayer";
  // A rule with a TCGplayer floor reads no curve but the seller's own.
  return round.demandCurve && !readsExportPrices(matched) ? "chase-sets-baseline" : undefined;
}

export function readsDemandCurve(rules: readonly RepricingRule[]): boolean {
  return rules.some(({ directive }) => usesDemandCurve(directive));
}

/** One listing in a preview. `unlimitedTargetAmount` is there when the movement limit holds its price back. */
export type RepricingPreview = Readonly<{
  evaluation: RepricingListingEvaluation;
  draft: boolean;
  unlimitedTargetAmount?: string;
}>;

/**
 * A round for a preview, which prices drafts too. They are planned on their own, so that a Portfolio Plan gives the
 * listings on sale the prices a live round would give them.
 */
export function planRepricingPreview(
  round: RepricingRoundInputs,
  capturedAt: string,
  policy: RepricingEnginePolicyValue,
): readonly RepricingPreview[] {
  return [false, true].flatMap((draft) => {
    const listings = round.listings.filter(({ listingStatus }) => (listingStatus === "draft") === draft);
    const evaluations = planRepricingRound({ ...round, listings }, capturedAt, policy);
    const unlimited = planUnlimitedTargets({ ...round, listings }, evaluations, capturedAt, policy);
    return evaluations.map((evaluation) => {
      const unlimitedTargetAmount = unlimited.get(evaluation.listingId);
      return { evaluation, draft, ...(unlimitedTargetAmount === undefined ? {} : { unlimitedTargetAmount }) };
    });
  });
}

/** The target each price held back by its movement limit would have without that limit: the same round again. */
function planUnlimitedTargets(
  round: RepricingRoundInputs,
  evaluations: readonly RepricingListingEvaluation[],
  capturedAt: string,
  policy: RepricingEnginePolicyValue,
): ReadonlyMap<string, string> {
  const limited = new Set(evaluations.filter(({ clamps }) => clamps.maxMove).map(({ listingId }) => listingId));
  if (limited.size === 0) return new Map();
  const unlimited = round.listings.map((listing) => ({
    ...listing,
    rules: listing.rules.map((rule) => ({ ...rule, directive: { ...rule.directive, maxMovePercent: null } })),
  }));
  return new Map(
    planRepricingRound({ ...round, listings: unlimited }, capturedAt, policy).flatMap(
      ({ listingId, targetPriceAmount }) =>
        limited.has(listingId) && targetPriceAmount !== null ? [[listingId, targetPriceAmount] as const] : [],
    ),
  );
}

/**
 * Whether the listing's matched goal or guardrail requires Economics.
 * Rule matching reads only listing and market
 * inputs, never the Economics being decided.
 */
export function requiresGoalEconomics(
  round: RepricingRoundInputs,
  listing: RepricingRoundListing,
  capturedAt: string,
  policy: RepricingEnginePolicyValue,
): boolean {
  if (!listing.rules.some(holdsEconomicsGoal)) return false;
  const match = matchRepricingRule(evaluationInput(listing), listingSnapshot(round, listing, capturedAt, policy));
  return match !== null && holdsEconomicsGoal(match.rule);
}

function holdsEconomicsGoal(rule: RepricingRule): boolean {
  if (rule.directive.guardrails?.some(usesShippingThreshold)) return true;
  return rule.directive.anchorChain.some((anchor) => {
    if (anchor.source !== "curve-objective") return false;
    const goal = resolvePricingGoal(anchor.goalId, anchor.goalVersion);
    return goal?.lifecycle === "selectable" && goal.requiresEconomics;
  });
}

function listingSnapshot(
  round: RepricingRoundInputs,
  listing: RepricingRoundListing,
  capturedAt: string,
  policy: RepricingEnginePolicyValue,
): RepricingMarketInputSnapshot {
  return {
    catalogItemId: listing.catalogItemId,
    productId: listing.productId,
    capturedAt,
    hardAskOutlierPriceRatio: policy.hardAskOutlierPriceRatio,
    marketEstimate: round.marketEstimate,
    recentSales: round.recentSales,
    competingAsks: round.competingAsks,
    demandCurve: round.sellerMarketCurves?.get(listing.listingId) ?? round.demandCurve,
    ...(round.sellerMarketCurves?.has(listing.listingId) ? { sellerCurve: true } : {}),
    ...(round.floorEvidence ? { floorEvidence: round.floorEvidence.get(listing.listingId) ?? null } : {}),
    economics: listing.economics,
    economicsRevision: listing.economicsRevision,
    shippingBaskets: listing.shippingBaskets,
    ...(round.exportPrices ? { exportPrices: round.exportPrices.get(listing.listingId) ?? null } : {}),
    ...(round.keptForEbay?.has(listing.listingId) ? { keptForEbay: true } : {}),
  };
}

function evaluationInput(listing: RepricingRoundListing): RepricingListingEvaluationInput {
  return {
    listingId: listing.listingId,
    sellerAccountId: listing.sellerAccountId,
    currentPriceAmount: listing.priceAmount,
    currentPriceCurrencyCode: listing.priceCurrencyCode,
    currentPriceSourceVersion: listing.listingVersion,
    quantityCap: listing.quantityCap,
    categoryIds: listing.categoryIds,
    grading: listing.grading,
    createdAt: listing.createdAt,
    costBasisAmount: listing.costBasisAmount,
    costBasisCurrencyCode: listing.costBasisCurrencyCode,
    rules: listing.rules,
  };
}

/**
 * Records the listing beside its evaluation: its quantity, and the currency its price was in, which a
 * changed price was applied in. A listing without a currency records none rather than a guess.
 */
export function withListingSnapshot<Trace extends RepricingPolicyListingTrace>(
  trace: Trace,
  listing: Pick<RepricingRoundListing, "quantityCap" | "priceCurrencyCode">,
): Trace {
  return {
    ...trace,
    quantity: listing.quantityCap,
    ...(listing.priceCurrencyCode === null ? {} : { priceCurrencyCode: listing.priceCurrencyCode }),
  };
}

export function traceFromEvaluation(
  evaluation: RepricingListingEvaluation,
  outcome: RepricingPolicyListingTrace["outcome"],
  skipReason: RepricingEvaluationSkipReason | null,
  marketSource?: RepricingPolicyListingTrace["marketSource"],
): RepricingPolicyListingTrace {
  return {
    listingId: evaluation.listingId,
    currentPriceAmount: evaluation.currentPriceAmount,
    targetPriceAmount: evaluation.targetPriceAmount,
    ruleIndex: evaluation.ruleIndex,
    anchor: evaluation.anchor,
    exhaustedAnchors: evaluation.exhaustedAnchors,
    clamps: evaluation.clamps,
    ...(marketSource ? { marketSource } : {}),
    ...(evaluation.shippingThresholdSnap ? { shippingThresholdSnap: evaluation.shippingThresholdSnap } : {}),
    flags: evaluation.flags,
    ...(evaluation.portfolioPlanId === undefined ? {} : { portfolioPlanId: evaluation.portfolioPlanId }),
    outcome,
    skipReason,
  };
}
