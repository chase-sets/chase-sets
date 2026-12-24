import { describe, expect, it } from "vitest";
import type { SellListReviewPlan, SellListReviewPlanLine } from "../api/review-plan-contracts";
import type { CheckoutSellListLineRow, CheckoutSellListRawReview } from "./queries";
import { guestSellListSaleEstimate, sellListSaleEstimate } from "./sale-estimate";

const offerLine: SellListReviewPlanLine = {
  lineId: "sll_offer",
  lineType: "selected-offer",
  itemTitle: "Pikachu",
  productId: "cat_pika::raw",
  quantity: 2,
  selectedOffer: { offerId: "off_ready", listingId: "lst_pika", feeQuoteFingerprint: "fq_offer" },
  productOfferTargets: [],
  fallbackListing: null,
  skippedReasons: [],
};

const productLine: SellListReviewPlanLine = {
  ...offerLine,
  lineId: "sll_product",
  lineType: "product",
  quantity: 3,
  selectedOffer: null,
  productOfferTargets: [{ offerId: "off_short", listingId: "lst_pika", feeQuoteFingerprint: "fq_short", quantity: 2 }],
  fallbackListing: {
    inventoryItemId: "inv_pika",
    priceAmount: "21.00",
    priceCurrencyCode: "USD",
    quantityCap: 1,
  },
};

const terms = (fingerprint: string, net: string) => ({
  fee_quote_fingerprint: fingerprint,
  seller_net_unit_amount: net,
});

/** The product line matches two offers; the plan accepts only the first. */
const review = {
  offerReviews: [{ lineId: "sll_offer", status: "ready", terms: terms("fq_offer", "16.86") }],
  productOfferReviews: [
    {
      lineId: "sll_product",
      status: "ready",
      offers: [
        { offer: { offer_id: "off_short" }, terms: terms("fq_short", "15.20") },
        { offer: { offer_id: "off_not_chosen" }, terms: terms("fq_other", "99.00") },
      ],
    },
  ],
  inventoryItems: [],
} as unknown as CheckoutSellListRawReview;

const plan = (...lines: SellListReviewPlanLine[]): SellListReviewPlan => ({ version: 1, lines });

describe("sellListSaleEstimate", () => {
  it("pays the accepted offers after fees and lists the rest without counting it", () => {
    expect(sellListSaleEstimate(plan(offerLine, productLine), ["sll_offer", "sll_product"], review)).toEqual({
      payoutAmount: "64.12",
      lines: [
        { lineId: "sll_offer", saleQuantity: 2, payoutAmount: "33.72", listing: null },
        {
          lineId: "sll_product",
          saleQuantity: 2,
          payoutAmount: "30.40",
          listing: { quantity: 1, priceAmount: "21.00" },
        },
      ],
    });
  });

  it("leaves out a line the sale does not take", () => {
    const estimate = sellListSaleEstimate(plan(offerLine, productLine), ["sll_offer"], review);
    expect(estimate.payoutAmount).toBe("33.72");
    expect(estimate.lines.map((line) => line.lineId)).toEqual(["sll_offer"]);
  });

  it("pays nothing now for a line that is only listed", () => {
    const listed = { ...productLine, productOfferTargets: [] };
    expect(sellListSaleEstimate(plan(listed), ["sll_product"], review)).toEqual({
      payoutAmount: "0.00",
      lines: [
        {
          lineId: "sll_product",
          saleQuantity: 0,
          payoutAmount: "0.00",
          listing: { quantity: 1, priceAmount: "21.00" },
        },
      ],
    });
  });

  it.each([
    ["the terms moved since the review", plan(offerLine, productLine), "fq_moved"],
    ["no review could be read", plan(offerLine, productLine), null],
  ])("does not guess a payout when %s", (_, reviewed, fingerprint) => {
    const read =
      fingerprint === null
        ? null
        : ({
            ...review,
            offerReviews: [{ lineId: "sll_offer", status: "ready", terms: terms(fingerprint, "16.86") }],
          } as unknown as CheckoutSellListRawReview);
    const estimate = sellListSaleEstimate(reviewed, ["sll_offer", "sll_product"], read);
    expect(estimate.payoutAmount).toBeNull();
    expect(estimate.lines[0]).toMatchObject({ lineId: "sll_offer", payoutAmount: null });
  });

  it("does not guess a payout from a line that neither sells nor lists, or from no lines", () => {
    const nothing = { ...productLine, productOfferTargets: [], fallbackListing: null };
    expect(sellListSaleEstimate(plan(nothing), ["sll_product"], review).payoutAmount).toBeNull();
    expect(sellListSaleEstimate(plan(offerLine), [], review)).toEqual({ payoutAmount: null, lines: [] });
  });
});

describe("guestSellListSaleEstimate", () => {
  const rows = [
    { line_id: "sll_offer", line_type: "selected-offer", quantity: 2, minimum_listing_price_amount: null },
    { line_id: "sll_product", line_type: "product", quantity: 3, minimum_listing_price_amount: "20.00" },
  ] as unknown as readonly CheckoutSellListLineRow[];

  it("uses the public standard terms and treats a product line as a listing", () => {
    expect(guestSellListSaleEstimate(rows, ["sll_offer", "sll_product"], review.offerReviews)).toEqual({
      payoutAmount: "33.72",
      lines: [
        { lineId: "sll_offer", saleQuantity: 2, payoutAmount: "33.72", listing: null },
        {
          lineId: "sll_product",
          saleQuantity: 0,
          payoutAmount: "0.00",
          listing: { quantity: 3, priceAmount: "20.00" },
        },
      ],
    });
  });

  it("does not guess a payout while the standard terms are unavailable", () => {
    expect(guestSellListSaleEstimate(rows, ["sll_offer"], []).payoutAmount).toBeNull();
  });
});
