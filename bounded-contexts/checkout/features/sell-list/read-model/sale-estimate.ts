import type { SellListReviewPlan } from "../api/review-plan-contracts";
import type { CheckoutSellListLineRow, CheckoutSellListOfferReview, CheckoutSellListRawReview } from "./queries";
import { aggregateAmount, storedPriceCents } from "./screen-review";

export type SellListSaleEstimate = Readonly<{
  /** What the accepted offers pay after sales fees. Null while any of them is not quoted. */
  payoutAmount: string | null;
  lines: readonly Readonly<{
    lineId: string;
    /** Units sold to offers now. */
    saleQuantity: number;
    payoutAmount: string | null;
    /** Units listed instead of sold. They pay nothing until a buyer orders them. */
    listing: Readonly<{ quantity: number; priceAmount: string }> | null;
  }>[];
}>;

type EstimatedLine = Readonly<{
  lineId: string;
  sales: readonly Readonly<{ quantity: number; netUnitAmount: string | null }>[];
  listing: SellListSaleEstimate["lines"][number]["listing"];
}>;

function estimate(lines: readonly EstimatedLine[]): SellListSaleEstimate {
  let total: bigint | null = lines.length > 0 ? 0n : null;
  const answers = lines.map((line) => {
    // A line that neither sells nor lists has nothing to estimate from.
    let payout: bigint | null = line.sales.length > 0 || line.listing ? 0n : null;
    for (const sale of line.sales) {
      const net: bigint | null = sale.netUnitAmount === null ? null : storedPriceCents(sale.netUnitAmount);
      payout = payout === null || net === null ? null : payout + net * BigInt(sale.quantity);
    }
    total = total === null || payout === null ? null : total + payout;
    return {
      lineId: line.lineId,
      saleQuantity: line.sales.reduce((sum, sale) => sum + sale.quantity, 0),
      payoutAmount: payout === null ? null : aggregateAmount(payout),
      listing: line.listing,
    };
  });
  return { payoutAmount: total === null ? null : aggregateAmount(total), lines: answers };
}

/**
 * What a reviewed sale pays: only the offers the seller's plan accepts, each on the terms the plan
 * was reviewed with. An offer whose terms have moved leaves the payout unknown rather than guessed.
 */
export function sellListSaleEstimate(
  plan: SellListReviewPlan,
  includedLineIds: readonly string[],
  review: CheckoutSellListRawReview | null,
): SellListSaleEstimate {
  const included = new Set(includedLineIds);
  return estimate(
    plan.lines
      .filter((line) => included.has(line.lineId))
      .map((line) => {
        const targets = line.selectedOffer
          ? [{ ...line.selectedOffer, quantity: line.quantity }]
          : line.productOfferTargets;
        const terms = line.selectedOffer
          ? (review?.offerReviews ?? []).filter((item) => item.lineId === line.lineId).map((item) => item.terms)
          : null;
        const offers = (review?.productOfferReviews ?? []).find((item) => item.lineId === line.lineId)?.offers ?? [];
        return {
          lineId: line.lineId,
          sales: targets.map((target) => {
            const quote = terms ? terms[0] : offers.find(({ offer }) => offer.offer_id === target.offerId)?.terms;
            const reviewed =
              quote && "fee_quote_fingerprint" in quote && quote.fee_quote_fingerprint === target.feeQuoteFingerprint;
            return { quantity: target.quantity, netUnitAmount: reviewed ? quote.seller_net_unit_amount : null };
          }),
          listing: line.fallbackListing
            ? { quantity: line.fallbackListing.quantityCap, priceAmount: line.fallbackListing.priceAmount }
            : null,
        };
      }),
  );
}

/** A guest's estimate on the public standard terms. A guest has no plan yet, so product lines are listings. */
export function guestSellListSaleEstimate(
  lines: readonly CheckoutSellListLineRow[],
  includedLineIds: readonly string[],
  offerReviews: readonly CheckoutSellListOfferReview[],
): SellListSaleEstimate {
  const included = new Set(includedLineIds);
  return estimate(
    lines
      .filter((line) => included.has(line.line_id))
      .map((line) => ({
        lineId: line.line_id,
        sales:
          line.line_type === "selected-offer"
            ? [
                {
                  quantity: line.quantity,
                  netUnitAmount:
                    offerReviews.find((item) => item.lineId === line.line_id)?.terms?.seller_net_unit_amount ?? null,
                },
              ]
            : [],
        listing:
          line.line_type === "product" && line.minimum_listing_price_amount
            ? { quantity: line.quantity, priceAmount: line.minimum_listing_price_amount }
            : null,
      })),
  );
}
