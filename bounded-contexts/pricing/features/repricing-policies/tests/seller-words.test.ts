import { hasTranslation } from "@chase-sets/localization";
import { describe, expect, it } from "vitest";
import { repricingActivityFilters } from "../../repricing-engine/api/activity";
import type { RepricingAnchorTrace, RepricingClampTrace } from "../../repricing-engine/domain/evaluate";
import type { RepricingEvaluationSkipReason, RepricingPolicyListingTrace } from "../../repricing-engine/domain/fact";
import { pricingGoalDefinitions } from "../domain/domain";

// The marketplace builds these keys from the codes Pricing sends, and shows the code itself when a
// key is missing. A new code fails to compile here until it is listed, and fails below until it has
// English words. A new activity filter also goes into `FILTERS` in the marketplace's
// `repricing_policy.rs`.
const skipReasons = {
  "within-tolerance": true,
  "anchor-chain-exhausted": true,
  "terminal-hold": true,
  "terminal-pause": true,
  "terminal-notify-only": true,
  "currency-input-incomplete-or-mismatched": true,
  "budget-exhausted": true,
  "manual-edit-conflict": true,
  "domain-no-op": true,
  "policy-precondition-failed": true,
  "spiral-breaker-frozen": true,
  "resume-hysteresis": true,
  "repause-cooldown": true,
  "command-error": true,
  "hopeless-forecast-hold": true,
  "listed-on-ebay": true,
} as const satisfies Record<RepricingEvaluationSkipReason, true>;

const outcomes = {
  changed: true,
  skipped: true,
  "pause-requested": true,
  "notify-only": true,
} as const satisfies Record<RepricingPolicyListingTrace["outcome"], true>;

const clamps = {
  floor: true,
  ceiling: true,
  maxMove: true,
  evidenceFloor: true,
  tcgplayerLow: true,
} as const satisfies Record<keyof RepricingClampTrace, true>;

// A new starting price also goes into `anchor` in the marketplace's `views/repricing_page.rs`,
// which says "None" for one it does not know.
const startingPrices = {
  "market-estimate": ["stratum.marketEstimate", "stratum.marketEstimateNoManualListings"],
  "hard-ask": ["stratum.lowestManualListing", "stratum.manualListingPercentile"],
  "any-ask": ["stratum.lowestAnyListing", "stratum.lowestAnyListingBandFloor"],
  "last-sold": ["stratum.lastSold"],
  "curve-objective": ["anchor.goalSolved"],
  "tcgplayer-market-price": ["stratum.tcgplayerMarketPrice"],
  "tcgplayer-low-price": ["stratum.tcgplayerLowPrice"],
} as const satisfies Record<RepricingAnchorTrace["stratum"], readonly string[]>;

const ownFilters = ["changed", "paused-for-missing-input", "floor-binding", "spiral-breaker"];

const camel = (code: string) => code.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
const withoutWords = (prefix: string, codes: readonly string[]) =>
  codes.map((code) => `pricing.features.${prefix}.${code}`).filter((key) => !hasTranslation(key));

describe("the words a seller reads for Pricing's codes", () => {
  it("exist for every outcome, skip reason and limit an evaluation records", () => {
    const activity = "repricingPolicies.ui.activity";
    expect(withoutWords(`${activity}.outcome`, Object.keys(outcomes).map(camel))).toEqual([]);
    expect(withoutWords(`${activity}.skip`, Object.keys(skipReasons).map(camel))).toEqual([]);
    expect(withoutWords(`${activity}.clamp`, Object.keys(clamps))).toEqual([]);
  });

  it("exist for every activity filter: each skip reason and the filters of their own", () => {
    expect(repricingActivityFilters).toEqual([ownFilters[0], ...Object.keys(skipReasons), ...ownFilters.slice(1)]);
    expect(withoutWords("repricingPolicies.ui.activity.filterName", ownFilters.map(camel))).toEqual([]);
  });

  it("exist for every starting price a listing can be priced from", () => {
    expect(withoutWords("repricingPolicies.ui.activity", Object.values(startingPrices).flat())).toEqual([]);
  });

  it("exist for every registered goal, on a policy and in Pricing Health", () => {
    const goals = pricingGoalDefinitions().map((goal) => goal.id);
    expect(goals.length).toBeGreaterThan(0);
    expect(withoutWords("repricingPolicies.ui.goal", goals.map(camel))).toEqual([]);
    expect(withoutWords("pricingHealth.goals.label", goals)).toEqual([]);
  });
});
