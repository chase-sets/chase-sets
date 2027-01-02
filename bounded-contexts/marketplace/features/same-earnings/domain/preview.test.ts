import { defaultPostagePolicy, type ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { describe, expect, it } from "vitest";
import { quoteLockedMarketplaceFeeTerms } from "../../../support/request-support/commercial-terms-fee-quote";
import type { MarketplaceListingFeeLock } from "../../listings/domain/fee-lock";
import { previewListing, totalPreview, type PricedListing } from "./preview";
import { defaultEarningsRequest, earningsRequestSchema, publishedFees } from "./rules";
import type { OrderSaleTerms } from "./same-earnings";

const terms: OrderSaleTerms = {
  orderProtectionBps: 100,
  letterMinor: 149,
  parcelMinor: 499,
  parcelIncludedOunces: 4,
  parcelExtraOunceMinor: 32,
  postagePolicy: defaultPostagePolicy,
};
const lock: MarketplaceListingFeeLock = {
  unitCount: 1,
  terms: {
    marketplaceSalesFeePercentageBps: 299,
    marketplaceSalesFeeFixedAmount: "0.00",
    marketplaceSalesFeeCapAmount: "25.00",
    shippingAllowancePercentageBps: 500,
    termsScheduleId: null,
    termsAgreementId: null,
    termsResolvedAt: "2027-01-02T00:00:00.000Z",
  },
  marketplaceSalesFeeUnitAmount: "0.15",
  sellerNetUnitAmount: "4.85",
  feeQuoteFingerprint: "fingerprint",
};
const card: ProductMeasureSnapshot = {
  catalogItemId: "cat_card",
  productId: "product",
  selectedOptions: [],
  measureVersion: "1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.012,
  unitWeightOunces: 0.064,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};
const listing: PricedListing = {
  listingId: "lst_card",
  title: "Card",
  summary: "Near Mint",
  graded: false,
  units: 1,
  priceAmount: "5.00",
  currencyCode: "USD",
  feeLocks: [lock],
  measure: card,
};
const of = (changed: Partial<PricedListing> = {}) =>
  previewListing({ ...listing, ...changed }, terms, defaultEarningsRequest);

describe("the price preview", () => {
  it("keeps the TCGplayer price of a raw card and the eBay price of a graded one", () => {
    expect(of()).toMatchObject({
      reference: "tcgplayer",
      referencePriceMinor: 500,
      channels: { tcgplayer: { priceMinor: 500 }, ebay: { priceMinor: 510 }, "chase-sets": { priceMinor: 406 } },
    });
    const slab = of({
      graded: true,
      priceAmount: "36.99",
      measure: { ...card, unitHeightInches: 0.25, unitWeightOunces: 2, physicalFlags: ["rigid"] },
    });
    expect(slab).toMatchObject({ reference: "ebay", channels: { ebay: { priceMinor: 3_699 } } });
    // A slab ships in a parcel, so its buyer pays far more than the card's price when it is bought alone.
    expect(slab.channels!["chase-sets"].aloneMinor).toBeGreaterThan(slab.channels!["chase-sets"].priceMinor + 300);
  });

  it("charges the fee Commercial Terms would charge", () => {
    for (const priceAmount of ["0.01", "0.46", "5.00", "836.12", "836.13", "2000.00"])
      for (const [fixed, cap] of [
        ["0.00", "25.00"],
        ["0.20", "1.00"],
        ["0.05", null],
      ] as const) {
        const locked = { ...lock.terms, marketplaceSalesFeeFixedAmount: fixed, marketplaceSalesFeeCapAmount: cap };
        const here = previewListing({ ...listing, priceAmount, feeLocks: [{ ...lock, terms: locked }] }, terms, {
          ...defaultEarningsRequest,
          // Never below the reference, so the Chase Sets price is the reference itself.
          rules: { ...defaultEarningsRequest.rules, mostBelowBps: 0 },
        }).channels!["chase-sets"];
        const fee = Number(quoteLockedMarketplaceFeeTerms(locked, priceAmount).marketplaceSalesFeeUnitAmount);
        expect(here.feesMinor, priceAmount).toBe(Math.round(fee * 100) + Math.ceil(here.priceMinor / 100));
      }
  });

  it("guesses nothing for a listing it can't work out, and counts it", () => {
    const rows = [
      of({ units: 3 }),
      of({ currencyCode: "EUR" }),
      of({ currencyCode: null }),
      of({ priceAmount: "0.00" }),
      of({ feeLocks: [] }),
      of({ measure: null }),
    ];
    expect(rows.map((row) => row.reason)).toEqual([null, "currency", "currency", "price", "fee-terms", "measure"]);
    expect(rows.slice(1).every((row) => row.channels === null)).toBe(true);
    const totals = totalPreview(rows);
    expect(totals).toMatchObject({
      listings: 6,
      units: 3,
      unpriced: { currency: 2, price: 1, "fee-terms": 1, measure: 1 },
      channels: { tcgplayer: { priceMinor: 1_500 }, "chase-sets": { priceMinor: 1_218, limits: { "most-below": 0 } } },
    });
  });

  it("refuses rules no price could follow, and unknown ones", () => {
    const { rules } = defaultEarningsRequest;
    const fees = (changed: object) => ({
      ...defaultEarningsRequest,
      rules: { ...rules, fees: { ...rules.fees, ebay: { ...rules.fees.ebay, ...changed } } },
    });
    expect(earningsRequestSchema.safeParse(defaultEarningsRequest).success).toBe(true);
    for (const wrong of [
      fees({ itemFees: [{ bps: 4_000, capMinor: null }] }),
      fees({ totalFeeBps: 12.5 }),
      fees({ orderFeeMinor: -1 }),
      fees({ asOf: "yesterday" }),
      fees({ extra: 1 }),
      { ...defaultEarningsRequest, reference: { raw: "chase-sets", graded: "ebay" } },
      { ...defaultEarningsRequest, rules: { ...rules, lowestPriceMinor: 0 } },
      { ...defaultEarningsRequest, rules: { ...rules, mostBelowBps: 10_000 } },
    ])
      expect(earningsRequestSchema.safeParse(wrong).success).toBe(false);
    for (const plan of Object.values(publishedFees).flatMap((plans) => Object.values(plans)))
      if (plan) expect(earningsRequestSchema.safeParse(fees(plan)).success).toBe(true);
  });
});
