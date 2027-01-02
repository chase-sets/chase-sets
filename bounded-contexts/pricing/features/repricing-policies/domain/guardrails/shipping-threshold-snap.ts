import { centsToMoneyAmount } from "@chase-sets/primitives/money";
import { z } from "zod";
import { shippingBands } from "../../../market-trades/domain/net-shipping";
import type { EconomicsForPricingGoal } from "../../../economics/domain/resolution";
import { netProceedsInMillionths, readBackAtPrice, type GoalCurveViews } from "../goals/curve-math";
import type { GuardrailDefinition, RepricingGuardrail } from "./registry";

export function usesShippingThreshold(guard: RepricingGuardrail) {
  return guard.kind === "shipping-threshold-snap" && guard.enabled !== false;
}

const founderUsd = [500, 5_000, 25_000];
const positive = z.number().int().positive();
const settings = z.strictObject({
  enabled: z.boolean().optional(),
  costSource: z.literal("orders").optional(),
  thresholdsCents: z.union([z.literal("founder-usd"), z.array(positive.min(2)).min(1).max(16).readonly()]),
  // Postage less buyer shipping after fees, starting with the lowest band.
  netCostCents: z.array(z.number().int().min(-1_000_000).max(1_000_000)).readonly(),
  minimumSamples: positive.min(20),
  rangeBps: z.number().int().min(0).max(10_000),
});
export type ShippingThresholdSettings = Readonly<z.infer<typeof settings>>;
const bands = (parameters: ShippingThresholdSettings) =>
  parameters.thresholdsCents === "founder-usd" ? founderUsd : parameters.thresholdsCents;

const basketSamples = z
  .array(
    z.strictObject({
      unitCents: positive,
      remainingCents: z.number().int().nonnegative(),
      units: positive,
    }),
  )
  .readonly();
export const shippingBasketsSchema = z.strictObject({
  sellerAccountId: z.string().min(1),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  version: z.string().min(1),
  observations: z
    .array(z.strictObject({ subtotal: positive, netCents: z.number().int() }))
    .max(500)
    .readonly()
    .optional(),
  samples: basketSamples,
  observedSamples: basketSamples.optional(),
});
export type ShippingBaskets = Readonly<z.infer<typeof shippingBasketsSchema>>;
export type ShippingEvidence = Readonly<{
  baskets: ShippingBaskets | null;
  economics: Extract<EconomicsForPricingGoal, { availability: "resolved" }> | null;
  economicsRevision: string | null;
  curveVersion: number | null;
  curve: GoalCurveViews | null;
}>;

const valuation = z.strictObject({
  medianSellDays: z.number().positive(),
  expectedCost: z.number(),
  discountedNet: z.number(),
});
export const shippingThresholdTraceSchema = z.strictObject({
  guardrailVersion: positive,
  curveVersion: positive.nullable(),
  basketVersion: z.string().min(1).nullable(),
  economicsRevision: z.string().min(1).nullable(),
  policyPriceAmount: z.string().regex(/^\d+\.\d{2}$/),
  candidatePriceAmount: z.string().regex(/^\d+\.\d{2}$/),
  sampleCount: z.number().int().nonnegative(),
  policy: valuation.nullable(),
  candidate: valuation.nullable(),
  outcome: z.enum(["snapped", "kept", "floor"]),
  reason: z.enum([
    "higher-net",
    "no-improvement",
    "insufficient-samples",
    "forecast-unavailable",
    "economics-unavailable",
    "hard-limit",
  ]),
});
export type ShippingThresholdTrace = Readonly<z.infer<typeof shippingThresholdTraceSchema>>;

/** The thresholds a guard compares prices at with costs the seller entered, in cents. */
export function shippingThresholdsWithOwnCosts(guard: RepricingGuardrail): readonly number[] {
  if (!usesShippingThreshold(guard)) return [];
  const parameters = guard as unknown as ShippingThresholdSettings;
  return parameters.costSource === "orders" ? [] : bands(parameters);
}

export function nearbyShippingSamples(source: ShippingBaskets["samples"], threshold: number) {
  const minimum = Math.ceil(threshold / 2);
  const maximum = threshold * 2;
  const samples = source.filter(({ unitCents }) => unitCents >= minimum && unitCents <= maximum);
  return { minimum, maximum, samples, sampleCount: samples.reduce((total, sample) => total + sample.units, 0) };
}

export const shippingThresholdSnap: GuardrailDefinition = {
  kind: "shipping-threshold-snap",
  version: 1,
  slot: "shipping-threshold",
  validateParameters(raw) {
    const result = settings.safeParse(raw);
    if (!result.success)
      return {
        kind: "rejected",
        reason: result.error.issues.some((issue) => issue.code === "unrecognized_keys")
          ? "guardrail-parameter-unknown"
          : "guardrail-parameter-out-of-bounds",
      };
    const thresholds = bands(result.data);
    if (
      thresholds.some((value, i) => i > 0 && value <= thresholds[i - 1]!) ||
      (result.data.costSource === "orders"
        ? thresholds.length !== 1 || result.data.netCostCents.length !== 0
        : result.data.netCostCents.length !== thresholds.length + 1)
    )
      return { kind: "rejected", reason: "guardrail-parameter-out-of-bounds" };
    return { kind: "valid", parameters: result.data };
  },
  apply(context) {
    const parameters = context.parameters as ShippingThresholdSettings;
    if (parameters.enabled === false) return { outcome: "inert" };
    const thresholds = bands(parameters);
    const threshold = thresholds.filter((value) => BigInt(value) <= context.targetCents).at(-1);
    if (!threshold || context.targetCents * 10_000n > BigInt(threshold) * BigInt(10_000 + parameters.rangeBps))
      return { outcome: "inert" };
    const candidateCents = BigInt(threshold) - 1n;
    const { shipping } = context;
    const baskets =
      shipping?.baskets?.sellerAccountId === context.sellerAccountId &&
      shipping.baskets.currencyCode === context.currencyCode
        ? shipping.baskets
        : null;
    const source = parameters.costSource === "orders" ? baskets?.observedSamples : baskets?.samples;
    const { samples, sampleCount } = nearbyShippingSamples(source ?? [], threshold);
    const trace: ShippingThresholdTrace = {
      guardrailVersion: shippingThresholdSnap.version,
      curveVersion: shipping?.curveVersion ?? null,
      economicsRevision: shipping?.economicsRevision ?? null,
      basketVersion: baskets?.version ?? null,
      policyPriceAmount: centsToMoneyAmount(context.targetCents),
      candidatePriceAmount: centsToMoneyAmount(candidateCents),
      sampleCount,
      policy: null,
      candidate: null,
      outcome: "kept",
      reason: "insufficient-samples",
    };
    if (!baskets || sampleCount < parameters.minimumSamples) return { outcome: "comparison", trace };
    const costs =
      parameters.costSource === "orders"
        ? shippingBands(baskets.observations ?? [], threshold).netCostCents
        : parameters.netCostCents;
    if (!costs) return { outcome: "comparison", trace };
    const economics = shipping?.economics;
    if (!economics || !shipping.economicsRevision || economics.currency.toUpperCase() !== context.currencyCode)
      return { outcome: "comparison", trace: { ...trace, reason: "economics-unavailable" } };

    // Learn the marginal cost of adding one unit, not the cost of the whole
    // order. Other copies and other lines remain in the basket at both prices.
    const cost = (total: number) =>
      total === 0 ? 0 : costs[thresholds.filter((boundary) => total >= boundary).length]!;
    const valueAt = (cents: bigint) => {
      const price = Number(cents) / 100;
      const forecast = shipping.curve && readBackAtPrice(shipping.curve, price).forecast;
      const days = forecast?.medianSellDays;
      if (forecast?.status !== "interpolated" || !days || days <= 0 || !Number.isFinite(days)) return null;
      const totalCost = samples.reduce(
        (total, { remainingCents, units }) =>
          total + BigInt(cost(remainingCents + Number(cents)) - cost(remainingCents)) * BigInt(units),
        0n,
      );
      // Combine both terms before division. Equal proceeds must yield the
      // same floating-point input to discounting even for different costs.
      const netTotal = netProceedsInMillionths(cents, economics) * BigInt(sampleCount) - totalCost * 10_000n;
      const net = Number(netTotal) / (sampleCount * 1_000_000);
      const expectedCost = Number(totalCost) / sampleCount / 100;
      const discountedNet = net > 0 ? net * Math.exp(-economics.dailyReturnHurdle.effectiveValue * days) : net;
      return Number.isFinite(discountedNet) ? { medianSellDays: days, expectedCost, discountedNet } : null;
    };
    const policy = valueAt(context.targetCents);
    const candidate = valueAt(candidateCents);
    if (!policy || !candidate)
      return { outcome: "comparison", trace: { ...trace, policy, candidate, reason: "forecast-unavailable" } };
    const snap = candidate.discountedNet > policy.discountedNet;
    return {
      outcome: "comparison",
      trace: {
        ...trace,
        policy,
        candidate,
        outcome: snap ? "snapped" : "kept",
        reason: snap ? "higher-net" : "no-improvement",
      },
    };
  },
};
