import { t } from "@chase-sets/localization";
import { tryMoneyToCents } from "@chase-sets/primitives/money";
import type { SellListReadinessDecisionInput } from "../domain/readiness";
import type { CheckoutSellListLineRow, CheckoutSellOfferMatch } from "../read-model/queries";
import type { SellListReviewPlan, SellListReviewPlanLine, SellListReviewSelections } from "./review-plan-contracts";

/** Marketplace accepts, and Ordering orders, at most this many Offers as one batch. */
const MAX_LINE_OFFERS = 100;

/**
 * The Offers of a line that one sale can take. A line matched to more takes the best-paying ones, the oldest first
 * among equals, and its other units stay in the Sell List. It is never split into several batches: Ordering counts a
 * line's Offers as one batch when a sale ends early, and each batch makes its own Orders, so a buyer with Offers in two
 * would get two.
 */
function offersForOneSale<T extends Readonly<{ offerId: string }>>(
  targets: readonly T[],
  matches: ReadonlyMap<string, CheckoutSellOfferMatch>,
): readonly T[] {
  if (targets.length <= MAX_LINE_OFFERS) return targets;
  const ranked = targets.map((target) => {
    const match = matches.get(target.offerId)!;
    return { target, cents: tryMoneyToCents(match.price_amount) ?? 0n, createdAt: Date.parse(match.created_at) || 0 };
  });
  ranked.sort(
    (left, right) =>
      (left.cents === right.cents ? 0 : left.cents > right.cents ? -1 : 1) ||
      left.createdAt - right.createdAt ||
      (left.target.offerId < right.target.offerId ? -1 : 1),
  );
  return ranked.slice(0, MAX_LINE_OFFERS).map(({ target }) => target);
}

export async function buildSellListReviewPlan(
  getOfferMatch: (offerId: string) => Promise<CheckoutSellOfferMatch | null>,
  lines: readonly CheckoutSellListLineRow[],
  selections: SellListReviewSelections,
): Promise<SellListReviewPlan> {
  const reviewLines: SellListReviewPlanLine[] = [];
  const bulkOfferIds = new Set(selections.bulkOfferIds ?? []);
  const isBulkOfferReview = bulkOfferIds.size > 0;

  for (const line of lines) {
    const selection = selections.lines.find((entry) => entry.lineId === line.line_id);
    if (line.line_type === "selected-offer") {
      const skippedReasons: string[] = [];
      const feeQuoteFingerprint = selection?.selectedOfferFeeQuoteFingerprint?.trim();
      let selectedOffer: SellListReviewPlanLine["selectedOffer"] = null;

      if (isBulkOfferReview && (!line.offer_id || !bulkOfferIds.has(line.offer_id))) {
        // Unselected lines remain durable Sell List intent.
      } else if (!line.offer_id || !line.listing_id) {
        skippedReasons.push(
          t("checkout.routes.accountSellList.selected.offer.missing.detail", { itemTitle: line.item_title }),
        );
      } else if (!feeQuoteFingerprint) {
        skippedReasons.push(
          t("checkout.routes.accountSellList.offer.terms.need.refresh.detail", { itemTitle: line.item_title }),
        );
      } else {
        selectedOffer = { offerId: line.offer_id, listingId: line.listing_id, feeQuoteFingerprint };
      }

      reviewLines.push({
        lineId: line.line_id,
        lineType: "selected-offer",
        itemTitle: line.item_title,
        productId: line.product_id,
        quantity: line.quantity,
        selectedOffer,
        productOfferTargets: [],
        fallbackListing: null,
        skippedReasons,
      });
      continue;
    }

    const skippedReasons: string[] = [];
    const productOfferTargets: Array<{
      offerId: string;
      listingId: string;
      feeQuoteFingerprint: string;
      quantity: number;
    }> = [];
    const matches = new Map<string, CheckoutSellOfferMatch>();
    let plannedRemainingQuantity = line.quantity;

    for (const offerId of [
      ...new Set(
        (selection?.productOffers ?? [])
          .map((target) => target.offerId.trim())
          .filter((value) => Boolean(value) && (!isBulkOfferReview || bulkOfferIds.has(value))),
      ),
    ]) {
      try {
        const offer = await getOfferMatch(offerId);
        if (!offer) throw new Error(t("checkout.features.sellList.api.route.offer.match.not.found"));
        if (offer.product_id !== line.product_id) {
          skippedReasons.push(`${line.item_title}: matching offer ${offerId} no longer matches this product.`);
          continue;
        }
        if (offer.quantity_requested > plannedRemainingQuantity) {
          skippedReasons.push(`${line.item_title}: matching offer ${offerId} exceeds remaining quantity.`);
          continue;
        }
        const feeQuoteFingerprint = selection?.productOffers
          ?.find((target) => target.offerId.trim() === offerId)
          ?.feeQuoteFingerprint.trim();
        if (!feeQuoteFingerprint) {
          skippedReasons.push(`${line.item_title}: matching offer terms need refresh.`);
          continue;
        }
        matches.set(offerId, offer);
        productOfferTargets.push({
          offerId,
          listingId: offer.listing_id,
          feeQuoteFingerprint,
          quantity: offer.quantity_requested,
        });
        plannedRemainingQuantity -= offer.quantity_requested;
      } catch (error) {
        skippedReasons.push(`${line.item_title}: ${error instanceof Error ? error.message : "offer match failed"}`);
      }
    }

    const createFallbackListing = !isBulkOfferReview && Boolean(selection?.fallbackListing);
    let fallbackListing: SellListReviewPlanLine["fallbackListing"] = null;
    if (plannedRemainingQuantity > 0 && createFallbackListing) {
      const inventoryItemId = selection!.fallbackListing!.inventoryItemId.trim();
      const priceAmount = selection!.fallbackListing!.priceAmount.trim();
      const priceCurrencyCode = selection!.fallbackListing!.priceCurrencyCode.trim();
      const requestedQuantityCap = Number(selection!.fallbackListing!.quantityCap || plannedRemainingQuantity);
      const quantityCap = Math.min(plannedRemainingQuantity, requestedQuantityCap);
      if (
        !inventoryItemId ||
        !priceAmount ||
        !priceCurrencyCode ||
        !Number.isSafeInteger(quantityCap) ||
        quantityCap < 1
      ) {
        skippedReasons.push(`${line.item_title}: listing needs inventory, price, currency, and quantity.`);
      } else {
        fallbackListing = { inventoryItemId, priceAmount, priceCurrencyCode, quantityCap };
      }
    } else if (plannedRemainingQuantity > 0 && !isBulkOfferReview) {
      skippedReasons.push(
        t("checkout.routes.accountSellList.matching.offers.do.not.cover.quantity.detail", {
          itemTitle: line.item_title,
        }),
      );
    }

    reviewLines.push({
      lineId: line.line_id,
      lineType: "product",
      itemTitle: line.item_title,
      productId: line.product_id,
      quantity: line.quantity,
      selectedOffer: null,
      productOfferTargets: offersForOneSale(productOfferTargets, matches),
      fallbackListing,
      skippedReasons,
    });
  }

  return { version: 1, lines: reviewLines };
}

export function readinessDecisionsFromReviewPlan(plan: SellListReviewPlan): SellListReadinessDecisionInput {
  const lineActions: Array<NonNullable<SellListReadinessDecisionInput["lineActions"]>[number]> = [];
  const lineOutcomes: Array<NonNullable<SellListReadinessDecisionInput["lineOutcomes"]>[number]> = [];

  for (const line of plan.lines) {
    if (line.skippedReasons.length > 0) {
      lineOutcomes.push({ lineId: line.lineId, outcome: "keep-in-list" });
      continue;
    }

    if (line.lineType === "selected-offer" && line.selectedOffer) {
      lineActions.push({ lineId: line.lineId, action: "selected-offer" });
      continue;
    }

    if (line.productOfferTargets.length > 0) {
      lineActions.push({ lineId: line.lineId, action: "smart-match" });
      continue;
    }

    if (line.fallbackListing) {
      lineActions.push({ lineId: line.lineId, action: "fallback-listing" });
      continue;
    }

    lineOutcomes.push({ lineId: line.lineId, outcome: "keep-in-list" });
  }

  return { lineActions, lineOutcomes };
}
