import { describe, expect, it } from "vitest";
import { buildSellerMarketCurve } from "./seller-market-curve";
import type { SellerMarketEvidence } from "../../price-signals/read-model/seller-market-evidence-queries";

const asOf = "2026-12-18T12:00:00.000Z";
const evidence = (sales: SellerMarketEvidence["sales"]): SellerMarketEvidence => ({
  sales,
  ownSalesExcluded: 1,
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
});
