// Issue: https://github.com/chase-sets/chase-sets/issues/12496
import { effectiveSaleAmountExact } from "../../price-signals/domain/effective-sale-price";
import type { SellerMarketEvidence } from "../../price-signals/read-model/seller-market-evidence-queries";
import {
  DEMAND_CURVE_LAUNCH_POLICY_VALUE,
  type DemandCurvePolicyValue,
} from "../../market-estimates/domain/demand-curve-policy";
import {
  MARKET_ESTIMATE_LAUNCH_POLICY_VALUE,
  type MarketEstimatePolicyValue,
} from "../../market-estimates/domain/estimate-policy";
import {
  PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE,
  type ProviderObservationPolicyValue,
} from "../../price-signals/domain/provider-observation-policy";
import { calculateDemandCurve } from "../../market-estimates/domain/demand-curve/curve";
import type { CurveSale } from "../../market-estimates/domain/demand-curve/curve-builder-registry";
import type { RepricingFloorEvidence } from "../domain/evaluate";
import type { DemandCurveWithPoints } from "../../market-estimates/read-model/demand-curve-queries";

export type SellerMarketCurvePolicies = Readonly<{
  demandCurve: DemandCurvePolicyValue;
  marketEstimate: MarketEstimatePolicyValue;
  providerObservation: ProviderObservationPolicyValue;
}>;

export type SellerMarketSource = Readonly<{
  kind: "seller-tcgplayer";
  capturedAt: string;
  saleCount: number;
  ownSalesExcluded: number;
}>;

/**
 * What one seller's evidence needs for a curve. The shared curve's hygiene rules are for prices everyone sees, from
 * whoever sold. These are TCGplayer's own sales of one card, already weighted by age, so a curve needs two of them in
 * any condition, and none is dropped for its price.
 */
const privateCurveSample = { minimumSample: 2, minimumEffectiveSampleSize: 0, trimPercentile: 0 };

/** The listing type of a sale without photos. A photo listing is often another card under this one's name. */
const standardSale = "ListingWithoutPhotos";

/**
 * Builds a private curve from one seller's admitted evidence. The result is
 * intentionally an in-memory DemandCurveWithPoints: it is never written to a
 * shared curve or estimate read model.
 */
export function buildSellerMarketCurve(
  input: Readonly<{
    evidence: SellerMarketEvidence;
    catalogItemId: string;
    productId: string;
    condition: string;
    variant: string;
    language: string;
    currencyCode: string;
    asOf: string;
    policies?: SellerMarketCurvePolicies;
  }>,
): Readonly<{
  curve: DemandCurveWithPoints;
  source: SellerMarketSource;
  floorEvidence: RepricingFloorEvidence;
}> | null {
  const currencyCode = input.currencyCode.trim().toUpperCase();
  const policies = input.policies ?? {
    demandCurve: DEMAND_CURVE_LAUNCH_POLICY_VALUE,
    marketEstimate: MARKET_ESTIMATE_LAUNCH_POLICY_VALUE,
    providerObservation: PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE,
  };
  if (!/^[A-Z]{3}$/.test(currencyCode)) return null;
  // The curve scales sales between ordered conditions, so one outside the order has no curve.
  const { conditionOrder } = policies.demandCurve;
  if (!conditionOrder.includes(input.condition)) return null;
  const asOfMs = Date.parse(input.asOf);
  // Every condition of the same printing and language: the curve scales each to this one.
  const matching = input.evidence.sales.filter(
    (sale) =>
      conditionOrder.includes(sale.condition) &&
      sale.variant === input.variant &&
      sale.language === input.language &&
      sale.listingType === standardSale &&
      Number.isFinite(Date.parse(sale.soldAt)) &&
      Date.parse(sale.soldAt) <= asOfMs,
  );
  if (matching.length < privateCurveSample.minimumSample) return null;
  const salesLimit = policies.demandCurve.salesLimit;
  const selected = matching
    .sort((left, right) => Date.parse(right.soldAt) - Date.parse(left.soldAt))
    .slice(0, salesLimit);
  const sales: CurveSale[] = selected.map((sale) => ({
    price: effectiveSaleAmountExact(
      { quantity: sale.quantity, unitPrice: Number(sale.unitPriceAmount), orderShipping: Number(sale.shippingAmount) },
      Number(policies.providerObservation.freeShippingThreshold),
    ),
    currencyCode,
    soldAt: sale.soldAt,
    condition: sale.condition,
    variant: sale.variant,
    language: sale.language,
    source: "external-comp",
    coverage: "complete",
  }));
  const siblingPrices = new Map<string, number[]>();
  for (const sale of matching) {
    const price = effectiveSaleAmountExact(
      { quantity: sale.quantity, unitPrice: Number(sale.unitPriceAmount), orderShipping: Number(sale.shippingAmount) },
      Number(policies.providerObservation.freeShippingThreshold),
    );
    const observedAt = Date.parse(sale.soldAt);
    if (observedAt >= asOfMs - policies.demandCurve.historyDays * 86_400_000)
      siblingPrices.set(sale.condition, [...(siblingPrices.get(sale.condition) ?? []), price]);
  }
  const siblingMedians = new Map(
    [...siblingPrices.entries()].map(([condition, values]) => {
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return [condition, sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2] as const;
    }),
  );
  const capturedAt = input.evidence.supply?.capturedAt;
  if (!capturedAt || Date.parse(capturedAt) < asOfMs - policies.demandCurve.freshForHours * 3_600_000) return null;
  const supply = input.evidence.supply;
  const asks = supply.asks
    .filter((ask) => ask.variant === input.variant && ask.language === input.language)
    .map((ask) => ({
      condition: ask.condition,
      deliveredAmount: Number(ask.deliveredAmount),
      sellerOrdinal: ask.sellerOrdinal,
    }));
  const curve = calculateDemandCurve({
    sales,
    siblingMarketPrices: siblingMedians,
    targetCondition: input.condition,
    asOf: input.asOf,
    salesWindows: input.evidence.salesWindows,
    supply: {
      status: supply.coverage === "complete" ? "observed" : "truncated",
      asks,
      ownSellerExclusionApplied: true,
      // Asks were read cheapest first, over every printing and language together.
      readThroughAmount: Math.max(0, ...supply.asks.map((ask) => Number(ask.deliveredAmount))),
    },
    policy: policies.demandCurve,
    sourceWeights: policies.marketEstimate.sourceWeights,
    maximumParticipantWeightShare: policies.marketEstimate.maximumParticipantWeightShare,
    ...privateCurveSample,
  });
  if (!curve) return null;
  const inCondition = (prices: readonly number[]) => prices.filter((price) => price > 0).sort((a, b) => a - b);
  const ownAsks = asks.filter((ask) => ask.condition === input.condition).map((ask) => ask.deliveredAmount);
  const freshUntil = new Date(Date.parse(capturedAt) + policies.demandCurve.freshForHours * 3_600_000).toISOString();
  return {
    curve: {
      catalogItemId: input.catalogItemId,
      productId: input.productId,
      version: 0,
      providerCondition: input.condition,
      providerVariant: input.variant,
      providerLanguage: input.language,
      fingerprint: `seller-market:${capturedAt}:${sales.length}`,
      modelVersion: "seller-market-evidence-v2",
      policyRevisionId: "seller-market-evidence-launch-policy",
      ladderMethod: curve.ladder.method,
      anchorCondition: curve.ladder.anchorCondition,
      exposureStartReason: curve.exposureStartReason,
      salesCoverage: curve.salesCoverage,
      supplyStatus: curve.points[0]?.supplyStatus ?? "unavailable",
      ownSellerExclusionApplied: true,
      builtAt: input.asOf,
      currencyCode,
      freshUntil,
      points: curve.points.map((point) => ({ ...point, salesCoverage: curve.salesCoverage })),
    },
    source: {
      kind: "seller-tcgplayer",
      capturedAt,
      saleCount: sales.length,
      ownSalesExcluded: input.evidence.ownSalesExcluded,
    },
    floorEvidence: {
      lowestSaleAmount: inCondition(siblingPrices.get(input.condition) ?? [])[0] ?? null,
      secondAskAmount: inCondition(ownAsks)[1] ?? null,
    },
  };
}
