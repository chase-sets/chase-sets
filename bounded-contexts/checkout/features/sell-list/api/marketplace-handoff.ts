import { t } from "@chase-sets/localization";
import { createHash } from "node:crypto";
import { createPostWriteTokenPayloadFromSources, type CommandReceiptMetadata } from "@chase-sets/http/responses";
import type { SellListLineId } from "../../../support/runtime-support/common";
import {
  MarketplaceApiError,
  hashMarketplaceRequest,
  marketplaceOfferCanonicalRequest,
} from "../integrations/marketplace/request-support/api-client";
import type { SellListConfirmationSummary } from "../domain/domain";
import { reviewedListingId } from "./reviewed-lines";
import {
  SellListReviewPlanStaleError,
  staleManagedOfferReviewError,
  staleReviewPlanError,
  type MarketplaceRequestApiClient,
  type SellListMarketplaceHandoff,
  type SellListReviewedLine,
} from "./handoff-contracts";
function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function stringValue(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function marketplaceSourceReceipts(
  writeResults: readonly unknown[],
): readonly { commandReceipt: CommandReceiptMetadata }[] {
  const receipt = createPostWriteTokenPayloadFromSources(writeResults)?.receipt;
  return receipt
    ? [
        {
          commandReceipt: {
            mode: "eventual",
            commitPosition: receipt.commitPosition,
            commitEventIds: receipt.sources.flatMap((source) => source.eventIds),
            commitPositions: receipt.sources,
          },
        },
      ]
    : [];
}
function sideEffectsForMarketplaceHandoff(
  acceptedOfferCount: number,
  publishedListingCount: number,
): SellListConfirmationSummary["sideEffects"] {
  const hasAcceptedOffer = acceptedOfferCount > 0;
  const hasMarketplaceHandoff = hasAcceptedOffer || publishedListingCount > 0;
  return {
    sale: hasAcceptedOffer ? "handoff-recorded" : "not-applicable",
    label: hasAcceptedOffer ? "pending-downstream" : "not-applicable",
    payout: hasAcceptedOffer ? "pending-downstream" : "not-applicable",
    settlement: hasAcceptedOffer ? "pending-downstream" : "not-applicable",
    notification: hasMarketplaceHandoff ? "pending-downstream" : "not-applicable",
    accountHistory: hasMarketplaceHandoff ? "pending-downstream" : "not-applicable",
  };
}

function responseString(value: unknown, ...keys: string[]) {
  const source = objectValue(value);
  if (!source) {
    return "";
  }

  for (const key of keys) {
    const result = stringValue(source[key]);
    if (result) {
      return result;
    }
  }
  return "";
}

function errorBodyMessage(value: unknown) {
  const source = objectValue(value);
  const error = objectValue(source?.error);
  return stringValue(error?.message) || stringValue(source?.message);
}

function isAlreadyActiveListingPublishReplay(error: unknown) {
  return error instanceof MarketplaceApiError && errorBodyMessage(error.body).includes("already active");
}

function marketplaceErrorCode(error: unknown): string {
  if (!(error instanceof MarketplaceApiError)) {
    return "";
  }
  const body = objectValue(error.body);
  const bodyError = objectValue(body?.error);
  return stringValue(bodyError?.code);
}

/**
 * Codes Marketplace returns when the exact Listing / Offer it revalidates at
 * acceptance no longer matches what the seller reviewed: stale fee quote, stale
 * or incomplete Listing Evidence, or an ineligible Listing. Each maps to a
 * "re-review" recovery so the seller sees the refreshed requirement before any
 * further side effects run.
 */
const OFFER_ACCEPTANCE_STALE_CODES = new Set([
  "fee_quote_stale",
  "offer_not_open",
  "listing_evidence_incomplete",
  "listing_seller_trust_incomplete",
  "listing_not_eligible",
  "managed_offer_held",
  "managed_offer_refresh_required",
  "managed_offer_conflict",
]);

/**
 * Marketplace gives these answers on purpose, before it writes anything. They count only as its direct answer to the
 * write itself, never as something Checkout worked out afterwards. Any other answer proves nothing about
 * what was sold: `validation_failed` also covers a failure around the commit, and `listing_quantity_sold` a
 * Listing that was on sale.
 */
const REFUSED_BEFORE_WRITING = new Set([
  ...OFFER_ACCEPTANCE_STALE_CODES,
  "offer_already_accepted",
  "seller_order_capacity_reached",
  "listing_quantity_reached",
  "offer_order_admission_unavailable",
  "inventory_item_not_found",
  "listing_certification_number_invalid",
  "listing_certification_number_required",
  "listing_evidence_invalid",
  "listing_inventory_snapshot_invalid",
  "listing_item_details_loading",
  "listing_not_found",
  "listing_price_below_fee",
  "listing_price_currency_invalid",
  "listing_quantity_exceeds_stock",
  "listing_request_id_invalid",
  "listing_request_unknown_field",
  "listing_ship_from_address_missing",
  "listing_shipping_measure_missing",
]);

function refusedBeforeWriting(error: unknown): boolean {
  return error instanceof SellListReviewPlanStaleError || REFUSED_BEFORE_WRITING.has(marketplaceErrorCode(error));
}

/** Marketplace answered the acceptance with success, but not with this confirmation's own record of it. It may be sold. */
class OfferAcceptanceUnconfirmedError extends Error {
  constructor(
    /** Marketplace has no record under this confirmation, so the Offer was accepted in another way. */
    public readonly acceptedElsewhere: boolean,
    options?: ErrorOptions,
  ) {
    super(
      acceptedElsewhere
        ? "You already accepted this offer. Remove it from your Sell List, then start a new sale."
        : "We couldn't confirm whether this offer was accepted. Confirm this sale again to finish it.",
      options,
    );
    this.name = "OfferAcceptanceUnconfirmedError";
  }
}

/** Exact replay is answered by Marketplace's consumed key, never by Offer status. */
async function acceptOfferMatchWithRecovery(
  marketplaceApi: MarketplaceRequestApiClient,
  offerId: string,
  itemTitle: string,
  body: Parameters<MarketplaceRequestApiClient["acceptOfferMatch"]>[1],
  sellerAccountId: string,
): Promise<unknown | null> {
  let result: unknown;
  try {
    result = await marketplaceApi.acceptOfferMatch(offerId, body);
  } catch (error) {
    const code = marketplaceErrorCode(error);
    if (OFFER_ACCEPTANCE_STALE_CODES.has(code)) {
      if (
        code === "managed_offer_held" ||
        code === "managed_offer_refresh_required" ||
        code === "managed_offer_conflict"
      ) {
        throw staleManagedOfferReviewError(itemTitle);
      }
      throw staleReviewPlanError(itemTitle);
    }
    throw error;
  }
  const consumed = await marketplaceApi.getOfferAcceptanceAttempt(offerId, body).catch((cause: unknown) => {
    throw new OfferAcceptanceUnconfirmedError(false, { cause });
  });
  if (
    consumed.ownerStatus !== "committed" ||
    consumed.mutationKind !== "offer.accept" ||
    consumed.actorBinding.accountId !== sellerAccountId ||
    consumed.target.kind !== "offer" ||
    consumed.target.id !== offerId ||
    consumed.attemptKeyFingerprint !== createHash("sha256").update(body.sourceActionKey).digest("hex") ||
    consumed.canonicalRequestHash !==
      hashMarketplaceRequest(marketplaceOfferCanonicalRequest("offer.accept", { ...body, offerId })) ||
    consumed.ownerReceipt?.id !== offerId
  ) {
    throw new OfferAcceptanceUnconfirmedError(consumed.ownerStatus === "not-observed");
  }
  return result;
}

export type SellListHandoffLineResult = Readonly<{
  lineId: string;
  status: "completed" | "partial" | "skipped" | "conflict" | "ambiguous" | "not-attempted";
  detail: string;
}>;
export class SellListHandoffInterruptedError extends Error {
  constructor(
    public readonly reason: unknown,
    public readonly lines: readonly SellListHandoffLineResult[],
    /** Whether it is certain that this request sold and listed nothing. */
    public readonly soldNothing: boolean = false,
  ) {
    super(refusalWords(reason) ?? t("checkout.routes.sellCheckoutSession.handoff.interrupted"));
  }
}

/** What the seller may read of why a line stopped: words written for them, never the text of a failure. */
function refusalWords(reason: unknown): string | null {
  if (reason instanceof SellListReviewPlanStaleError || reason instanceof OfferAcceptanceUnconfirmedError)
    return reason.message;
  const isRefusal =
    reason instanceof MarketplaceApiError &&
    (reason.status < 500 || marketplaceErrorCode(reason) === "offer_order_admission_unavailable");
  return (isRefusal && errorBodyMessage(reason.body)) || null;
}

function interruptedLineStatus(error: unknown, acceptedOfferCount: number): SellListHandoffLineResult["status"] {
  const code = marketplaceErrorCode(error);
  if (code === "offer_already_accepted") return "conflict";
  if (error instanceof OfferAcceptanceUnconfirmedError && error.acceptedElsewhere) return "conflict";
  // Marketplace refuses these before it accepts anything, so what happened to the line is known.
  if (
    code === "seller_order_capacity_reached" ||
    code === "listing_quantity_reached" ||
    code === "offer_order_admission_unavailable" ||
    code === "listing_item_details_loading"
  )
    return acceptedOfferCount > 0 ? "partial" : "not-attempted";
  return "ambiguous";
}

export async function performMarketplaceHandoff(
  marketplaceApi: MarketplaceRequestApiClient,
  confirmationId: string,
  reviewedLines: readonly SellListReviewedLine[],
  sellerAccountId: string = reviewedLines[0]?.line.seller_account_id ?? "",
): Promise<SellListMarketplaceHandoff> {
  const completedLineIds: string[] = [];
  const remainingLineQuantities: { lineId: string; quantity: number }[] = [];
  const lineOutcomes: Array<NonNullable<SellListConfirmationSummary["lineOutcomes"]>[number]> = [];
  const writeResults: unknown[] = [];
  let acceptedOfferCount = 0;
  let publishedListingCount = 0;

  for (const { line, review, readinessAction } of reviewedLines) {
    const acceptedOfferIds: string[] = [];
    let listingId: string | null = null;
    let completedQuantity = 0;
    try {
      if (readinessAction === "selected-offer" && review.selectedOffer) {
        const result = await acceptOfferMatchWithRecovery(
          marketplaceApi,
          review.selectedOffer.offerId,
          line.item_title,
          {
            listingId: review.selectedOffer.listingId,
            feeQuoteFingerprint: review.selectedOffer.feeQuoteFingerprint,
            sourceActionKey: `sell-confirm:${confirmationId}:${line.line_id}:selected:${review.selectedOffer.offerId}`,
          },
          sellerAccountId,
        );
        if (result) {
          writeResults.push(result);
        }
        acceptedOfferIds.push(review.selectedOffer.offerId);
        completedQuantity += line.quantity;
        acceptedOfferCount += 1;
      }

      if (readinessAction === "smart-match") {
        const acceptanceBatchId = `offer-acceptance:${confirmationId}:${line.line_id}`;
        for (const [index, target] of review.productOfferTargets.entries()) {
          const result = await acceptOfferMatchWithRecovery(
            marketplaceApi,
            target.offerId,
            line.item_title,
            {
              listingId: target.listingId,
              feeQuoteFingerprint: target.feeQuoteFingerprint,
              sourceActionKey: `sell-confirm:${confirmationId}:${line.line_id}:match:${target.offerId}`,
              acceptanceBatchId,
              acceptanceBatchSize: review.productOfferTargets.length,
              // Named once, so Marketplace refuses the line whole when the seller has no room for all its orders.
              ...(index === 0 && review.productOfferTargets.length > 1
                ? {
                    acceptanceBatchOffers: review.productOfferTargets.map(({ offerId, listingId }) => ({
                      offerId,
                      listingId,
                    })),
                  }
                : {}),
            },
            sellerAccountId,
          );
          if (result) {
            writeResults.push(result);
          }
          acceptedOfferIds.push(target.offerId);
          completedQuantity += target.quantity;
          acceptedOfferCount += 1;
        }
      }

      if ((readinessAction === "fallback-listing" || review.fallbackListing) && review.fallbackListing) {
        const listingIdOverride = reviewedListingId(confirmationId, line.line_id);
        const createdListing = await marketplaceApi.createListing({
          idempotencyKey: createHash("sha256")
            .update(JSON.stringify(["sell-confirm", confirmationId, line.line_id, "create"]))
            .digest("hex"),
          inventoryItemId: review.fallbackListing.inventoryItemId,
          priceAmount: review.fallbackListing.priceAmount,
          priceCurrencyCode: review.fallbackListing.priceCurrencyCode,
          quantityCap: review.fallbackListing.quantityCap,
          listingIdOverride,
        });
        writeResults.push(createdListing);
        listingId = responseString(createdListing, "id", "listingId", "listing_id") || listingIdOverride;
        try {
          const result = await marketplaceApi.publishListing(listingId, {
            idempotencyKey: createHash("sha256")
              .update(JSON.stringify(["sell-confirm", confirmationId, line.line_id, "publish"]))
              .digest("hex"),
            feeQuoteFingerprint: responseString(createdListing, "feeQuoteFingerprint", "fee_quote_fingerprint") || null,
          });
          writeResults.push(result);
        } catch (error) {
          if (!isAlreadyActiveListingPublishReplay(error)) {
            throw error;
          }
        }
        completedQuantity += review.fallbackListing.quantityCap;
        publishedListingCount += 1;
      }
    } catch (error) {
      const soldNothing = acceptedOfferCount + publishedListingCount === 0 && refusedBeforeWriting(error);
      const words = refusalWords(error);
      if (!words)
        console.warn("[checkout] a Sell List confirm stopped part way", {
          confirmationId,
          lineId: line.line_id,
          error: error instanceof Error ? error.message : String(error),
        });
      const lines = [
        ...lineOutcomes.map((outcome) => ({ lineId: outcome.lineId, status: outcome.status, detail: outcome.detail })),
        {
          lineId: line.line_id,
          status: interruptedLineStatus(error, acceptedOfferIds.length),
          detail: words ?? t("checkout.routes.sellCheckoutSession.handoff.interrupted"),
        },
        ...reviewedLines.slice(lineOutcomes.length + 1).map(({ line: pending }) => ({
          lineId: pending.line_id,
          status: "not-attempted" as const,
          detail: t("checkout.routes.sellCheckoutSession.handoff.not.attempted"),
        })),
      ];
      throw new SellListHandoffInterruptedError(error, lines, soldNothing);
    }
    const remainingQuantity = Math.max(0, line.quantity - completedQuantity);
    if (remainingQuantity > 0) {
      remainingLineQuantities.push({ lineId: line.line_id, quantity: remainingQuantity });
    } else {
      completedLineIds.push(line.line_id);
    }

    lineOutcomes.push({
      lineId: line.line_id as SellListLineId,
      itemTitle: line.item_title,
      status: remainingQuantity > 0 ? "partial" : "completed",
      action:
        acceptedOfferIds.length > 0 && listingId
          ? "mixed"
          : acceptedOfferIds.length > 0
            ? readinessAction === "selected-offer"
              ? "accepted-offer"
              : "accepted-smart-match"
            : "published-listing",
      quantity: line.quantity,
      remainingQuantity,
      detail:
        remainingQuantity > 0
          ? t("checkout.routes.sellCheckoutSession.confirmation.line.partial", { itemTitle: line.item_title })
          : t("checkout.routes.sellCheckoutSession.confirmation.line.completed", { itemTitle: line.item_title }),
      references: {
        ...(acceptedOfferIds.length > 0 ? { offerIds: acceptedOfferIds } : {}),
        ...(listingId ? { listingId } : {}),
      },
    });
  }

  return {
    completedLineIds,
    remainingLineQuantities,
    writeResults,
    summary: {
      acceptedOfferCount,
      publishedListingCount,
      skippedLineCount: 0,
      skippedReasons: [],
      lineOutcomes,
      sideEffects: sideEffectsForMarketplaceHandoff(acceptedOfferCount, publishedListingCount),
    },
  };
}
