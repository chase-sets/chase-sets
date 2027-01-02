import { describe, expect, it } from "vitest";
import { buildSellerMarketCurve } from "./seller-market-curve";
import { profitPerDayGoal } from "../../repricing-policies/domain/goals/profit-per-day";
import type { SellerMarketEvidence } from "../../price-signals/read-model/seller-market-evidence-queries";

const asOf = "2026-12-18T12:00:00.000Z";
const evidence = (sales: SellerMarketEvidence["sales"]): SellerMarketEvidence => ({
  sales,
  ownSalesExcluded: 1,
  salesWindows: [{ from: "2026-09-19T12:00:00.000Z", to: "2026-12-18T10:00:00.000Z" }],
  supply: {
    capturedAt: "2026-12-18T10:00:00.000Z",
    coverage: "complete",
    asks: [
      { sellerOrdinal: 2, condition: "Near Mint", variant: "Normal", language: "English", deliveredAmount: "12.50" },
    ],
  },
});

const sale = (price: string, soldAt: string) => ({
  condition: "Near Mint",
  variant: "Normal",
  language: "English",
  listingType: "ListingWithoutPhotos",
  quantity: 1,
  unitPriceAmount: price,
  shippingAmount: "0.00",
  soldAt,
});

describe("seller market curve", () => {
  it("builds an in-memory curve from fresh private evidence", () => {
    const result = buildSellerMarketCurve({
      evidence: evidence([
        sale("10.00", "2026-12-17T12:00:00.000Z"),
        sale("11.00", "2026-12-17T13:00:00.000Z"),
        sale("12.00", "2026-12-17T14:00:00.000Z"),
      ]),
      catalogItemId: "cat_1",
      productId: "prd_1",
      condition: "Near Mint",
      variant: "Normal",
      language: "English",
      currencyCode: "USD",
      asOf,
    });
    expect(result?.source).toMatchObject({ kind: "seller-tcgplayer", saleCount: 3, ownSalesExcluded: 1 });
    expect(result?.curve.version).toBe(0);
    expect(result?.curve.points).not.toHaveLength(0);
  });

  it("builds no curve for a condition the ladder does not order, and never fails the round for it", () => {
    expect(
      buildSellerMarketCurve({
        evidence: evidence(
          [
            sale("10.00", "2026-12-17T12:00:00.000Z"),
            sale("11.00", "2026-12-17T13:00:00.000Z"),
            sale("12.00", "2026-12-17T14:00:00.000Z"),
          ].map((row) => ({ ...row, condition: "Unopened" })),
        ),
        catalogItemId: "cat_1",
        productId: "prd_1",
        condition: "Unopened",
        variant: "Normal",
        language: "English",
        currencyCode: "USD",
        asOf,
      }),
    ).toBeNull();
  });

  it("falls back when private evidence is stale or insufficient", () => {
    const stale = evidence([sale("10.00", "2026-11-01T12:00:00.000Z")]);
    expect(
      buildSellerMarketCurve({
        evidence: stale,
        catalogItemId: "cat_1",
        productId: "prd_1",
        condition: "Near Mint",
        variant: "Normal",
        language: "English",
        currencyCode: "USD",
        asOf,
      }),
    ).toBeNull();
  });

  const build = (from: SellerMarketEvidence) =>
    buildSellerMarketCurve({
      evidence: from,
      catalogItemId: "cat_1",
      productId: "prd_1",
      condition: "Near Mint",
      variant: "Normal",
      language: "English",
      currencyCode: "USD",
      asOf,
    });
  /** A sale this many days before the curve. */
  const ago = (price: string, days: number) =>
    sale(price, new Date(Date.parse(asOf) - days * 86_400_000).toISOString());

  it("gives a floor what this condition really went for: its lowest sale and the second ask", () => {
    const from = evidence([
      ago("10.00", 1),
      { ...ago("4.00", 2), quantity: 3, shippingAmount: "1.00" },
      { ...ago("2.00", 3), condition: "Lightly Played" },
      { ...ago("1.00", 4), listingType: "ListingWithPhotos" },
      ago("0.50", 91),
    ]);
    const ask = from.supply!.asks[0]!;
    const asks = ["6.10", "5.00", "9.00"].map((deliveredAmount) => ({ ...ask, deliveredAmount }));
    const others = [
      { ...ask, condition: "Lightly Played", deliveredAmount: "1.00" },
      { ...ask, variant: "Holofoil", deliveredAmount: "1.50" },
    ];
    const supplied = (own: readonly (typeof ask)[]) =>
      build({ ...from, supply: { ...from.supply!, asks: [...own, ...others] } })!;
    const { floorEvidence } = supplied(asks);
    expect(floorEvidence.secondAskAmount).toBe(6.1);
    expect(floorEvidence.lowestSaleAmount).toBe(4);
    expect(supplied(asks.slice(0, 1)).floorEvidence.secondAskAmount).toBeNull();
  });

  it("counts every condition's sales, each scaled to the listing's own", () => {
    const sales = [5, 6, 7, 8].map((days) => ago("10.00", days));
    const worn = [1, 2, 3, 4].map((days) => ({ ...ago("8.00", days), condition: "Lightly Played" }));
    const result = build(evidence([...sales, ...worn]))!;
    expect(result.source.saleCount).toBe(8);
    // Sold at 8.00 in the worse condition is worth more in this one, so no point lies near 8.00.
    expect(result.curve.points.every((point) => Number(point.priceAmount) > 9)).toBe(true);
    // Another printing or language is another card.
    expect(build(evidence([ago("10.00", 1), { ...ago("10.00", 2), variant: "Foil" }]))).toBeNull();
    expect(build(evidence([ago("10.00", 1), { ...ago("10.00", 2), language: "Japanese" }]))).toBeNull();
  });

  it("needs two sales and drops none for its price", () => {
    expect(build(evidence([ago("10.00", 1)]))).toBeNull();
    const result = build(evidence([ago("10.00", 1), ago("30.00", 2)]))!;
    expect(result.source.saleCount).toBe(2);
    expect(Number(result.curve.points.at(-1)!.priceAmount)).toBeGreaterThan(20);
  });

  it("leaves out photo listings, which can be another card under this one's name", () => {
    const photo = (price: string, days: number) => ({ ...ago(price, days), listingType: "ListingWithPhotos" });
    const standard = ["989.00", "1005.00", "995.00", "1010.00", "1000.00", "998.50", "1002.00", "992.00", "1007.50"];
    const result = build(
      evidence([
        ...standard.map((price, index) => ago(price, index + 1)),
        photo("188.85", 1),
        photo("188.87", 2),
        photo("188.88", 3),
        // The rule is the kind of listing, not the price: this one looks right and is left out as well.
        photo("1099.95", 4),
      ]),
    )!;
    expect(result.source.saleCount).toBe(standard.length);
    for (const { priceAmount } of result.curve.points) {
      expect(Number(priceAmount)).toBeGreaterThanOrEqual(989);
      expect(Number(priceAmount)).toBeLessThanOrEqual(1010);
    }
  });

  it("counts only the days its reads cover, and a gap between them for nothing", () => {
    const day = (days: number) => new Date(Date.parse(asOf) - days * 86_400_000).toISOString();
    const lowest = (salesWindows: SellerMarketEvidence["salesWindows"]) =>
      build({
        ...evidence([ago("10.00", 1), ago("10.00", 2), ago("10.00", 18), ago("10.00", 19)]),
        salesWindows,
      })!.curve.points[0]!;
    // Half-lives of seven days: days observed and sales count alike at 2^(-age / 7).
    const weight = (days: number) => 2 ** (-days / 7);
    const observed = (from: number, to: number) => (7 / Math.LN2) * (weight(to) - weight(from));
    const sold = weight(1) + weight(2) + weight(18) + weight(19);
    const apart = lowest([
      { from: day(20), to: day(17) },
      { from: day(3), to: day(0) },
    ]);
    expect(apart.buyerArrivalIntervalDays).toBeCloseTo((observed(20, 17) + observed(3, 0)) / sold, 9);
    expect(apart.historyCapped).toBe(true);
    // Reads that overlap cover their days once.
    const joined = lowest([
      { from: day(20), to: day(2) },
      { from: day(5), to: day(0) },
    ]);
    expect(joined.buyerArrivalIntervalDays).toBeCloseTo(observed(20, 0) / sold, 9);
    const whole = lowest([{ from: day(200), to: day(0) }]);
    expect(whole.buyerArrivalIntervalDays).toBeCloseTo(observed(90, 0) / sold, 9);
    expect(whole.historyCapped).toBe(false);
  });

  it("prices from a cut-off ask list while no unread price could earn more, and not otherwise", () => {
    const sales = Array.from({ length: 40 }, (_, index) => ago((8 + (index % 9) * 0.5).toFixed(2), 1 + index * 0.5));
    const asks = (amounts: readonly number[]) =>
      amounts.map((amount, index) => ({
        sellerOrdinal: index + 1,
        condition: "Near Mint",
        variant: "Normal",
        language: "English",
        deliveredAmount: amount.toFixed(2),
      }));
    const all = Array.from({ length: 60 }, (_, index) => 8 + index * 0.1);
    const solve = (coverage: string, amounts: readonly number[]) => {
      const { curve } = build({
        ...evidence(sales),
        supply: { capturedAt: "2026-12-18T10:00:00.000Z", coverage, asks: asks(amounts) },
      })!;
      const money = (amount: string) => ({ amount, currency: "USD" });
      const result = profitPerDayGoal.solve({
        curve: { currencyCode: "USD", version: 1, points: curve.points },
        parameters: {},
        economics: {
          availability: "resolved",
          reason: null,
          currency: "USD",
          effectiveAt: asOf,
          dailyReturnHurdle: { effectiveValue: 0.005 },
          platformFeeRelativeBps: 1500,
          platformFeeFixedPerUnitAmount: money("0.00"),
          platformFeeCapPerUnitAmount: null,
          sellerHandlingRelativeBps: 0,
          sellerHandlingFixedPerUnitAmount: money("0.00"),
          sellerHandlingCapPerUnitAmount: null,
        } as never,
      });
      return { curve, price: result.kind === "decision" ? result.selectedPriceAmount : result.reason };
    };
    const whole = solve("complete", all);
    expect(whole.price).toMatch(/^\d+\.\d\d$/);
    const cut = solve("page-budget-truncated", all.slice(0, 35));
    // The search tries waits up to the last known one, so it can land a cent or two apart on a flat stretch.
    expect(Math.abs(Number(cut.price) - Number(whole.price))).toBeLessThanOrEqual(0.03);
    expect(new Set(cut.curve.points.map((point) => point.supplyStatus))).toEqual(new Set(["observed", "truncated"]));
    // Its sellers below each price are known up to the last ask read, and unknown above it.
    for (const [index, point] of cut.curve.points.entries())
      expect(point.competingSellerCount).toBe(
        point.supplyStatus === "observed" ? whole.curve.points[index]!.competingSellerCount : null,
      );
    expect(solve("page-budget-truncated", all.slice(0, 3)).price).toBe("curve-feature-missing:storeWinShare");
  });
});
