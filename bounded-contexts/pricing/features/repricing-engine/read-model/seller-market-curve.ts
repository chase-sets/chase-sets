// Issue: https://github.com/chase-sets/chase-sets/issues/12496
import { effectiveSaleAmountExact } from "../../price-signals/domain/effective-sale-price";
import type { SellerMarketEvidence } from "../../price-signals/read-model/seller-market-evidence-queries";
import { DEMAND_CURVE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/demand-curve-policy";
import { MARKET_ESTIMATE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/estimate-policy";
import { MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE } from "../../market-trades/domain/stat-hygiene-policy";
import { calculateDemandCurve } from "../../market-estimates/domain/demand-curve/curve";
import type { CurveSale } from "../../market-estimates/domain/demand-curve/curve-builder-registry";
import type { DemandCurveWithPoints } from "../../market-estimates/read-model/demand-curve-queries";

const SELLER_MARKET_FRESH_HOURS = DEMAND_CURVE_LAUNCH_POLICY_VALUE.freshForHours;
const FREE_SHIPPING_THRESHOLD = 5;

export type SellerMarketSource = Readonly<{
  kind: "seller-tcgplayer";
  capturedAt: string;
  saleCount: number;
  ownSalesExcluded: number;
}>;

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
  }>,
): Readonly<{ curve: DemandCurveWithPoints; source: SellerMarketSource }> | null {
  const currencyCode = input.currencyCode.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyCode)) return null;
  const asOfMs = Date.parse(input.asOf);
  const matching = input.evidence.sales.filter(
    (sale) =>
      sale.condition === input.condition &&
      sale.variant === input.variant &&
      sale.language === input.language &&
      Number.isFinite(Date.parse(sale.soldAt)) &&
      Date.parse(sale.soldAt) <= asOfMs,
  );
  if (matching.length < MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE.minimumTradeSample) return null;
  const sales: CurveSale[] = matching.map((sale) => ({
    price: effectiveSaleAmountExact(
      { quantity: sale.quantity, unitPrice: Number(sale.unitPriceAmount), orderShipping: Number(sale.shippingAmount) },
      FREE_SHIPPING_THRESHOLD,
    ),
    currencyCode,
    soldAt: sale.soldAt,
    condition: sale.condition,
    variant: sale.variant,
    language: sale.language,
    source: "external-comp",
    coverage: "complete",
  }));
  const siblingPrices = new Map<string, number>();
  const siblingObservedAt = new Map<string, number>();
  for (const sale of input.evidence.sales) {
    if (sale.variant !== input.variant || sale.language !== input.language) continue;
    const price = effectiveSaleAmountExact(
      { quantity: sale.quantity, unitPrice: Number(sale.unitPriceAmount), orderShipping: Number(sale.shippingAmount) },
      FREE_SHIPPING_THRESHOLD,
    );
    const observedAt = Date.parse(sale.soldAt);
    if (!siblingObservedAt.has(sale.condition) || observedAt > siblingObservedAt.get(sale.condition)!) {
      siblingObservedAt.set(sale.condition, observedAt);
      siblingPrices.set(sale.condition, price);
    }
  }
  const capturedAt = input.evidence.supply?.capturedAt;
  if (!capturedAt || Date.parse(capturedAt) < asOfMs - SELLER_MARKET_FRESH_HOURS * 3_600_000) return null;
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
    siblingMarketPrices: siblingPrices,
    targetCondition: input.condition,
    asOf: input.asOf,
    supply: {
      status: supply.coverage === "complete" ? "observed" : "truncated",
      asks,
      ownSellerExclusionApplied: true,
    },
    policy: DEMAND_CURVE_LAUNCH_POLICY_VALUE,
    sourceWeights: MARKET_ESTIMATE_LAUNCH_POLICY_VALUE.sourceWeights,
    minimumSample: MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE.minimumTradeSample,
    minimumEffectiveSampleSize: MARKET_ESTIMATE_LAUNCH_POLICY_VALUE.minimumEffectiveSampleSize,
    maximumParticipantWeightShare: MARKET_ESTIMATE_LAUNCH_POLICY_VALUE.maximumParticipantWeightShare,
    trimPercentile: MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE.outlierTrimPercentile,
  });
  if (!curve) return null;
  const freshUntil = new Date(Date.parse(capturedAt) + SELLER_MARKET_FRESH_HOURS * 3_600_000).toISOString();
  return {
    curve: {
      catalogItemId: input.catalogItemId,
      productId: input.productId,
      version: 0,
      providerCondition: input.condition,
      providerVariant: input.variant,
      providerLanguage: input.language,
      fingerprint: `seller-market:${capturedAt}:${sales.length}`,
      modelVersion: "seller-market-evidence-v1",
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
  };
}
