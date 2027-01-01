import { t } from "@chase-sets/localization";
import { PlatformPolicyDomainError } from "@chase-sets/platform-policy/domain";
import { isInternalFailure } from "@chase-sets/platform-runtime/internal-failure";
import { TypedIdBoundaryDomainError } from "@chase-sets/http/typed-id";
import {
  ListingItemDetailsLoadingError,
  ListingShipFromAddressError,
  MarketplaceListingDomainError,
} from "../domain/listing-error";
import { MarketplaceListingBulkPriceUpdatePolicyError } from "../domain/bulk-price-update-policy";
import { MarketplaceEvidenceGovernanceError } from "../domain/evidence-governance";
import { ListingPhotoViewError } from "../domain/photo-views";
import { MarketplaceListingGatePolicyError } from "../domain/listing-gate-policy";
import { listingErrorContract, type ListingErrorCode } from "../ui/listing-error-contract";
import { ListingPhotosBusyError, ListingPhotosTooSlowError } from "./listing-photo-line";
import { MarketplaceListingRequestError } from "./listing-request-error";
import { MarketplaceAttemptError } from "../../mutation-recovery/api/attempt";
import { SalesFeeExceedsPriceError } from "../../../support/request-support/commercial-terms-fee-quote";
import { OutsideListingUnavailableError } from "../../../support/request-support/outside-listing";
import { RequestBodyDomainError } from "../../../support/request-support/json-body";
import {
  ListingPreconditionError,
  MarketplaceListingEvidenceIncompleteError,
  MarketplaceSalesFeeQuoteStaleError,
} from "./runtime";
import {
  AuthoredTextRejectedError,
  type AuthoredTextRejectionCode,
} from "../../reviews/domain/authored-text-safeguard";

const authoredTextListingErrorCodes = {
  text_control_character: "text-control-character",
  text_direction_override: "text-direction-override",
  text_unsafe_link: "text-unsafe-link",
  text_duplicate_link: "text-duplicate-link",
} as const satisfies Record<AuthoredTextRejectionCode, ListingErrorCode>;

/** Allowed on every endpoint whose request can carry a new Listing Evidence description. */
export const authoredTextListingErrors: readonly ListingErrorCode[] = Object.values(authoredTextListingErrorCodes);

/** Allowed on every Listing command endpoint: a missing key, a changed request, or unreadable owner history. */
export const listingAttemptErrors: readonly ListingErrorCode[] = [
  "attempt-invalid",
  "attempt-conflict",
  "attempt-history-incomplete",
];

/**
 * Allowed on every endpoint that makes one change to a Listing or to the seller's settings. A batch answers for
 * each target instead, because part of it may be done.
 */
export const listingChangeErrors: readonly ListingErrorCode[] = [...listingAttemptErrors, "changed-meanwhile"];

function classifyListingError(error: unknown): ListingErrorCode | null {
  // Not a Listing refusal: the central handler answers it in its own words.
  if (error instanceof RequestBodyDomainError) throw error;
  // The store calls a COMMIT without an answer a conflict too, but the change may be stored: only a 500 makes the
  // seller's page look.
  if (isInternalFailure(error)) return null;
  if (error instanceof AuthoredTextRejectedError) return authoredTextListingErrorCodes[error.code];
  if (error instanceof MarketplaceListingRequestError) {
    switch (error.code) {
      case "unknown-field":
      case "price-currency-invalid":
      case "availability-reason-invalid":
      case "away-window-reason-required":
      case "away-window-instant-required":
      case "order-capacity-invalid":
      case "photo-multipart-required":
      case "photo-replacement-required":
      case "id-invalid":
      case "query-invalid":
      case "inventory-snapshot-invalid":
        return error.code;
      default:
        return null;
    }
  }
  if (error instanceof MarketplaceListingDomainError) {
    switch (error.code) {
      case "listing-not-found":
      case "inventory-item-not-found":
      case "shipping-measure-missing":
      case "certification-number-required":
      case "certification-number-invalid":
      case "quantity-exceeds-stock":
      case "quantity-sold":
      case "listed-elsewhere":
      case "command-rejected":
        return error.code;
      default:
        return null;
    }
  }
  if (error instanceof ListingShipFromAddressError) return "ship-from-address-missing";
  if (error instanceof ListingItemDetailsLoadingError) return "item-details-loading";
  if (error instanceof ListingPreconditionError) return "command-rejected";
  if (error instanceof TypedIdBoundaryDomainError) return "id-invalid";
  if (error instanceof MarketplaceListingBulkPriceUpdatePolicyError) return "bulk-price-update-invalid";
  if (error instanceof MarketplaceEvidenceGovernanceError) {
    switch (error.code) {
      case "too-many-evidence":
      case "total-bytes-exceeded":
      case "pixel-budget-exceeded":
      case "invalid-dimensions":
      case "unreadable-image":
        return "evidence-invalid";
      default:
        return null;
    }
  }
  if (error instanceof ListingPhotoViewError) return error.code;
  if (error instanceof ListingPhotosBusyError) return "photos-busy";
  if (error instanceof ListingPhotosTooSlowError) return "photos-too-slow";
  if (error instanceof MarketplaceAttemptError)
    return error.code === "invalid_attempt"
      ? "attempt-invalid"
      : error.code === "attempt_conflict"
        ? "attempt-conflict"
        : "attempt-history-incomplete";
  if (error instanceof MarketplaceListingGatePolicyError || error instanceof PlatformPolicyDomainError)
    return "listing-gate-policy-invalid";
  if (error instanceof SalesFeeExceedsPriceError) return "price-below-fee";
  if (error instanceof OutsideListingUnavailableError) return "outside-listing-unavailable";
  if ((error as { code?: unknown } | null)?.code === "concurrency_conflict") return "changed-meanwhile";
  if (error instanceof MarketplaceListingEvidenceIncompleteError) return "evidence-incomplete";
  if (error instanceof MarketplaceSalesFeeQuoteStaleError) return "fee-quote-stale";
  return null;
}

export function listingErrorResponse(error: unknown, allowed: readonly ListingErrorCode[]): Response {
  const code = classifyListingError(error);
  if (code === null || !allowed.includes(code)) {
    // Do not retain the original exception in the central handler's logs.
    throw new Error("Unknown Marketplace Listing failure.");
  }
  const entry = listingErrorContract[code];
  const details =
    error instanceof MarketplaceListingEvidenceIncompleteError
      ? { currentEvidenceReadiness: error.currentReadiness }
      : error instanceof MarketplaceSalesFeeQuoteStaleError
        ? { currentQuote: error.currentQuote }
        : error instanceof ListingPhotoViewError
          ? { photoId: error.photoId }
          : {};
  return new Response(JSON.stringify({ error: { code: entry.code, message: t(entry.copy), ...details } }), {
    status: entry.status,
    headers: { "Content-Type": "application/json", ...(code === "photos-busy" ? { "Retry-After": "60" } : {}) },
  });
}
