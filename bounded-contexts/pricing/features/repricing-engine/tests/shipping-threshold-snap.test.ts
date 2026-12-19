import { describe, expect, it, vi } from "vitest";
import { resolvedGoalEconomics } from "../../repricing-policies/tests/fixtures/goal-economics";
import { initialRepricingPolicyState, type RepricingRuleDirective } from "../../repricing-policies/domain/domain";
import { reviseShippingTerms } from "../../repricing-policies/api/shipping-terms";
import { loadRepricingRoundInputs } from "../read-model/queries";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "../domain/policy";
import { validateRepricingDryRunBody } from "../api/dry-run";
import { withShippingBenefit } from "../api/shipping-benefit";
import { evaluateRepricingListing, type RepricingMarketInputSnapshot } from "../domain/evaluate";
import { readsDemandCurve, traceFromEvaluation, withListingSnapshot } from "../domain/round";
import { dryRunBody } from "./dry-run-fixture";
import {
  freshUntil,
  goalDirective,
  goalListing,
  goalSnapshot,
  parityCurve,
  typicalFeeTerms,
} from "./curve-objective-fixture";

const settings = {
  kind: "shipping-threshold-snap",
  thresholdsCents: [600],
  netCostCents: [0, 100],
  minimumSamples: 20,
  rangeBps: 1000,
} as const;
const curve = {
  version: 7,
  currencyCode: "USD",
  freshUntil,
  points: ["5.99", "6.60"].map((priceAmount, index) => ({
    ...parityCurve.points[0]!,
    priceAmount,
    percentile: index * 100,
    supplyStatus: "observed" as const,
    buyerArrivalIntervalDays: null,
    storeWinShare: null,
    medianSellDays: 4,
  })),
};
const economics = resolvedGoalEconomics(
  {
    ...typicalFeeTerms,
    platformFeeRelativeBps: 0,
    sellerHandlingRelativeBps: 0,
    platformFeeFixedPerUnitAmount: "0.00",
    sellerHandlingFixedPerUnitAmount: "0.00",
  },
  0,
);
const baskets = (units = 20, remainingCents = 0) => ({
  sellerAccountId: "acc_goal",
  currencyCode: "USD",
  version: "basket-v1",
  samples: [{ unitCents: 600, remainingCents, units }],
});
const directive = (overrides: Partial<RepricingRuleDirective> = {}) =>
  goalDirective({ anchorChain: [{ source: "market-estimate" }], guardrails: [settings], ...overrides });
const evaluate = (
  amount: string,
  input: Partial<RepricingMarketInputSnapshot> = {},
  overrides: Partial<RepricingRuleDirective> = {},
) =>
  evaluateRepricingListing(
    goalListing(directive(overrides)),
    goalSnapshot({
      economics,
      economicsRevision: "economics-v1",
      demandCurve: curve,
      shippingBaskets: baskets(),
      marketEstimate: { amount, currencyCode: "USD", freshUntil },
      ...input,
    }),
  );

describe("seller shipping thresholds", () => {
  it("uses current matched order costs, not stale values, and holds when a refund takes a band below 20 orders", () => {
    const observations = Array.from({ length: 40 }, (_, i) => ({
      subtotal: i < 20 ? 599 : 600,
      netCents: i < 20 ? 0 : 100,
    }));
    const shippingBaskets = { ...baskets(), observations, observedSamples: baskets().samples };
    const automatic = { ...settings, costSource: "orders", netCostCents: [] } as const;
    const run = () => evaluate("6.10", { shippingBaskets }, { guardrails: [automatic] });
    expect(
      evaluate(
        "6.10",
        { shippingBaskets: { ...shippingBaskets, observedSamples: baskets(19).samples } },
        { guardrails: [automatic] },
      ).targetPriceAmount,
    ).toBe("6.10");
    expect(run()).toMatchObject({
      targetPriceAmount: "5.99",
      shippingThresholdSnap: { policy: { expectedCost: 1 }, candidate: { expectedCost: 0 } },
    });
    expect(
      evaluate("6.10", { shippingBaskets }, { guardrails: [{ ...settings, netCostCents: [0, 0] }] }).targetPriceAmount,
    ).toBe("6.10");
    observations.pop();
    expect(run()).toMatchObject({
      targetPriceAmount: "6.10",
      shippingThresholdSnap: { reason: "insufficient-samples" },
    });
    expect(evaluate("6.10", {}, { guardrails: [automatic] }).targetPriceAmount).toBe("6.10");
    const validate = (guard: typeof automatic | (typeof settings & { costSource: "orders" })) =>
      validateRepricingDryRunBody(
        { ...dryRunBody, rules: [{ conditions: [], directive: directive({ guardrails: [guard] }) }] },
        "acc_goal",
      );
    expect(validate(automatic).rules[0]!.directive.guardrails).toEqual([automatic]);
    expect(() => validate({ ...settings, costSource: "orders" })).toThrow();
  });
  it("never drops an $11.50 policy price to $5.99 on new $6 terms even if it would sell much faster", () => {
    const { rules } = reviseShippingTerms(
      { ...initialRepricingPolicyState, ...dryRunBody, name: "Standard" },
      { revision: 1, ruleIndex: 0, enabled: true, threshold: "6.00", costBelow: "0", costAbove: "1" },
    );
    const points = curve.points.map((point, i) => ({
      ...point,
      priceAmount: i ? "11.50" : "5.99",
      medianSellDays: i ? 100 : 1,
    }));
    const inputs = { demandCurve: { ...curve, points }, economics: resolvedGoalEconomics(typicalFeeTerms, 0.05) };
    expect(evaluate("11.50", inputs, { guardrails: [{ ...settings, rangeBps: 10_000 }] }).targetPriceAmount).toBe(
      "5.99",
    );
    expect(evaluate("11.50", inputs, rules[0]!.directive).targetPriceAmount).toBe("11.50");
  });
  it("distinguishes faster sales from shipping savings and never rounds sub-cent gains up", () => {
    const points = curve.points.map((point, i) => ({ ...point, medianSellDays: i ? 100 : 1 }));
    const inputs = { demandCurve: { ...curve, points }, economics: resolvedGoalEconomics(typicalFeeTerms, 0.05) };
    const faster = evaluate("6.60", inputs, { guardrails: [{ ...settings, netCostCents: [0, 0] }] });
    expect(withShippingBenefit(traceFromEvaluation(faster, "changed", null))).toMatchObject({
      shippingBenefit: { reason: "faster-sale" },
    });
    expect(withShippingBenefit(traceFromEvaluation(evaluate("6.60", inputs), "changed", null))).toMatchObject({
      shippingBenefit: { reason: "both" },
    });
    const small = evaluate("6.10", {
      shippingBaskets: {
        ...baskets(),
        samples: [
          { unitCents: 600, remainingCents: 0, units: 23 },
          { unitCents: 600, remainingCents: 1, units: 177 },
        ],
      },
    });
    expect(withShippingBenefit(traceFromEvaluation(small, "changed", null))).toMatchObject({
      shippingBenefit: { reason: "shipping", estimatedGain: null },
    });
  });
  it("reads the curve for another guard but no economics, shipping evidence or baskets for a disabled comparison", async () => {
    const rule = directive({
      guardrails: [
        { ...settings, enabled: false },
        { kind: "market-evidence-floor", percentOfEstimate: 75 },
      ],
    });
    const listing = goalListing(rule);
    expect(readsDemandCurve(listing.rules)).toBe(true);
    const snapshot = goalSnapshot({ marketEstimate: { amount: "6.10", currencyCode: "USD", freshUntil } });
    const evidence = vi.fn(() => baskets());
    const result = evaluateRepricingListing(listing, {
      ...snapshot,
      get shippingBaskets() {
        return evidence();
      },
    });
    expect(result.targetPriceAmount).toBe("6.10");
    expect(evidence).not.toHaveBeenCalled();
    const query = vi.fn(async (_sql: string) => ({ rows: [] }));
    const resolve = vi.fn(async () => {
      throw new Error("unexpected economics read");
    });
    const product = { catalogItemId: snapshot.catalogItemId, productId: snapshot.productId };
    await loadRepricingRoundInputs(
      { query },
      {
        product,
        capturedAt: snapshot.capturedAt,
        policy: REPRICING_ENGINE_LAUNCH_POLICY_VALUE,
        economics: { resolve },
        capturedAsks: [],
        ownAuthority: {
          ...listing,
          ...product,
          inventoryItemId: "inv_goal",
          priceAmount: listing.currentPriceAmount,
          priceCurrencyCode: "USD",
          listingVersion: 1,
          listingStatus: "active",
          pauseReason: null,
          policyId: "policy_goal",
          policyRevision: "1",
          maxChangesPerDay: 10,
          costBasisCurrencyCode: null,
          economics: null,
        },
      },
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => sql.includes("WITH candidates AS MATERIALIZED"))).toBe(false);
  });
  it("uses entered terms by default, but never calculates a benefit after opt-out", () => {
    const trace = traceFromEvaluation(evaluate("6.10"), "changed", null);
    expect(withShippingBenefit(trace)).toMatchObject({
      shippingBenefit: { threshold: "6.00", estimatedGain: "0.89", reason: "shipping" },
    });
    const guardrails = [{ ...settings, enabled: false }];
    const disabled = evaluate("6.10", {}, { guardrails });
    expect(readsDemandCurve([{ conditions: [], directive: directive({ guardrails }) }])).toBe(false);
    expect(disabled.targetPriceAmount).toBe("6.10");
    expect(disabled.shippingThresholdSnap).toBeUndefined();
    expect(withShippingBenefit(traceFromEvaluation(disabled, "changed", null))).not.toHaveProperty("shippingBenefit");
  });
  it("records the currency a changed price was applied in, and none for a listing without one", () => {
    const trace = traceFromEvaluation(evaluate("6.10"), "changed", null);
    expect(withListingSnapshot(trace, { quantityCap: 2, priceCurrencyCode: "USD" })).toEqual({
      ...trace,
      quantity: 2,
      priceCurrencyCode: "USD",
    });
    const unpriced = withListingSnapshot(trace, { quantityCap: 1, priceCurrencyCode: null });
    expect(unpriced).toEqual({ ...trace, quantity: 1 });
    expect(unpriced).not.toHaveProperty("priceCurrencyCode");
  });
  it("shows the saving on a held matching price, never on an unapplied target or a losing price", () => {
    const trace = traceFromEvaluation(evaluate("6.10"), "skipped", "within-tolerance");
    const held = { ...trace, currentPriceAmount: "5.99" };
    expect(withShippingBenefit(held)).toHaveProperty("shippingBenefit");
    for (const other of [
      { ...trace, currentPriceAmount: "6.00" },
      { ...held, skipReason: "budget-exhausted" as const },
      { ...held, targetPriceAmount: "6.11" },
      traceFromEvaluation(evaluate("6.10", { shippingBaskets: baskets(2) }), "changed", null),
    ])
      expect(withShippingBenefit(other)).not.toHaveProperty("shippingBenefit");
  });
  it.each(["6.00", "6.01", "6.60"])(
    "compares the exact cent below at %s and retains versions on the recorded outcome",
    (amount) => {
      const result = evaluate(amount);
      expect(result.targetPriceAmount).toBe("5.99");
      expect(traceFromEvaluation(result, "changed", null).shippingThresholdSnap).toMatchObject({
        outcome: "snapped",
        policyPriceAmount: amount,
        candidatePriceAmount: "5.99",
        sampleCount: 20,
        curveVersion: 7,
        basketVersion: "basket-v1",
        economicsRevision: "economics-v1",
      });
    },
  );
  it.each(["5.99", "6.61"])("does not compare outside the selected band at %s", (amount) => {
    expect(evaluate(amount)).toMatchObject({ targetPriceAmount: amount });
    expect(evaluate(amount).shippingThresholdSnap).toBeUndefined();
  });
  it("keeps a tie, including decimal subtraction noise", () => {
    expect(evaluate("6.10", {}, { guardrails: [{ ...settings, netCostCents: [0, 11] }] })).toMatchObject({
      targetPriceAmount: "6.10",
      shippingThresholdSnap: { outcome: "kept", reason: "no-improvement" },
    });
  });
  it("keeps identical $1.97 proceeds when both prices pay different nonzero tier costs", () => {
    const result = evaluate("6.00", {}, { guardrails: [{ ...settings, netCostCents: [402, 403] }] });
    expect(result).toMatchObject({
      targetPriceAmount: "6.00",
      shippingThresholdSnap: {
        outcome: "kept",
        reason: "no-improvement",
        policy: { discountedNet: 1.97 },
        candidate: { discountedNet: 1.97 },
      },
    });
  });
  it("learns that add-ons cross the threshold either way", () => {
    expect(evaluate("6.10", { shippingBaskets: baskets(20, 1) })).toMatchObject({
      targetPriceAmount: "6.10",
      shippingThresholdSnap: { outcome: "kept", reason: "no-improvement" },
    });
  });
  it.each([
    { shippingBaskets: baskets(19) },
    { shippingBaskets: { ...baskets(), sellerAccountId: "acc_other" } },
    { shippingBaskets: { ...baskets(), currencyCode: "CAD" } },
    { shippingBaskets: { ...baskets(), samples: [{ unitCents: 1201, remainingCents: 0, units: 20 }] } },
  ])("keeps insufficient seller-local samples (%#)", (input) => {
    expect(evaluate("6.10", input)).toMatchObject({
      targetPriceAmount: "6.10",
      shippingThresholdSnap: { outcome: "kept", reason: "insufficient-samples" },
    });
  });
  it.each([0, 1])("requires both observed sell forecasts (%i)", (missing) => {
    const points = curve.points.map((point, i) => (i === missing ? { ...point, medianSellDays: null } : point));
    expect(evaluate("6.60", { demandCurve: { ...curve, points } })).toMatchObject({
      targetPriceAmount: "6.60",
      shippingThresholdSnap: { outcome: "kept", reason: "forecast-unavailable" },
    });
  });
  it("does not substitute a stale curve, missing economics or another currency", () => {
    for (const input of [
      { demandCurve: { ...curve, freshUntil: "2020-01-01T00:00:00Z" } },
      { economics: null },
      { economics: resolvedGoalEconomics(typicalFeeTerms, 0, "cad") },
    ]) {
      expect(evaluate("6.10", input)).toMatchObject({
        targetPriceAmount: "6.10",
        shippingThresholdSnap: { outcome: "kept" },
      });
    }
  });
  it("keeps the policy price rather than inventing an unscored floor price, and enforces movement and ceiling limits", () => {
    expect(evaluate("6.10", {}, { floor: { mode: "absolute", amount: "6.00" } })).toMatchObject({
      targetPriceAmount: "6.10",
      shippingThresholdSnap: { outcome: "floor" },
    });
    expect(evaluate("6.10", {}, { maxMovePercent: 40 })).toMatchObject({
      targetPriceAmount: "6.10",
      shippingThresholdSnap: { outcome: "floor" },
    });
    expect(evaluate("6.10", {}, { ceiling: { mode: "absolute", amount: "5.80" } }).targetPriceAmount).toBe("5.80");
  });
  it("uses discounted proceeds rather than only the undiscounted price difference", () => {
    const points = curve.points.map((point, i) => ({ ...point, medianSellDays: i === 0 ? 100 : 1 }));
    expect(
      evaluate("6.60", { demandCurve: { ...curve, points }, economics: resolvedGoalEconomics(typicalFeeTerms, 0.05) }),
    ).toMatchObject({
      targetPriceAmount: "6.60",
      shippingThresholdSnap: { outcome: "kept", reason: "no-improvement" },
    });
  });
  it("authorizes custom bands and only the explicit USD preset through the dry-run policy validator", () => {
    const validate = (overrides: Partial<RepricingRuleDirective>) =>
      validateRepricingDryRunBody(
        {
          ...dryRunBody,
          rules: [{ conditions: [], directive: directive(overrides) }],
        },
        "acc_goal",
      );
    expect(validate({}).rules[0]!.directive.guardrails).toEqual([settings]);
    const preset = { ...settings, thresholdsCents: "founder-usd", netCostCents: [-10, 60, 400, 800] } as const;
    expect(validate({ guardrails: [preset] }).rules[0]!.directive.guardrails).toEqual([preset]);
    expect(() => validate({ currencyCode: "CAD", guardrails: [preset] })).toThrow();
    for (const invalid of [
      { thresholdsCents: [1] },
      { minimumSamples: 0 },
      { netCostCents: [100] },
      { thresholdsCents: [501, 500], netCostCents: [0, 10, 20] },
    ]) {
      expect(() => validate({ guardrails: [{ ...settings, ...invalid }] })).toThrow();
    }
    expect(evaluate("6.10", {}, { guardrails: undefined }).shippingThresholdSnap).toBeUndefined();
  });
});
