import { isGuestOwnerId } from "@chase-sets/auth-context";
import { ListingItemDetailsLoadingError, MarketplaceListingDomainError } from "../domain/listing-error";
import { t } from "@chase-sets/localization";
import { createListingTargetRuntime } from "./target-runtime";
import type { ListingTargetServices } from "./target-contracts";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import type { AggregateRepository } from "@chase-sets/event-core/aggregate-repository";
import { createPassthroughDomainEventCodec, type DomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { applyEvents, type DomainEvent } from "@chase-sets/event-core/domain";
import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import { createEventStoreError, type EventStoreError } from "@chase-sets/event-core/event-store";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresAggregateSnapshotStore, isPgCommitOutcomeUnknown } from "@chase-sets/event-core-postgres";
import { inventoryItemIdForDraftRow } from "@chase-sets/inventory-draft-listing";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import {
  createId,
  type AccountId,
  type ListingId,
  type ListingEnforcementActionId,
  type ReportedContentActionId,
  type TenantId,
  type UserId,
} from "@chase-sets/primitives/typed-ids";
import type { CatalogItemId } from "@chase-sets/primitives/typed-ids";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import {
  chunkItems,
  createBulkAppendLane,
  defaultLaneYield,
  type BulkAppendLaneItem,
} from "@chase-sets/platform-runtime/bulk-append-lane";
import type { CommercialTermsResolver } from "../../../api";
import { isListedElsewhere } from "../../../support/request-support/outside-listing";
import type { MarketplaceRuntimeDeps } from "../../../support/runtime-support";
import {
  CommercialTermsDomainError,
  SalesFeeExceedsPriceError,
} from "../../../support/request-support/commercial-terms-fee-quote";
import {
  feeLockFromMarketplaceTermsQuote,
  openMarketplaceListingTermsSession,
  quoteMarketplaceTerms,
  quotePublicStandardMarketplaceTerms,
  previewListingUnits,
  requoteMarketplaceListingFeeLock,
} from "../../../support/runtime-support/fee-quotes";
import type {
  MarketplaceAnonymousListingDraftIntent,
  MarketplaceBulkListingPriceUpdateInput,
  MarketplaceBulkListingPriceUpdateOutcome,
  MarketplaceListingBatchFamily,
  MarketplaceListingBatchResult,
  MarketplaceListingFeeLockReportEntry,
  MarketplaceListingFeeHistoryEntry,
  MarketplaceListingPricePreview,
  MarketplaceListingTermsPreview,
  MarketplacePublicStandardTermsPreview,
} from "../ui/contracts";
import {
  activeListingPhotos,
  assertListingCertificationNumberForPublication,
  assertListingQuantityLeft,
  assertListingShippingMeasure,
  assertNativeListingCommand,
  decideMarketplaceListing,
  evolveMarketplaceListing,
  initialMarketplaceListingState,
  isListingInboundDark,
  isListingQuantitySold,
  MAX_LISTING_QUANTITY,
  normalizeListingPriceCurrencyCode,
  type ListingQuantityUse,
  type SellListingQuantityCommand,
  type MarketplaceListingPhoto,
  type MarketplaceListingPurchaseLimits,
  type MarketplaceListingCommand,
  type MarketplaceListingEvent,
  type MarketplaceListingState,
  type InventoryCapacityRecoveryBlock,
  type InventoryDraftSource,
} from "../domain/domain";
import { splitNewestFeeLockUnits, totalFeeLockedUnits, type MarketplaceListingFeeLock } from "../domain/fee-lock";
import { evaluateListingEvidenceReadiness } from "../domain/listing-evidence-readiness";
import { createListingEvidenceRequirementSnapshot } from "../domain/evidence-requirement-snapshot";
import { resolveListingEvidenceEvaluation, resolveListingEvidenceRequirements } from "./evidence-requirement-resolver";
import { assertEvidenceCountAndBytesWithinBudget } from "../domain/evidence-governance";
import { buildMarketplaceListingEvidenceReadiness, buildMarketplaceListingReadiness } from "./evidence-readiness";
import { buildListingEvidenceSnapshot, type ListingEvidenceSnapshot } from "../domain/evidence-snapshot";
import { marketplaceListingGatePolicy, type MarketplaceListingGatePolicyValue } from "../domain/listing-gate-policy";
import { marketplaceListingBulkPriceUpdatePolicy } from "../domain/bulk-price-update-policy";
import { assertSafeAuthoredText } from "../../reviews/domain/authored-text-safeguard";
import {
  activeListingsFit,
  assertActiveListingCapacity,
  unofferedQuantity,
  decideInventoryListingCapacity,
  evolveInventoryListingCapacity,
  initialInventoryListingCapacityState,
  inventoryListingCapacityStreamId,
  type InventoryListingCapacityEvent,
} from "../domain/inventory-listing-capacity";
import {
  evaluateListingEvidencePolicy,
  LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
  marketplaceListingEvidencePolicy,
} from "../../listing-evidence-policy/domain/policy";
import { evaluateEvidenceCoverage } from "../domain/evidence-coverage";
import type { ListingPhotoView } from "../domain/photo-views";
import { listingPhotoStorageBaseKey } from "../domain/listing-photo-urls";
import { createDraftPhotoServices, type DraftPhotoServices } from "./draft-photos";
import { createReplacementDraftServices, type ReplacementDraftServices } from "./replacement-draft";
import { createListingPhotoLines, type ListingPhotoImageWork } from "./listing-photo-line";
import { normalizeListingPhoto } from "./listing-photo-normalization";
import { parseAcquisitionCostSnapshot, parseShipFromAddressSnapshot } from "./listing-snapshot-parsers";
import {
  decideSellerListingAvailability,
  evolveSellerListingAvailability,
  initialSellerListingAvailabilityState,
  type SellerListingAvailabilityCommand,
  type SellerListingAvailabilityDisabledBy,
  type SellerListingAvailabilityEnabledBy,
  type SellerListingAvailabilityEvent,
  type SellerListingAvailabilityReasonCategory,
  type SellerListingAvailabilityState,
  type AwayScope,
} from "../domain/seller-listing-availability";
import {
  decideSellerOrderCapacity,
  evolveSellerOrderCapacity,
  initialSellerOrderCapacityState,
  type SellerOrderCapacityCommand,
  type SellerOrderCapacityEvent,
  type SellerOrderCapacityState,
} from "../domain/seller-order-capacity";
import { readListingIdsCreatedForItems } from "../read-model/created-listings";
import { buildMarketplaceListingProjectionHandlers } from "../read-model/projection";
import type { MarketplaceListingMutationKind } from "../../mutation-recovery/domain/contracts";
import { MarketplaceAttemptError } from "../../mutation-recovery/api/attempt";
import {
  isRepricingEngineKey,
  listingAttempt,
  listingAttemptMetadata,
  readListingAttemptReceipt,
  stampListingAttemptEvents,
  type ListingAttempt,
} from "./listing-attempt";
import {
  assertListingBatchId,
  assertPreparedListingAttempt,
  lookupListingBatch as lookupPersistedListingBatch,
  runBoundListingAttempt as runListingAttempt,
  runListingBatch,
  type ListingBatchDecision,
  type ListingBatchTarget,
} from "./listing-batch";
import { createListingRecovery } from "./listing-recovery";
import { attemptTargetId, MarketplaceListingRequestError } from "./listing-request-error";
import { TypedIdBoundaryDomainError } from "@chase-sets/http/typed-id";
import {
  getInventoryItemSupply,
  getMarketplaceAccountRisk,
  getMarketSummaryForItem,
  getSellerListing,
  getSellerListingAvailability,
  getSellerListingStatusCounts,
  getSellerOrderCapacity,
  hasSellerSupplyLocationNamed,
  listDueSellerAvailabilityRestores,
  listDueSellerAwayWindowStarts,
  listItemListings,
  listSellerListingFeeLockReport,
  listSellerInventoryItemSupply,
  listSellerListings,
} from "../read-model/queries";

const SELLER_LISTING_TENANT_ID = "tnt_identity" as TenantId;
const MARKETPLACE_SYSTEM_USER_ID = "usr_marketplace_system" as UserId;
const LISTING_PHOTO_UPLOAD_CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const LISTING_PHOTO_JPEG_BACKGROUND = { r: 255, g: 255, b: 255 };
const LISTING_PHOTO_JPEG_QUALITY = 90;
const LISTING_PHOTO_JPEG_MAX_BYTES = 15_000_000;
// No stored photo is larger: uploads were limited to this before their stored copy was made smaller.
const STORED_LISTING_PHOTO_MAX_PIXELS = 24_000_000;

/**
 * Bump whenever `evolveMarketplaceListing`'s fold shape changes in a way
 * that would make an old snapshot's stored state incompatible. A stored
 * snapshot with a different schema version is ignored -- load() falls back
 * to full replay, exactly as if no snapshot existed.
 */
const MARKETPLACE_LISTING_SNAPSHOT_SCHEMA_VERSION = 12;
/**
 * Marketplace listings are m113's proven-hot aggregate: reprice-heavy
 * listings accumulate hundreds of `UpdateListingPrice` events, and every
 * subsequent interactive command replayed the whole stream before this.
 * Snapshotting every 100 events bounds that replay to at most 99 events
 * while keeping write-behind amplification to 1% of appended events.
 */
const MARKETPLACE_LISTING_SNAPSHOT_EVERY_N_EVENTS = 100;
type ReturnSoldQuantityCommand = Readonly<{ type: "ReturnSoldQuantity"; orderId: string; unlessSetSince?: true }>;
/** What gives a Listing its quantity, unless the event says a sale used some of it up. */
const LISTING_QUANTITY_SET_EVENTS = new Set([
  "marketplace.listing.created",
  "marketplace.listing.quantity-cap-updated",
]);

/**
 * The returned units a Listing on sale can take. Another Listing for the item may offer some of them already, and
 * putting them on sale twice would pause one of the two.
 */
function unitsThatFit(
  returned: readonly MarketplaceListingFeeLock[],
  listing: MarketplaceListingState,
  otherListings: readonly MarketplaceListingState[],
  sellableQuantity: number,
): readonly MarketplaceListingFeeLock[] {
  if (listing.status !== "active" || !otherListings.some((other) => other.status === "active")) return returned;
  const surplus = totalFeeLockedUnits(returned) - unofferedQuantity([listing, ...otherListings], sellableQuantity);
  return surplus <= 0
    ? returned
    : splitNewestFeeLockUnits(returned, Math.min(surplus, totalFeeLockedUnits(returned))).remaining;
}

function createMarketplaceSystemContext(accountId: string): EventStoreContext {
  return {
    tenantId: SELLER_LISTING_TENANT_ID,
    audit: {
      performedByUserId: MARKETPLACE_SYSTEM_USER_ID,
      forAccountId: accountId as AccountId,
    },
  };
}

/** A check made before any write that says why the command cannot go ahead. */
export class ListingPreconditionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ListingPreconditionError";
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new ListingPreconditionError(message);
  }
}

/** A capability the host must supply. Its absence is a fault of the deployment, never a reason to give a seller. */
function assertSupplied(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** At most this many Listing targets per lifecycle batch. */
export const MARKETPLACE_LISTING_BATCH_MAX_TARGETS = 500;

const listingBatchUnknownDecision: ListingBatchDecision = {
  outcome: "unknown",
  version: 0,
  message: "The target's outcome is unknown; retry the batch.",
};

/** What an Event Store conflict says about itself; one that only waits for another request says nothing. */
function eventStoreConflict(error: unknown): Readonly<{ details?: Record<string, unknown> }> | null {
  return error instanceof Error && (error as { code?: unknown }).code === "concurrency_conflict"
    ? (error as Readonly<{ details?: Record<string, unknown> }>)
    : null;
}

/**
 * A failure is terminal only when it provably wrote nothing: a changed request or a stale stream version, which
 * names its stream, is `conflict`, a rejection by a known rule is `error` and carries its reason. Anything else (infrastructure, an
 * unreadable owner history) may have committed and is `unknown`, the one outcome a retry re-drives; its text is
 * for operators and is not repeated here.
 */
function classifyListingFailure(error: unknown, version = 0): ListingBatchDecision {
  const unknown = { ...listingBatchUnknownDecision, version };
  if (!(error instanceof Error)) return unknown;
  const { message } = error;
  if (error instanceof MarketplaceAttemptError) {
    if (error.code === "history_incomplete") return unknown;
    return { outcome: error.code === "attempt_conflict" ? "conflict" : "error", version, message };
  }
  if (eventStoreConflict(error)?.details?.streamId) return { outcome: "conflict", version, message };
  if (error instanceof SalesFeeExceedsPriceError)
    return { outcome: "error", version, message: t("marketplace.features.listings.api.route.error.priceBelowFee") };
  if (error instanceof CommercialTermsDomainError)
    // Its own text names the account.
    return { outcome: "error", version, message: t("marketplace.features.listings.api.listingBatch.target.noTerms") };
  const rejected =
    error instanceof MarketplaceListingDomainError ||
    error instanceof MarketplaceListingRequestError ||
    error instanceof TypedIdBoundaryDomainError ||
    error instanceof MarketplaceSalesFeeQuoteStaleError ||
    error instanceof MarketplaceListingEvidenceIncompleteError ||
    error instanceof ListingPreconditionError;
  return rejected ? { outcome: "error", version, message } : unknown;
}

/** The decision for one failed target, with a cause the seller is not shown logged for operators. */
function listingBatchFailure(listingId: string, error: unknown, version = 0): ListingBatchDecision {
  const decision = classifyListingFailure(error, version);
  if (decision.outcome === "unknown" || error instanceof CommercialTermsDomainError)
    logListingFailure([listingId], error);
  return decision;
}

function logListingFailure(targetIds: readonly string[], error: unknown): void {
  console.warn("[marketplace] a listing command failed for a reason the seller is not shown", { targetIds, error });
}

export class MarketplaceSalesFeeQuoteStaleError extends Error {
  public constructor(public readonly currentQuote: MarketplaceListingTermsPreview) {
    super("Fee quote is stale. Refresh the fee preview before continuing.");
    this.name = "MarketplaceSalesFeeQuoteStaleError";
  }
}

export class MarketplaceListingEvidenceIncompleteError extends Error {
  public constructor(public readonly currentReadiness: import("../ui/contracts").MarketplaceListingEvidenceReadiness) {
    super("Listing evidence is incomplete.");
    this.name = "MarketplaceListingEvidenceIncompleteError";
  }
}

export type { MarketplaceBulkListingPriceUpdateInput, MarketplaceBulkListingPriceUpdateOutcome } from "../ui/contracts";
export { marketplaceListingCommandTypes as marketplaceListingCommandInventory } from "../domain/domain";

/**
 * The shipped Listing carrier: `idempotencyKey` stamps the command's owner-stream events and
 * `requestHash`, when supplied, must equal the canonical request. Omitted only by proved internal exemptions.
 */
export type MarketplaceListingAttemptParams = Readonly<{ idempotencyKey: string; requestHash?: string }>;

/** One bulk lifecycle or seller batch; seller families carry exactly one target, the seller account. */
export type MarketplaceListingBatchInput = Readonly<{ accountId: string; batchId: string }> &
  (
    | Readonly<{ family: "listing.pause" | "listing.withdraw"; listingIds: readonly string[] }>
    | Readonly<{
        family: "seller.availability";
        availability:
          | Readonly<{ status: "available" }>
          | Readonly<{
              status: "unavailable";
              reasonCategory: SellerListingAvailabilityReasonCategory | null;
              availableAgainOn: string | null;
              availableAgainAt?: string | null;
            }>;
      }>
    | Readonly<{
        family: "seller.away";
        away:
          | Readonly<{ action: "cancel" }>
          | Readonly<{
              action: "schedule";
              reasonCategory: SellerListingAvailabilityReasonCategory;
              startsAt: string;
              endsAt: string | null;
            }>;
      }>
    | Readonly<{ family: "seller.order-capacity"; maxOpenOrders: number | null }>
  );

export type MarketplaceAuthoritativeListing =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "present"; state: MarketplaceListingState; version: number }>;

type MarketplaceCreateListingParams = MarketplaceListingAttemptParams &
  Readonly<{
    accountId: AccountId;
    inventoryItemId: string;
    priceAmount: string;
    priceCurrencyCode: string;
    publicationScope?: "native" | "channel-only";
    /** Null offers everything in stock, including stock added later. */
    quantityCap: number | null;
    purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
    listingPhotoUploads?: readonly MarketplaceListingPhotoUpload[] | null;
    listingIdOverride?: ListingId;
    /** Aborted when nobody waits for the answer: no further photo is started. */
    signal?: AbortSignal;
  }>;
type MarketplaceCreateListingResult<Fingerprint extends string | null = string | null> = Readonly<{
  listingId: ListingId;
  version: number;
  feeQuoteFingerprint: Fingerprint;
  state: MarketplaceListingState;
}>;
type MarketplaceCreateListing = {
  (
    params: MarketplaceCreateListingParams & { publicationScope: "channel-only" },
    context: EventStoreContext,
  ): Promise<MarketplaceCreateListingResult<null>>;
  (
    params: MarketplaceCreateListingParams & { publicationScope?: "native" },
    context: EventStoreContext,
  ): Promise<MarketplaceCreateListingResult<string>>;
  (params: MarketplaceCreateListingParams, context: EventStoreContext): Promise<MarketplaceCreateListingResult>;
};

export type MarketplaceListingServices = MarketplaceListingCoreServices &
  ListingTargetServices &
  ReturnType<typeof createListingRecovery>;

type MarketplaceListingCoreServices = Readonly<{
  operatorUnlistListing: (
    params: Readonly<{
      listingId: ListingId;
      sourceActionId: ReportedContentActionId;
      listingEnforcementActionId: ListingEnforcementActionId;
      recordedAt: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: ListingId; version: number }>;
  getListingPhotoJpeg: (
    params: Readonly<{
      accountId: string;
      listingId: string;
      photoId: string;
    }>,
  ) => Promise<Readonly<{ body: Uint8Array; etag: string }> | null>;
  commandHandler: CommandHandler<MarketplaceListingCommand, MarketplaceListingState, MarketplaceListingEvent>;
  sellerAvailabilityCommandHandler: CommandHandler<
    SellerListingAvailabilityCommand,
    SellerListingAvailabilityState,
    SellerListingAvailabilityEvent
  >;
  orderCapacityCommandHandler: CommandHandler<
    SellerOrderCapacityCommand,
    SellerOrderCapacityState,
    SellerOrderCapacityEvent
  >;
  createListing: MarketplaceCreateListing;
  /**
   * Creates the one Listing for stock nobody offers yet, following stock. Refuses with `already-listed` when the
   * item has any Listing that is not withdrawn, and with `out-of-stock` when nothing is left to sell.
   * `earlierListingIds` is the item's answer from `findListingIdsByInventoryItem`; Listings made since then are in
   * the item's own registry.
   */
  createListingForUnlistedStock: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: AccountId;
        inventoryItemId: string;
        priceAmount: string;
        priceCurrencyCode: string;
        earlierListingIds: readonly string[];
      }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ listingId: ListingId; version: number }>>;
  /** Every Listing ever created for these items, in one read however many items are asked. */
  findListingIdsByInventoryItem: (
    inventoryItemIds: readonly string[],
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  createBatchDraftListingFromInventorySnapshot: (
    params: Readonly<{
      accountId: string;
      importBatchId: string;
      importRowId: string;
      inventoryItemId: string;
      listingIdOverride: ListingId;
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly { dimensionId: string; optionId: string }[];
      storageLocationId: string;
      storageLocationName: string;
      shipFromCode: string;
      shipFromAddress: AddressSnapshot;
      totalQuantity: number;
      availableQuantity?: number;
      acquisitionCostAmount: string | null;
      acquisitionCostCurrencyCode?: string | null;
      priceAmount: string;
      priceCurrencyCode: string;
      quantityCap: number;
      purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
      listingPhotoUploads?: readonly MarketplaceListingPhotoUpload[] | null;
    }>,
    context: EventStoreContext,
  ) => Promise<{
    listingId: ListingId;
    version: number;
    feeQuoteFingerprint: string;
    /** Inventory's grading as this draft holds it: its number only where the draft took that too. */
    recordedGradedCard?: NonNullable<MarketplaceListingState["gradedCard"]>;
    /** Where the draft ships from: the snapshot's values, or the newer ones Inventory's facts had already brought. */
    shipsFrom: Pick<MarketplaceListingState, "storageLocationName" | "shipFromCode" | "shipFromAddress">;
  }>;
  createListingFromInventorySnapshot: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        inventoryItemId: string;
        catalogItemId: string;
        productId: string;
        selectedOptions: readonly { dimensionId: string; optionId: string }[];
        gradedCard?: MarketplaceListingState["gradedCard"];
        storageLocationId: string;
        storageLocationName: string;
        shipFromCode: string;
        shipFromAddress: AddressSnapshot;
        totalQuantity: number;
        availableQuantity?: number;
        acquisitionCostAmount: string | null;
        acquisitionCostCurrencyCode?: string | null;
        priceAmount: string;
        priceCurrencyCode: string;
        /** Null offers everything in stock, including stock added later. */
        quantityCap: number | null;
        purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
        listingPhotoUploads?: readonly MarketplaceListingPhotoUpload[] | null;
        publicationScope?: "native" | "channel-only";
        listingIdOverride?: ListingId;
        signal?: AbortSignal;
      }>,
    context: EventStoreContext,
  ) => Promise<{
    listingId: ListingId;
    version: number;
    feeQuoteFingerprint: string | null;
    state: MarketplaceListingState;
  }>;
  addListingPhotos: (
    params: Readonly<{
      accountId: string;
      listingId: string;
      listingPhotoUploads: readonly MarketplaceListingPhotoUpload[];
      signal?: AbortSignal;
    }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  draftPhotos: DraftPhotoServices;
  /** Only where photos are stored and Inventory answers for its items. */
  replacementDrafts: ReplacementDraftServices;
  /** Classify an existing active evidence entry into a configured slot/view kind. */
  classifyListingPhoto: (
    params: Readonly<{
      accountId: string;
      listingId: string;
      photoId: string;
      slotId: string | null;
      viewKind: string | null;
      altText?: string | null;
      capturedAt?: string | null;
    }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  /** Say which needed view each of several photos shows, in one write. A photo that can't refuses them all. */
  classifyListingPhotos: (
    params: Readonly<{ accountId: string; listingId: string; views: readonly ListingPhotoView[] }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  /** Replace an active evidence entry with a freshly normalized upload. */
  replaceListingPhoto: (
    params: Readonly<{
      accountId: string;
      listingId: string;
      replacedPhotoId: string;
      upload: MarketplaceListingPhotoUpload;
      slotId?: string | null;
      viewKind?: string | null;
      capturedAt?: string | null;
      signal?: AbortSignal;
    }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  /** Remove an active evidence entry; retained for commitment resolution. */
  removeListingPhoto: (
    params: Readonly<{ accountId: string; listingId: string; photoId: string }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  /** Reorder the active evidence entries. */
  reorderListingPhotos: (
    params: Readonly<{ accountId: string; listingId: string; orderedPhotoIds: readonly string[] }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  /**
   * Builds the immutable Listing Evidence Snapshot for a listing's current
   * active evidence. Offer Acceptance consumes this to publish the committed
   * evidence, including the recorded requirement policy hash.
   */
  getListingEvidenceSnapshot: (
    params: Readonly<{ accountId: string; listingId: string }>,
  ) => Promise<ListingEvidenceSnapshot>;
  getListingReadiness: (
    params: Readonly<{ accountId: string; listingId: string; now?: string | null }>,
  ) => Promise<import("../ui/contracts").MarketplaceListingReadiness>;
  previewListingEvidenceReadiness: (
    params: Readonly<{ accountId: string; inventoryItemId: string; priceAmount: string; now?: string | null }>,
  ) => Promise<import("../ui/contracts").MarketplaceListingEvidenceReadiness>;
  previewListingTerms: (
    params: Readonly<{ accountId: string; priceAmount: string }>,
  ) => Promise<MarketplaceListingTermsPreview>;
  /** What saving a price on a Listing would give its units, beside today's terms. Refuses what saving would refuse. */
  previewListingPrice: (
    params: Readonly<{ accountId: string; listingId: string; priceAmount: string }>,
  ) => Promise<MarketplaceListingPricePreview>;
  previewPublicStandardListingTerms: (
    params: Readonly<{ priceAmount: string }>,
  ) => Promise<MarketplacePublicStandardTermsPreview>;
  createAnonymousListingDraftIntent: (
    params: Readonly<{
      anonymousOwnerId: string;
      sourcePath: string;
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly { dimensionId: string; optionId: string }[];
      productSummary?: string | null;
      priceAmount: string;
      priceCurrencyCode: string;
      quantityCap: number;
      purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
    }>,
  ) => Promise<MarketplaceAnonymousListingDraftIntent>;
  getAnonymousListingDraftIntent: (
    params: Readonly<{
      anonymousOwnerId: string;
      intentId: string;
    }>,
  ) => Promise<MarketplaceAnonymousListingDraftIntent | null>;
  claimAnonymousListingDraftIntent: (
    params: Readonly<{
      anonymousOwnerId: string;
      intentId: string;
      accountId: string;
    }>,
  ) => Promise<MarketplaceAnonymousListingDraftIntent>;
  updateListingPrice: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        listingId: string;
        priceAmount: string;
        priceCurrencyCode: string;
        feeQuoteFingerprint?: string | null;
        /** System callers bind the repair to the stream version they decided from; a moved stream conflicts. */
        expectedVersion?: number;
      }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  /**
   * Chunked multi-listing price-update append, part of the m113 (repricing
   * at scale) throughput lane: applies many `UpdateListingPrice` commands
   * amortized across `marketplaceListingBulkPriceUpdatePolicy`-sized
   * chunks, one advisory-lock window and one multi-row event INSERT per
   * chunk, with the lane yielding between chunks so a bulk repricing run
   * cannot starve interactive listing edits. One listing's version
   * conflict, domain error (e.g. a withdrawn listing), or stale fee quote
   * is isolated to that listing -- every other listing in the batch still
   * applies. Consumed by the future bulk-ingestion on-ramp, `pricing`'s
   * `applyRecommendations`, and the policy evaluation engine; all funnel
   * through this same path.
   *
   * Terms resolution (m113 repricing-at-scale throughput lane): every
   * listing in `params.updates` belongs to the SAME `params.accountId`, so
   * the account's commercial terms are resolved into one session for the
   * whole call -- not once per listing or chunk. Each price update requotes
   * every pre-existing fee-lock tranche from that tranche's own stored
   * terms. `feeQuoteFingerprint` stays optional per update: when a caller
   * supplies one (e.g. a human confirming a previewed price), it must still match the freshly-resolved quote or
   * the update is isolated as an error,
   * exactly like `updateListingPrice`; when omitted (bulk/system callers
   * with no separate preview step), the stored terms still apply with no
   * confirmation required.
   */
  applyBulkListingPriceUpdates: (
    params: Readonly<{
      accountId: string;
      /**
       * The batch identity whose terminal vector Marketplace persists; each update's attempt defaults to it.
       * Omitted only by the exempt repricing engine (`repricing:` keys), by callers that judge every Listing again
       * before each send and key each update themselves, and by keyless internal callers.
       */
      batchId?: string;
      updates: readonly MarketplaceBulkListingPriceUpdateInput[];
    }>,
    context: EventStoreContext,
  ) => Promise<readonly MarketplaceBulkListingPriceUpdateOutcome[]>;
  /**
   * One bulk lifecycle or seller batch: one batch id, one target attempt per target (the batch id bound to that
   * target), and a persisted terminal vector. A retry returns every terminal target as recorded and re-drives only
   * the targets the vector holds as `unknown`.
   */
  applyListingBatch: (
    params: MarketplaceListingBatchInput,
    context: EventStoreContext,
  ) => Promise<MarketplaceListingBatchResult>;
  /** The persisted terminal vector of a batch, or null when it never recorded one; read-only. */
  lookupListingBatch: (
    params: Readonly<{ accountId: string; family: MarketplaceListingBatchFamily; batchId: string }>,
  ) => Promise<MarketplaceListingBatchResult | null>;
  /**
   * A Listing's complete authoritative stream for seed and clamp decisions that must never trust a projection.
   * An empty stream is `absent`; a history that does not open with this Listing's creation for this owner, or
   * cannot be folded, throws `history_incomplete` so the caller writes nothing.
   */
  readAuthoritativeListing: (
    params: Readonly<{ listingId: string; accountId: string }>,
  ) => Promise<MarketplaceAuthoritativeListing>;
  /**
   * Whether a Listing is off sale for a channel whose Orders can't be seen, from its complete stream. The pause
   * stands unbroken from `since` to `version`: Orders, and any change to a sold-out Listing, move the version
   * without ending it. Any other change does, and `since` is null when no such pause stands.
   */
  readInboundDarkPause: (
    params: Readonly<{ listingId: string; accountId: string }>,
  ) => Promise<Readonly<{ version: number; since: number | null; soldOut: boolean }> | null>;
  /** Ends that pause for a sold-out Listing, which stays sold out until it has units again. */
  endInboundDarkPause: (
    params: Readonly<{ listingId: string; expectedVersion: number }>,
    context: EventStoreContext,
  ) => Promise<void>;
  updateListingQuantityCap: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        listingId: string;
        /** Null offers everything in stock, including stock added later. A number is a limit nothing raises. */
        quantityCap: number | null;
        purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
        feeQuoteFingerprint?: string | null;
      }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  updateListingPurchaseLimits: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        listingId: string;
        purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
      }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  setListingCertificationNumber: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        listingId: string;
        certificationNumber: string;
      }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  publishListing: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        listingId: string;
        feeQuoteFingerprint?: string | null;
        /** System callers bind the publication to the stream version they decided from; a moved stream conflicts. */
        expectedVersion?: number;
      }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number }>;
  pauseListing: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        listingId: string;
        reason?: "seller" | "policy-input-missing" | "channel-inbound-dark";
        /** System callers bind the pause to the stream version they decided from; a moved stream conflicts. */
        expectedVersion?: number;
      }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number; noOp?: true }>;
  withdrawListing: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        listingId: string;
        /** System callers bind the withdrawal to the stream version they decided from; a moved stream conflicts. */
        expectedVersion?: number;
      }>,
    context: EventStoreContext,
  ) => Promise<{ listingId: string; version: number; noOp?: true }>;
  getSellerListingAvailability: (accountId: string) => ReturnType<typeof getSellerListingAvailability>;
  disableSellerListingAvailability: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        scope?: AwayScope;
        preserveOtherSide?: boolean;
        reasonCategory: SellerListingAvailabilityReasonCategory | null;
        availableAgainOn: string | null;
        /**
         * The authoritative resume instant, captured client-side (seller-local
         * start-of-day for the chosen date). Optional for back-compat with
         * system callers and non-JS form submits, which fall back to the
         * informational-only `availableAgainOn` date.
         */
        availableAgainAt?: string | null;
      }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: string; version: number; status: "unavailable" }>;
  enableSellerListingAvailability: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        /** Defaults to `"seller"`; the auto-resume sweep passes `"scheduled"`. */
        enabledBy?: SellerListingAvailabilityEnabledBy;
        /** Compare-and-swap guard for a scheduled enable; see the domain command's `dueBy` doc comment. */
        dueBy?: string | null;
      }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: string; version: number; status: "available" }>;
  getSellerOrderCapacity: (accountId: string) => ReturnType<typeof getSellerOrderCapacity>;
  setSellerOrderCapacity: (
    params: MarketplaceListingAttemptParams & Readonly<{ accountId: string; maxOpenOrders: number }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: string; version: number; maxOpenOrders: number }>;
  clearSellerOrderCapacity: (
    params: MarketplaceListingAttemptParams & Readonly<{ accountId: string }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: string; version: number; maxOpenOrders: null }>;
  /**
   * Auto-resume sweep: finds seller listing availability rows whose Resume
   * Instant has passed while still `unavailable` and auto-enables them with
   * `enabledBy: "scheduled"` provenance. Bounded to one due-index query and
   * batch per call (mirrors `sweepReviewWindowExpirations`) -- the scheduled
   * runner's own interval cadence drains any remainder on the next tick.
   * Each restore is compare-and-swap protected against a lost race (see
   * `EnableSellerListingAvailabilityCommand.dueBy`): a seller who manually
   * enabled or pushed their Resume Instant forward between this sweep's
   * read and its command is never overridden, and that lost race counts as
   * `skipped`, never `failed`.
   */
  sweepDueSellerAvailabilityRestores: (
    params: Readonly<{ now?: string; limit?: number }> | undefined,
    context: EventStoreContext,
  ) => Promise<{ checked: number; restored: number; skipped: number }>;
  /**
   * Books a future away period: Seller Listing Availability will
   * auto-disable at `startsAt` (Away Window start sweep) and, once away,
   * ride the existing Resume Instant sweep back to available at `endsAt`.
   * At most one pending window may exist -- cancel the existing one first
   * to reschedule.
   */
  scheduleSellerAwayWindow: (
    params: MarketplaceListingAttemptParams &
      Readonly<{
        accountId: string;
        startsAt: string;
        endsAt: string | null;
        reasonCategory: SellerListingAvailabilityReasonCategory;
        scope?: AwayScope;
      }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: string; version: number }>;
  /** Cancels the pending Away Window, if any; no-ops when none exists. */
  cancelScheduledAwayWindow: (
    params: MarketplaceListingAttemptParams & Readonly<{ accountId: string }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: string; version: number }>;
  /**
   * Away Window start sweep: finds pending windows whose `startsAt` has
   * passed and disables the account with `disabledBy: "scheduled"`,
   * `reasonCategory` and `availableAgainAt` taken from the window itself.
   * The window's end boundary then rides the existing Resume Instant sweep
   * (`sweepDueSellerAvailabilityRestores`) for free -- this sweep only ever
   * handles the start. Each disable is compare-and-swap protected (see
   * `DisableSellerListingAvailabilityCommand.dueBy`): a seller who
   * cancelled the window between this sweep's read and its command is
   * never overridden, and that lost race counts as `skipped`, never
   * `failed`.
   */
  sweepDueSellerAwayWindowStarts: (
    params: Readonly<{ now?: string; limit?: number }> | undefined,
    context: EventStoreContext,
  ) => Promise<{ checked: number; started: number; skipped: number }>;
  listSellerListings: (params: Parameters<typeof listSellerListings>[1]) => ReturnType<typeof listSellerListings>;
  getSellerListingStatusCounts: (accountId: string) => ReturnType<typeof getSellerListingStatusCounts>;
  listSellerInventoryItemSupply: (
    params: Parameters<typeof listSellerInventoryItemSupply>[1],
  ) => ReturnType<typeof listSellerInventoryItemSupply>;
  hasSellerSupplyLocationNamed: (
    params: Parameters<typeof hasSellerSupplyLocationNamed>[1],
  ) => ReturnType<typeof hasSellerSupplyLocationNamed>;
  getSellerListing: (listingId: string, accountId: string) => ReturnType<typeof getSellerListing>;
  getListingEvidenceCoverage: (params: Readonly<{ accountId: string; listingId: string; now?: string }>) => Promise<{
    listingId: string;
    listingStatus: string;
    evidence: readonly MarketplaceListingPhoto[];
    policyHash: string;
    policyVersion: number | null;
    requirements: Awaited<ReturnType<typeof evaluateListingEvidencePolicy>>["requirements"];
    coverage: ReturnType<typeof evaluateEvidenceCoverage>;
    updatedAt: string;
  }>;
  listSellerListingFeeHistory: (
    params: Readonly<{ listingId: string; accountId: string }>,
  ) => Promise<readonly MarketplaceListingFeeHistoryEntry[]>;
  listSellerListingFeeLockReport: (
    params: Parameters<typeof listSellerListingFeeLockReport>[1],
  ) => Promise<{ items: MarketplaceListingFeeLockReportEntry[]; total: number }>;
  getMarketSummaryForItem: (itemId: string) => ReturnType<typeof getMarketSummaryForItem>;
  listItemListings: (productId: string, listingId?: string) => ReturnType<typeof listItemListings>;
  getInventoryItemSupply: (itemId: string, accountId?: string) => ReturnType<typeof getInventoryItemSupply>;
  loadListingState: (listingId: string) => Promise<MarketplaceListingState>;
  /** This seller's Listing and the version a command can name to apply only over it, or null when it has none. */
  loadOwnedListing: (
    params: Readonly<{ listingId: string; accountId: string }>,
  ) => Promise<Readonly<{ state: MarketplaceListingState; version: number }> | null>;
  reconcileInventoryCapacity: (inventoryItemId: string) => Promise<void>;
  /** Raises an active Listing that offers everything in stock to the stock its item has now. */
  raiseListingFollowingStock: (listingId: string) => Promise<void>;
  /** The same for each of an item's Listings. */
  raiseListingsFollowingStock: (inventoryItemId: string) => Promise<void>;
  /** The same for the item a Listing sells, after that Listing gave units back. */
  raiseListingsBesideListing: (listingId: string) => Promise<void>;
  /**
   * Takes the units of an Order or a channel sale off a Listing's typed quantity, once for each. A channel sale can
   * arrive late: one made before the seller last set the quantity is not part of it.
   */
  sellListingQuantity: (
    sale: Readonly<{ listingId: string; orderId: string; units: number; soldAt?: string }>,
  ) => Promise<void>;
  /**
   * Puts back what `sellListingQuantity` took for this Order or channel sale, once, with the fee terms the units had.
   * With `unlessSetSince`, nothing returns to a quantity the seller has set after the sale.
   */
  returnListingQuantity: (
    sale: Readonly<{ listingId: string; orderId: string; unlessSetSince?: true }>,
  ) => Promise<void>;
  projectors: readonly ProjectionHandlerSet[];
}>;

type ListingRuntimeDeps = MarketplaceRuntimeDeps &
  Readonly<{
    commercialTermsResolver: CommercialTermsResolver;
  }>;

export type MarketplaceListingPhotoUpload = Readonly<{
  body: Uint8Array;
  contentType: string;
  originalFilename: string | null;
  altText?: string | null;
  slotId?: string | null;
  viewKind?: string | null;
  capturedAt?: string | null;
}>;

type AnonymousListingDraftIntentRow = Readonly<{
  intent_id: string;
  anonymous_owner_id: string;
  source_path: string;
  catalog_item_id: string;
  product_id: string;
  selected_options: unknown;
  product_summary: string | null;
  price_amount: string;
  price_currency_code: string | null;
  quantity_cap: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  status: "active" | "claimed" | "expired";
  claimed_account_id: string | null;
  claimed_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}>;

function normalizeAnonymousListingDraftRow(
  row: AnonymousListingDraftIntentRow,
): MarketplaceAnonymousListingDraftIntent {
  return {
    ...row,
    selected_options: normalizeSelectedOptions(row.selected_options),
    price_amount: String(row.price_amount),
    price_currency_code: row.price_currency_code,
  };
}

function normalizeSelectedOptions(value: unknown): readonly { dimensionId: string; optionId: string }[] {
  return Array.isArray(value)
    ? value
        .map((entry) =>
          entry && typeof entry === "object"
            ? {
                dimensionId: String((entry as Record<string, unknown>).dimensionId ?? "").trim(),
                optionId: String((entry as Record<string, unknown>).optionId ?? "").trim(),
              }
            : null,
        )
        .filter((entry): entry is { dimensionId: string; optionId: string } =>
          Boolean(entry?.dimensionId && entry.optionId),
        )
    : [];
}

function normalizePositiveInteger(value: unknown, message: string) {
  const numeric = Number(value);
  assert(Number.isInteger(numeric) && numeric > 0 && numeric <= MAX_LISTING_QUANTITY, message);
  return numeric;
}

function normalizeOptionalPositiveInteger(value: unknown, message: string) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  return normalizePositiveInteger(value, message);
}

function normalizePriceAmount(value: unknown) {
  const normalized = String(value ?? "").trim();
  const cents = tryMoneyToCents(normalized);
  assert(cents !== null, "Listing price must use dollars and cents within the supported money range.");
  assert(cents > 0n, "Listing price must be greater than zero.");
  return centsToMoneyAmount(cents);
}

function normalizeAnonymousOwnerId(value: string) {
  const normalized = value.trim();
  assert(isGuestOwnerId(normalized), "Anonymous listing draft owner is required.");
  return normalized;
}

export function createMarketplaceListingRuntime(deps: ListingRuntimeDeps): MarketplaceListingServices {
  const photoLines = createListingPhotoLines(deps.listingPhotoImageWork);
  const listingCodec = createPassthroughDomainEventCodec<MarketplaceListingEvent>();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: listingCodec,
    initialState: () => initialMarketplaceListingState,
    evolve: evolveMarketplaceListing,
    decide: decideUnfencedMarketplaceListing,
    snapshots: {
      store: createPostgresAggregateSnapshotStore<MarketplaceListingState>({ db: deps.db }),
      schemaVersion: MARKETPLACE_LISTING_SNAPSHOT_SCHEMA_VERSION,
      everyNEvents: MARKETPLACE_LISTING_SNAPSHOT_EVERY_N_EVENTS,
    },
  });
  const capacityCodec = createPassthroughDomainEventCodec<InventoryListingCapacityEvent>();
  const { repository: inventoryListingCapacityRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: capacityCodec,
    initialState: () => initialInventoryListingCapacityState,
    evolve: evolveInventoryListingCapacity,
    decide: decideInventoryListingCapacity,
  });
  const sellerAvailabilityCodec = createPassthroughDomainEventCodec<SellerListingAvailabilityEvent>();
  const { commandHandler: sellerAvailabilityCommandHandler, repository: sellerAvailabilityRepository } =
    createAggregateCommandHandler({
      eventStore: deps.eventStore,
      codec: sellerAvailabilityCodec,
      initialState: () => initialSellerListingAvailabilityState,
      evolve: evolveSellerListingAvailability,
      decide: decideSellerListingAvailability,
    });
  const orderCapacityCodec = createPassthroughDomainEventCodec<SellerOrderCapacityEvent>();
  const { commandHandler: orderCapacityCommandHandler, repository: orderCapacityRepository } =
    createAggregateCommandHandler({
      eventStore: deps.eventStore,
      codec: orderCapacityCodec,
      initialState: () => initialSellerOrderCapacityState,
      evolve: evolveSellerOrderCapacity,
      decide: decideSellerOrderCapacity,
    });

  function attemptFor(
    mutationKind: MarketplaceListingMutationKind,
    params: Readonly<{ idempotencyKey?: string; requestHash?: string; accountId: string }>,
    request: Record<string, unknown>,
    targetId?: string,
    listingIdOverride?: string | null,
  ): ListingAttempt | null {
    return listingAttempt({
      idempotencyKey: params.idempotencyKey ?? "",
      requestHash: params.requestHash,
      mutationKind,
      accountId: params.accountId,
      targetId,
      listingIdOverride,
      request,
    });
  }

  /** One owner-stream append whose events carry the attempt's deterministic ids and recorded hash. */
  async function appendAttemptCommand<State, Command, Event extends DomainEvent>(
    owner: Readonly<{
      handler: CommandHandler<Command, State, Event>;
      repository: AggregateRepository<State, Event>;
      decide: (state: State, command: Command) => readonly Event[];
      evolve: (state: State, event: Event) => State;
      codec: DomainEventCodec<Event>;
    }>,
    input: Readonly<{ streamId: string; command: Command; context: EventStoreContext; expectedVersion?: number }>,
    attempt: ListingAttempt | null,
  ): Promise<Readonly<{ state: State; version: number; newEvents: readonly Event[] }>> {
    if (!attempt) return owner.handler(input);
    const loaded = await owner.repository.load(input.streamId);
    assertExpectedListingVersion(input.streamId, input.expectedVersion, loaded.version);
    const newEvents = owner.decide(loaded.state, input.command);
    if (newEvents.length === 0) return { state: loaded.state, version: loaded.version, newEvents };
    const storedEvents = await deps.eventStore.appendToStream({
      streamId: input.streamId,
      expectedVersion: loaded.version,
      context: input.context,
      events: stampListingAttemptEvents(attempt, newEvents.map(owner.codec.encode)),
    });
    recordCommittedEvents(storedEvents);
    const state = applyEvents(loaded.state, owner.evolve, newEvents);
    const version = storedEvents.at(-1)?.streamVersion ?? loaded.version;
    owner.repository.scheduleSnapshot?.({ streamId: input.streamId, loaded, storedEvents, state });
    return { state, version, newEvents };
  }
  function assertExpectedListingVersion(streamId: string, expected: number | undefined, actual: number) {
    if (expected !== undefined && actual !== expected)
      throw createEventStoreError("concurrency_conflict", "The Listing changed after the caller decided.", {
        streamId,
        expectedVersion: expected,
        actualVersion: actual,
      });
  }
  const listingOwner = {
    handler: commandHandler,
    repository,
    decide: decideMarketplaceListing,
    evolve: evolveMarketplaceListing,
    codec: listingCodec,
  };
  const sellerAvailabilityOwner = {
    handler: sellerAvailabilityCommandHandler,
    repository: sellerAvailabilityRepository,
    decide: decideSellerListingAvailability,
    evolve: evolveSellerListingAvailability,
    codec: sellerAvailabilityCodec,
  };
  const orderCapacityOwner = {
    handler: orderCapacityCommandHandler,
    repository: orderCapacityRepository,
    decide: decideSellerOrderCapacity,
    evolve: evolveSellerOrderCapacity,
    codec: orderCapacityCodec,
  };

  /**
   * Resolves the marketplace listing-gate policy currently in effect. When
   * no `policies` runtime is wired (standalone/test usage) this falls back
   * to the compiled launch values -- an empty or absent policy table can
   * never break listing creation or publication.
   */
  async function resolveListingGatePolicy(): Promise<MarketplaceListingGatePolicyValue> {
    if (!deps.policies) {
      return marketplaceListingGatePolicy.defaultValue;
    }
    const resolved = await deps.policies.resolvePolicy(marketplaceListingGatePolicy);
    return resolved.value;
  }

  /**
   * Resolves the chunk size and inter-chunk yield interval for
   * `applyBulkListingPriceUpdates`. Same compiled-fallback posture as
   * `resolveListingGatePolicy`: an empty or absent policy table can never
   * break bulk repricing.
   */
  async function resolveBulkPriceUpdatePolicy() {
    if (!deps.policies) {
      return marketplaceListingBulkPriceUpdatePolicy.defaultValue;
    }
    const resolved = await deps.policies.resolvePolicy(marketplaceListingBulkPriceUpdatePolicy);
    return resolved.value;
  }

  /**
   * Whether another change came first, so the command can be decided again. After a COMMIT without an answer it can't:
   * the change may be stored, also a moment later, and deciding again could refuse what was done.
   */
  function isConcurrencyConflict(error: unknown): error is EventStoreError {
    return (
      Boolean(error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict") &&
      !isPgCommitOutcomeUnknown(error)
    );
  }

  /**
   * Runs a command whose stream moved after it was read again, from the new state. Each pass starts from the
   * attempt's own receipt, so a send that already committed is answered, not repeated.
   */
  async function decidedAgainOnConflict<Result>(decide: () => Promise<Result>): Promise<Result> {
    for (let pass = 0; ; pass += 1) {
      try {
        return await decide();
      } catch (error) {
        if (!isConcurrencyConflict(error) || pass === 4) throw error;
      }
    }
  }

  const findListingIdsByInventoryItem = (inventoryItemIds: readonly string[]) =>
    readListingIdsCreatedForItems(deps.db, inventoryItemIds);

  async function discoverInventoryListingIds(inventoryItemId: string): Promise<readonly string[]> {
    return (await findListingIdsByInventoryItem([inventoryItemId])).get(inventoryItemId)!;
  }

  async function commitListingCreation(
    listingStreamId: string,
    inventoryItemId: string,
    command: Omit<Extract<MarketplaceListingCommand, { type: "CreateListing" }>, "feeLock" | "quantityCap">,
    offer: (
      registeredListingIds: readonly string[],
    ) => Promise<Readonly<{ feeLock: MarketplaceListingFeeLock | null; quantityCap: number }>>,
    context: EventStoreContext,
    stamp: ListingAttempt | null = null,
    creationSource?: InventoryDraftSource,
    earlierListingIds?: readonly string[],
  ): Promise<{ version: number; state: MarketplaceListingState }> {
    const appendToStreams = deps.eventStore.appendToStreams;
    assertSupplied(appendToStreams, "Atomic inventory listing registration is unavailable.");
    const capacityStreamId = inventoryListingCapacityStreamId(inventoryItemId);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [listing, capacity] = await Promise.all([
        repository.load(listingStreamId),
        inventoryListingCapacityRepository.load(capacityStreamId),
      ]);
      if (listing.state.listingId !== null) {
        assert(
          listing.state.accountId === command.accountId &&
            listing.state.publicationScope === (command.publicationScope ?? "native"),
          "Listing creation identity or publication scope changed.",
        );
        return { version: listing.version, state: listing.state };
      }
      const discoveredListingIds =
        capacity.state.listingIds.length === 0
          ? (earlierListingIds ?? (await discoverInventoryListingIds(inventoryItemId)))
          : [];
      const offered = await offer([...capacity.state.listingIds, ...discoveredListingIds]);
      const listingEvents = decideMarketplaceListing(listing.state, { ...command, ...offered }, creationSource);
      const capacityEvents = decideInventoryListingCapacity(capacity.state, {
        type: "RegisterInventoryListings",
        inventoryItemId,
        listingIds: [...discoveredListingIds, command.listingId],
      });
      try {
        const results = await appendToStreams([
          {
            streamId: capacityStreamId,
            expectedVersion: capacity.version,
            context,
            events: capacityEvents.map(capacityCodec.encode),
          },
          {
            streamId: listingStreamId,
            expectedVersion: listing.version,
            context,
            events: stampListingAttemptEvents(stamp, listingEvents.map(listingCodec.encode)),
          },
        ]);
        recordCommittedEvents(results.flatMap((result) => result.storedEvents));
        return {
          version: listing.version + listingEvents.length,
          state: listingEvents.reduce(evolveMarketplaceListing, listing.state),
        };
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === 4) {
          throw error;
        }
      }
    }
    throw new Error("Inventory listing registration did not converge.");
  }

  async function commitCapacityBoundListingCommand(
    listingId: string,
    accountId: string,
    command:
      | MarketplaceListingCommand
      | Readonly<{
          type: "ReconcileInventoryCapacity";
          intent: "pause" | "recover" | "follow-stock";
        }>
      | ReturnSoldQuantityCommand,
    context: EventStoreContext,
    stamp: ListingAttempt | null = null,
    expectedListingVersion?: number,
  ): Promise<number> {
    const appendToStreams = deps.eventStore.appendToStreams;
    assertSupplied(appendToStreams, "Atomic inventory listing capacity writes are unavailable.");
    const listingStreamId = `marketplace.listing-${listingId}`;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const listing = await repository.load(listingStreamId);
      if (listing.state.listingId === null || listing.state.accountId !== accountId) {
        throw new MarketplaceListingDomainError("listing-not-found", "Listing not found.");
      }
      assertExpectedListingVersion(listingStreamId, expectedListingVersion, listing.version);
      assert(listing.state.inventoryItemId, "Listing inventory item is missing.");
      const inventoryItemId = listing.state.inventoryItemId;
      const capacityStreamId = inventoryListingCapacityStreamId(inventoryItemId);
      const capacity = await inventoryListingCapacityRepository.load(capacityStreamId);
      const discoveredListingIds =
        capacity.state.listingIds.length === 0 ? await discoverInventoryListingIds(inventoryItemId) : [];
      const registeredListingIds = [
        ...new Set([...capacity.state.listingIds, ...discoveredListingIds, listingId]),
      ].sort();
      const otherListings = await loadInventoryListings(
        registeredListingIds.filter((registeredListingId) => registeredListingId !== listingId),
      );
      const supply = await getInventoryItemSupply(deps.db, inventoryItemId);
      if (!supply) {
        throw new MarketplaceListingDomainError("inventory-item-not-found", "Inventory item not found.");
      }
      const otherStates = otherListings.map((aggregate) => aggregate.state);
      let listingEvents: readonly MarketplaceListingEvent[];
      if (command.type === "ReconcileInventoryCapacity") {
        if (command.intent === "pause") {
          if (
            listing.state.status !== "active" ||
            activeListingsFit([listing.state, ...otherStates], supply.available_quantity)
          )
            return listing.version;
          listingEvents = decideMarketplaceListing(listing.state, {
            type: "PauseListing",
            reason: "inventory-capacity",
          });
        } else if (command.intent === "follow-stock") {
          const { status, followsStock, priceAmount } = listing.state;
          const quantityCap = unofferedQuantity(otherStates, supply.available_quantity);
          const addedUnitCount = quantityCap - listing.state.quantityCap;
          if (status !== "active" || !followsStock || addedUnitCount <= 0) return listing.version;
          assert(priceAmount, "Listing price is missing.");
          listingEvents = decideMarketplaceListing(listing.state, {
            type: "UpdateListingQuantityCap",
            quantityCap,
            addedUnitsFeeLock: feeLockFromMarketplaceTermsQuote(
              addedUnitCount,
              await quoteListingTerms(accountId, priceAmount),
            ),
          });
        } else {
          if (
            listing.state.status !== "paused" ||
            listing.state.pauseReason !== "inventory-capacity" ||
            listing.state.publicationScope !== "native" ||
            !activeListingsFit([{ ...listing.state, status: "active" }, ...otherStates], supply.available_quantity)
          )
            return listing.version;
          listingEvents = await inventoryCapacityRecoveryEvents(listing.state);
        }
      } else if (command.type === "SellListingQuantity" || command.type === "ReturnSoldQuantity") {
        // The append below expects the version just loaded, so a use recorded meanwhile conflicts and is seen here.
        const uses = await readListingQuantityUses(listingStreamId, command.orderId);
        if (command.type === "SellListingQuantity") {
          const soldBeforeSet = command.soldAt && uses.setAt && Date.parse(command.soldAt) < Date.parse(uses.setAt);
          if (uses.sold || soldBeforeSet) return listing.version;
          listingEvents = decideMarketplaceListing(listing.state, command);
        } else {
          const sold = uses.sold?.feeLocks ?? [];
          const { priceAmount } = listing.state;
          if (uses.returned || sold.length === 0 || !priceAmount) return listing.version;
          if (command.unlessSetSince && uses.setSinceSold) return listing.version;
          listingEvents = decideMarketplaceListing(listing.state, {
            type: "ReturnListingQuantity",
            orderId: command.orderId,
            feeLocks: unitsThatFit(
              sold.map((lock) => requoteMarketplaceListingFeeLock(lock, priceAmount)),
              listing.state,
              otherStates,
              supply.available_quantity,
            ),
          });
        }
      } else {
        listingEvents = decideMarketplaceListing(listing.state, command);
      }
      if (listingEvents.length === 0) return listing.version;
      let nextListing = applyEvents(listing.state, evolveMarketplaceListing, listingEvents);
      const soldOut = isListingQuantitySold(listing.state);
      if (soldOut && nextListing.pauseReason === "inventory-capacity") {
        // It offers units again and nothing else kept it off sale. A new quantity must be in stock; returned
        // units that don't fit wait like any other shortage.
        const onSale = [{ ...nextListing, status: "active" }, ...otherStates];
        if (command.type === "UpdateListingQuantityCap")
          assertActiveListingCapacity(onSale, supply.available_quantity, true);
        if (nextListing.publicationScope === "native" && activeListingsFit(onSale, supply.available_quantity)) {
          listingEvents = [...listingEvents, ...(await inventoryCapacityRecoveryEvents(nextListing))];
          nextListing = applyEvents(listing.state, evolveMarketplaceListing, listingEvents);
        }
      }
      // A shortage pause may need several serialized commands before the total fits. An Order's units are already
      // out of stock, or back in it. A draft that follows stock goes on sale with whatever is left of it.
      const checksStock =
        command.type === "ReconcileInventoryCapacity"
          ? nextListing.status === "active"
          : !soldOut && command.type !== "SellListingQuantity" && command.type !== "ReturnSoldQuantity";
      if (checksStock)
        assertActiveListingCapacity(
          [nextListing, ...otherStates],
          supply.available_quantity,
          command.type === "PublishListing"
            ? listing.state.status === "draft" && !listing.state.followsStock
            : nextListing.quantityCap > listing.state.quantityCap,
        );
      const registrationEvents = decideInventoryListingCapacity(capacity.state, {
        type: "RegisterInventoryListings",
        inventoryItemId,
        listingIds: registeredListingIds,
      });
      const capacityEvents = [
        ...registrationEvents,
        ...decideInventoryListingCapacity(
          applyEvents(capacity.state, evolveInventoryListingCapacity, registrationEvents),
          {
            type: "CommitInventoryListingCapacity",
            inventoryItemId,
            listingId,
            quantityCap: nextListing.quantityCap,
          },
        ),
      ];

      try {
        const results = await appendToStreams([
          {
            streamId: capacityStreamId,
            expectedVersion: capacity.version,
            context,
            events: capacityEvents.map(capacityCodec.encode),
          },
          {
            streamId: listingStreamId,
            expectedVersion: listing.version,
            context,
            events: stampListingAttemptEvents(stamp, listingEvents.map(listingCodec.encode)),
          },
        ]);
        recordCommittedEvents(results.flatMap((result) => result.storedEvents));
        repository.scheduleSnapshot?.({
          streamId: listingStreamId,
          loaded: listing,
          storedEvents: results.find((result) => result.streamId === listingStreamId)?.storedEvents ?? [],
          state: nextListing,
        });
        return listing.version + listingEvents.length;
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === 4) {
          throw error;
        }
      }
    }
    throw new Error("Inventory listing capacity write did not converge.");
  }

  /**
   * What this Order or channel sale has already taken from the Listing's typed quantity, whether it was put back, when
   * the quantity was last set, and whether that was after the sale took its units.
   */
  async function readListingQuantityUses(listingStreamId: string, orderId: string) {
    const uses: Partial<Record<ListingQuantityUse["change"], ListingQuantityUse>> = {};
    let setAt: string | null = null;
    let setSinceSold = false;
    for (const { eventType, payload, recordedAt } of await readCompleteStream(deps.eventStore, {
      streamId: listingStreamId,
    })) {
      const use = (payload as { quantityUse?: ListingQuantityUse } | null)?.quantityUse;
      if (use?.orderId === orderId) uses[use.change] = use;
      if (use || !LISTING_QUANTITY_SET_EVENTS.has(eventType)) continue;
      setAt = recordedAt;
      setSinceSold = uses.sold !== undefined;
    }
    return { ...uses, setAt, setSinceSold };
  }

  async function commitListingQuantityUse(
    listingId: string,
    command: SellListingQuantityCommand | ReturnSoldQuantityCommand,
  ) {
    const { accountId } = (await repository.load(`marketplace.listing-${listingId}`)).state;
    if (!accountId) return;
    await commitCapacityBoundListingCommand(listingId, accountId, command, createMarketplaceSystemContext(accountId));
  }

  async function registeredInventoryListingIds(inventoryItemId: string): Promise<readonly string[]> {
    const capacity = await inventoryListingCapacityRepository.load(inventoryListingCapacityStreamId(inventoryItemId));
    return capacity.state.listingIds.length > 0
      ? capacity.state.listingIds
      : await discoverInventoryListingIds(inventoryItemId);
  }

  /** Everything in stock for one Listing: what the item's other active Listings leave, and at least one unit. */
  async function everythingInStock(
    registeredListingIds: readonly string[],
    listingId: string,
    availableQuantity: number,
  ): Promise<number> {
    const others = await loadInventoryListings(registeredListingIds.filter((registered) => registered !== listingId));
    return Math.max(
      1,
      unofferedQuantity(
        others.map((other) => other.state),
        availableQuantity,
      ),
    );
  }

  async function assertStockUnlisted(
    registeredListingIds: readonly string[],
    listingId: string,
    availableQuantity: number,
  ) {
    const others = await loadInventoryListings(registeredListingIds.filter((registered) => registered !== listingId));
    if (others.some(({ state }) => state.listingId !== null && state.status !== "withdrawn"))
      throw new MarketplaceListingDomainError("already-listed", "This stock already has a Listing.");
    if (availableQuantity < 1) throw new MarketplaceListingDomainError("out-of-stock", "Nothing is left to sell.");
  }

  async function raiseListingFollowingStock(listingId: string) {
    const { state: listing } = await repository.load(`marketplace.listing-${listingId}`);
    if (listing.status !== "active" || !listing.followsStock || !listing.accountId) return;
    await commitCapacityBoundListingCommand(
      listingId,
      listing.accountId,
      { type: "ReconcileInventoryCapacity", intent: "follow-stock" },
      createMarketplaceSystemContext(listing.accountId),
    );
  }

  async function raiseListingsFollowingStock(inventoryItemId: string) {
    // Only a Listing the registry knows can follow stock: creation registers it.
    const { state } = await inventoryListingCapacityRepository.load(inventoryListingCapacityStreamId(inventoryItemId));
    for (const listingId of [...state.listingIds].sort()) await raiseListingFollowingStock(listingId);
  }

  async function raiseListingsBesideListing(listingId: string) {
    const { state: listing } = await repository.load(`marketplace.listing-${listingId}`);
    if (listing.inventoryItemId) await raiseListingsFollowingStock(listing.inventoryItemId);
  }

  async function reconcileInventoryCapacity(inventoryItemId: string) {
    const supply = await getInventoryItemSupply(deps.db, inventoryItemId);
    if (!supply) {
      return;
    }

    const listingIds = await registeredInventoryListingIds(inventoryItemId);
    // Enumerate the item registry, not a seller's first page or lagging Listing projection.
    const listings = await loadInventoryListings([...listingIds].sort());
    let active = listings.map((listing) => listing.state).filter((state) => state.status === "active");
    for (const listing of [...listings].reverse()) {
      if (activeListingsFit(active, supply.available_quantity)) break;
      if (listing.state.status !== "active" || !listing.state.listingId || !listing.state.accountId) continue;
      const version = await commitCapacityBoundListingCommand(
        listing.state.listingId,
        listing.state.accountId,
        {
          type: "ReconcileInventoryCapacity",
          intent: "pause",
        },
        createMarketplaceSystemContext(listing.state.accountId),
      );
      if (version > listing.version) active = active.filter((state) => state !== listing.state);
    }
    for (const listing of listings) {
      if (listing.state.pauseReason !== "inventory-capacity" || !listing.state.listingId || !listing.state.accountId)
        continue;
      await commitCapacityBoundListingCommand(
        listing.state.listingId,
        listing.state.accountId,
        {
          type: "ReconcileInventoryCapacity",
          intent: "recover",
        },
        createMarketplaceSystemContext(listing.state.accountId),
      );
    }
  }

  async function loadInventoryListings(listingIds: readonly string[]) {
    const listings: Awaited<ReturnType<typeof repository.load>>[] = [];
    for (const batch of chunkItems(listingIds, 100)) {
      listings.push(...(await Promise.all(batch.map((id) => repository.load(`marketplace.listing-${id}`)))));
    }
    return listings;
  }

  async function inventoryCapacityRecoveryEvents(
    listing: MarketplaceListingState,
  ): Promise<readonly MarketplaceListingEvent[]> {
    const blocked = (block: InventoryCapacityRecoveryBlock) =>
      decideMarketplaceListing(listing, {
        type: "PauseListing",
        reason: "inventory-capacity",
        inventoryCapacityRecoveryBlock: block,
      });
    if (listing.nativeVisibility !== "enabled" || listing.nativeFeeState !== "enrolled")
      return blocked("native-visibility-disabled");
    if (!listing.priceAmount || !listing.priceCurrencyCode) return blocked("price-incomplete");
    if (!listing.productMeasureSnapshot) return blocked("shipping-measure-missing");
    const availability = await sellerAvailabilityRepository.load(
      `marketplace.seller-listing-availability-${listing.accountId}`,
    );
    if (availability.state.status === "unavailable") return blocked("seller-away");
    try {
      const now = new Date().toISOString();
      const evidenceRequirements = await resolveEvidenceRequirementsForListing(listing, now, {
        requireCatalogFacts: true,
      });
      const readiness = await evaluateListingReadiness(listing, evidenceRequirements, now);
      if (!readiness.ready) return blocked("evidence-incomplete");
      const refreshed = decideMarketplaceListing(listing, {
        type: "RefreshListingEvidenceRequirements",
        evidenceRequirements,
      });
      return [
        ...refreshed,
        ...decideMarketplaceListing(applyEvents(listing, evolveMarketplaceListing, refreshed), {
          type: "PublishListing",
          readiness,
          publishedAt: now,
        }),
      ];
    } catch {
      return blocked("publication-unavailable");
    }
  }

  async function loadOwnedListingState(listingId: string, accountId: string) {
    const aggregate = await repository.load(`marketplace.listing-${listingId}`);
    const listing = aggregate.state;

    if (listing.listingId === null || listing.accountId !== accountId) {
      throw new MarketplaceListingDomainError("listing-not-found", "Listing not found.");
    }

    return listing;
  }

  async function resolveEvidenceRequirementsForListing(
    listing: MarketplaceListingState,
    evaluatedAt: string,
    options: Readonly<{ requireCatalogFacts?: boolean }> = {},
  ) {
    const { priceAmount } = listing;
    assert(listing.accountId, "Listing account is missing.");
    assert(listing.catalogItemId, "Listing catalog item is missing.");
    assert(listing.productId, "Listing product is missing.");
    assert(priceAmount, "Listing price is missing.");
    try {
      return await resolveListingEvidenceRequirements(deps, {
        accountId: listing.accountId,
        catalogItemId: listing.catalogItemId,
        productId: listing.productId,
        selectedOptions: listing.selectedOptions,
        gradedItem: listing.gradedCard !== null,
        priceAmount,
        evaluatedAt,
        ...options,
      });
    } catch (cause) {
      if (cause instanceof ListingItemDetailsLoadingError) throw cause;
      throw new Error("Listing evidence requirements are unavailable.", { cause });
    }
  }

  async function evaluateListingReadiness(
    listing: MarketplaceListingState,
    snapshot: NonNullable<MarketplaceListingState["evidenceRequirements"]>,
    now: string,
  ) {
    const requiresSellerFacts = snapshot.requirements.sellerTrustRequirements.length > 0;
    assert(!requiresSellerFacts || listing.accountId, "Listing account is missing.");
    const accountRisk = requiresSellerFacts
      ? await getMarketplaceAccountRisk(deps.db, listing.accountId!)
      : { review_count: 0, badges: [] as readonly string[] };
    return evaluateListingEvidenceReadiness({
      snapshot,
      evidence: listing.evidence,
      seller: { reviewCount: accountRisk.review_count, badgeKeys: accountRisk.badges },
      now,
    });
  }

  async function quoteListingTerms(accountId: string, priceAmount: string) {
    // Commercial Terms refuses a bad price and missing terms alike; only the price is the seller's to put right.
    normalizePriceAmount(priceAmount);
    return quoteMarketplaceTerms(deps.commercialTermsResolver, {
      accountId,
      priceAmount,
    });
  }

  async function quotePublicStandardListingTerms(priceAmount: string) {
    normalizePriceAmount(priceAmount);
    return quotePublicStandardMarketplaceTerms(deps.commercialTermsResolver, {
      priceAmount,
    });
  }

  function assertConfirmedFeeQuote(
    providedFingerprint: string | null | undefined,
    currentQuote: MarketplaceListingTermsPreview,
  ) {
    if (providedFingerprint !== currentQuote.fee_quote_fingerprint) {
      throw new MarketplaceSalesFeeQuoteStaleError(currentQuote);
    }
  }

  async function expireAnonymousListingDraftIntents(anonymousOwnerId: string) {
    await deps.db.query(
      `UPDATE marketplace_anonymous_listing_draft_intents
       SET status = 'expired', updated_at = now()
       WHERE anonymous_owner_id = $1
         AND status = 'active'
         AND expires_at <= now()`,
      [anonymousOwnerId],
    );
  }

  async function getAnonymousListingDraftIntent(params: Readonly<{ anonymousOwnerId: string; intentId: string }>) {
    const anonymousOwnerId = normalizeAnonymousOwnerId(params.anonymousOwnerId);
    await expireAnonymousListingDraftIntents(anonymousOwnerId);

    const result = await deps.db.query<AnonymousListingDraftIntentRow>(
      `SELECT *
       FROM marketplace_anonymous_listing_draft_intents
       WHERE intent_id = $1
         AND anonymous_owner_id = $2`,
      [params.intentId, anonymousOwnerId],
    );

    return result.rows[0] ? normalizeAnonymousListingDraftRow(result.rows[0]) : null;
  }

  async function createAnonymousListingDraftIntent(
    params: Parameters<MarketplaceListingServices["createAnonymousListingDraftIntent"]>[0],
  ) {
    const anonymousOwnerId = normalizeAnonymousOwnerId(params.anonymousOwnerId);
    const catalogItemId = params.catalogItemId.trim();
    const productId = params.productId.trim();
    const sourcePath = params.sourcePath.trim();
    const selectedOptions = normalizeSelectedOptions(params.selectedOptions);
    const priceAmount = normalizePriceAmount(params.priceAmount);
    const priceCurrencyCode = normalizeListingPriceCurrencyCode(params.priceCurrencyCode);
    const quantityCap = normalizePositiveInteger(params.quantityCap, "Listing quantity must be greater than zero.");
    const purchaseLimits = {
      maxUnitsPerOrder: normalizeOptionalPositiveInteger(
        params.purchaseLimits?.maxUnitsPerOrder,
        "Order purchase limit must be greater than zero.",
      ),
      maxUnitsPerDay: normalizeOptionalPositiveInteger(
        params.purchaseLimits?.maxUnitsPerDay,
        "Daily purchase limit must be greater than zero.",
      ),
      maxUnitsPerCustomerAccount: normalizeOptionalPositiveInteger(
        params.purchaseLimits?.maxUnitsPerCustomerAccount,
        "Customer purchase limit must be greater than zero.",
      ),
    };

    assert(sourcePath.startsWith("/") && !sourcePath.startsWith("//"), "Listing draft source path is invalid.");
    assert(catalogItemId, "Listing draft catalog item is required.");
    assert(productId, "Listing draft product is required.");

    const gatePolicy = await resolveListingGatePolicy();

    await expireAnonymousListingDraftIntents(anonymousOwnerId);

    const existingResult = await deps.db.query<AnonymousListingDraftIntentRow>(
      `SELECT *
       FROM marketplace_anonymous_listing_draft_intents
       WHERE anonymous_owner_id = $1
         AND status = 'active'
         AND expires_at > now()
         AND catalog_item_id = $2
         AND product_id = $3
         AND selected_options = $4::jsonb
         AND price_amount = $5::numeric
         AND price_currency_code = $6
         AND quantity_cap = $7
         AND max_units_per_order IS NOT DISTINCT FROM $8
         AND max_units_per_day IS NOT DISTINCT FROM $9
         AND max_units_per_customer_account IS NOT DISTINCT FROM $10
       ORDER BY updated_at DESC
       LIMIT 1`,
      [
        anonymousOwnerId,
        catalogItemId,
        productId,
        JSON.stringify(selectedOptions),
        priceAmount,
        priceCurrencyCode,
        quantityCap,
        purchaseLimits.maxUnitsPerOrder,
        purchaseLimits.maxUnitsPerDay,
        purchaseLimits.maxUnitsPerCustomerAccount,
      ],
    );

    const anonymousListingDraftTtlMs = gatePolicy.anonymousListingDraftTtlDays * 24 * 60 * 60 * 1000;
    const expiresAt = new Date(Date.now() + anonymousListingDraftTtlMs).toISOString();

    if (existingResult.rows[0]) {
      const result = await deps.db.query<AnonymousListingDraftIntentRow>(
        `UPDATE marketplace_anonymous_listing_draft_intents
         SET source_path = $2,
             product_summary = $3,
             expires_at = $4,
             updated_at = now()
         WHERE intent_id = $1
         RETURNING *`,
        [existingResult.rows[0].intent_id, sourcePath, params.productSummary ?? null, expiresAt],
      );

      return normalizeAnonymousListingDraftRow(result.rows[0]);
    }

    const countResult = await deps.db.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM marketplace_anonymous_listing_draft_intents
       WHERE anonymous_owner_id = $1
         AND status = 'active'
         AND expires_at > now()`,
      [anonymousOwnerId],
    );
    assert(
      Number(countResult.rows[0]?.count ?? 0) < gatePolicy.maxActiveAnonymousListingDrafts,
      "Too many saved listing drafts. Review or finish registration before saving another listing draft.",
    );

    const result = await deps.db.query<AnonymousListingDraftIntentRow>(
      `INSERT INTO marketplace_anonymous_listing_draft_intents (
         intent_id,
         anonymous_owner_id,
         source_path,
         catalog_item_id,
         product_id,
         selected_options,
         product_summary,
         price_amount,
         price_currency_code,
         quantity_cap,
         max_units_per_order,
         max_units_per_day,
         max_units_per_customer_account,
         expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::numeric, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        createId("ldi"),
        anonymousOwnerId,
        sourcePath,
        catalogItemId,
        productId,
        JSON.stringify(selectedOptions),
        params.productSummary ?? null,
        priceAmount,
        priceCurrencyCode,
        quantityCap,
        purchaseLimits.maxUnitsPerOrder,
        purchaseLimits.maxUnitsPerDay,
        purchaseLimits.maxUnitsPerCustomerAccount,
        expiresAt,
      ],
    );

    return normalizeAnonymousListingDraftRow(result.rows[0]);
  }

  async function claimAnonymousListingDraftIntent(
    params: Parameters<MarketplaceListingServices["claimAnonymousListingDraftIntent"]>[0],
  ) {
    const anonymousOwnerId = normalizeAnonymousOwnerId(params.anonymousOwnerId);
    const accountId = params.accountId.trim();
    assert(accountId, "Seller account is required.");
    await expireAnonymousListingDraftIntents(anonymousOwnerId);

    const existing = await getAnonymousListingDraftIntent({
      anonymousOwnerId,
      intentId: params.intentId,
    });
    assert(existing, "Listing draft was not found. Start a new listing draft from the item page.");

    if (existing.status === "claimed" && existing.claimed_account_id === accountId) {
      return existing;
    }

    assert(
      existing.status === "active",
      "Listing draft is no longer available. Start a new listing draft from the item page.",
    );

    const result = await deps.db.query<AnonymousListingDraftIntentRow>(
      `UPDATE marketplace_anonymous_listing_draft_intents
       SET status = 'claimed',
           claimed_account_id = $3,
           claimed_at = now(),
           updated_at = now()
       WHERE intent_id = $1
         AND anonymous_owner_id = $2
         AND status = 'active'
         AND expires_at > now()
       RETURNING *`,
      [params.intentId, anonymousOwnerId, accountId],
    );

    assert(result.rows[0], "Listing draft is no longer available. Start a new listing draft from the item page.");

    return normalizeAnonymousListingDraftRow(result.rows[0]);
  }

  /** No Listing records the photos of an upload that failed part way, so nothing would remove their files later. */
  async function removeStoredPhotos(photos: readonly MarketplaceListingPhoto[]) {
    const keys = photos.flatMap(({ assetSet }) =>
      [assetSet.source, ...assetSet.variants].map(({ storageKey }) => storageKey),
    );
    if (keys.length === 0) return;
    try {
      await deps.listingPhotoStorage?.deleteObjects?.(keys);
    } catch {
      // What stopped the upload is what the caller has to hear about.
    }
  }

  async function normalizePhotoUploads(
    params: Readonly<{
      accountId: string;
      listingId: string;
      listingPhotoUploads: readonly MarketplaceListingPhotoUpload[];
      existingEvidence?: readonly MarketplaceListingPhoto[];
      signal?: AbortSignal;
    }>,
  ): Promise<MarketplaceListingPhoto[]> {
    if (params.listingPhotoUploads.length === 0) {
      return [];
    }
    // The aggregate judges the same trimmed descriptions again; checking first
    // means rejected text never leaves normalized assets orphaned in storage.
    for (const upload of params.listingPhotoUploads) {
      assertSafeAuthoredText("listing-evidence-alt-text", upload.altText?.trim());
    }
    assertSupplied(deps.listingPhotoStorage, "Listing photo storage is not configured.");

    const gatePolicy = await resolveListingGatePolicy();
    const maxListingEvidenceUploadMb = gatePolicy.maxListingEvidenceUploadBytes / (1024 * 1024);
    const existingEvidence = params.existingEvidence ?? [];
    const existingActiveCount = activeListingPhotos(existingEvidence).length;
    // Bound the count up front so a large batch fails before doing expensive
    // image work; the byte budget is re-checked below once assets are sized.
    assert(
      existingActiveCount + params.listingPhotoUploads.length <= gatePolicy.maxListingEvidenceCount,
      `A listing can carry at most ${gatePolicy.maxListingEvidenceCount} evidence images.`,
    );
    const generatedAt = new Date().toISOString();
    const photoStorage = deps.listingPhotoStorage;
    const photos: MarketplaceListingPhoto[] = [];
    const storeAll = async (imageWork: ListingPhotoImageWork) => {
      for (const [index, upload] of params.listingPhotoUploads.entries()) {
        const contentType = upload.contentType.toLowerCase();
        assert(
          LISTING_PHOTO_UPLOAD_CONTENT_TYPES.has(contentType),
          "Listing evidence must be JPEG, PNG, or WebP images.",
        );
        assert(upload.body.byteLength > 0, "Listing photo uploads cannot be empty.");
        assert(
          upload.body.byteLength <= gatePolicy.maxListingEvidenceUploadBytes,
          `Listing photo uploads cannot exceed ${maxListingEvidenceUploadMb} MB.`,
        );

        const photoId = createId("lpho");
        photos.push(
          await normalizeListingPhoto({
            sourceBody: upload.body,
            storageBaseKey: listingPhotoStorageBaseKey(params.listingId, photoId),
            photoId,
            originalFilename: upload.originalFilename,
            altText: upload.altText ?? null,
            slotId: upload.slotId ?? null,
            viewKind: upload.viewKind ?? null,
            capturedAt: upload.capturedAt ?? null,
            sortOrder: existingActiveCount + index,
            generatedAt,
            photoStorage,
            imageWork,
          }),
        );
      }
    };
    await photoLines.upload(
      params.accountId,
      async (imageWork) => {
        try {
          await storeAll(imageWork);
        } catch (error) {
          await removeStoredPhotos(photos);
          throw error;
        }
      },
      params.signal,
    );

    try {
      assertEvidenceCountAndBytesWithinBudget({
        existingEvidence,
        additions: photos,
        maxEvidenceCount: gatePolicy.maxListingEvidenceCount,
        maxTotalStoredBytes: gatePolicy.maxListingEvidenceTotalBytes,
      });
    } catch (error) {
      await removeStoredPhotos(photos);
      throw error;
    }

    return photos;
  }

  async function upsertBatchInventorySnapshot(
    params: Readonly<{
      accountId: string;
      inventoryItemId: string;
      recorded: Awaited<ReturnType<typeof resolveInventoryRecordedItem>>;
      storageLocationId: string;
      storageLocationName: string;
      shipFromCode: string;
      shipFromAddress: AddressSnapshot;
    }>,
  ) {
    const { recorded } = params;
    const cost = parseAcquisitionCostSnapshot(recorded.acquisitionCostAmount, recorded.acquisitionCostCurrencyCode);
    const address = parseShipFromAddressSnapshot(params.shipFromAddress);
    assert(address, "Ship-from address is required.");
    // A snapshot bridges projection lag for the account's own stock. Each statement changes a row only when it belongs
    // to the snapshot's account; the condition is in the write, so another account's row is not overwritten. A location
    // Inventory's facts have reached keeps its values, because a snapshot can be older. The location goes first because
    // an item row must never point at a location row its account does not own.
    const location = await deps.db.query(
      `INSERT INTO marketplace_supply_locations (
         storage_location_id,
         account_id,
         name,
         ship_from_code,
         ship_from_address,
         is_archived,
         last_stream_version,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, false, 0, now())
       ON CONFLICT (storage_location_id) DO UPDATE SET
         name = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.name ELSE EXCLUDED.name END,
         ship_from_code = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.ship_from_code ELSE EXCLUDED.ship_from_code END,
         ship_from_address = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.ship_from_address ELSE EXCLUDED.ship_from_address END,
         is_archived = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.is_archived ELSE false END,
         last_stream_version = COALESCE(marketplace_supply_locations.last_stream_version, 0),
         updated_at = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.updated_at ELSE EXCLUDED.updated_at END
       WHERE marketplace_supply_locations.account_id = EXCLUDED.account_id
       RETURNING storage_location_id`,
      [
        params.storageLocationId,
        params.accountId,
        params.storageLocationName,
        params.shipFromCode,
        JSON.stringify(address),
      ],
    );
    if (location.rows.length === 0) {
      throw new MarketplaceListingDomainError("inventory-item-not-found", "Inventory item not found.");
    }
    // The item row takes the quantity together with the version of the item's history it was read at, and only over
    // an older one. The projection adds each later fact's difference and skips the facts the quantity already holds,
    // so no fact counts twice and an older read never replaces a newer row.
    const item = await deps.db.query(
      `INSERT INTO marketplace_supply_items (
         item_id,
         account_id,
         catalog_catalog_item_id,
         product_id,
         selected_options,
         graded_card,
         storage_location_id,
         total_quantity,
         acquisition_cost_amount,
         acquisition_cost_currency_code,
         last_stream_version,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
       ON CONFLICT (item_id) DO UPDATE SET
         catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
         product_id = EXCLUDED.product_id,
         selected_options = EXCLUDED.selected_options,
         graded_card = EXCLUDED.graded_card,
         storage_location_id = EXCLUDED.storage_location_id,
         total_quantity = EXCLUDED.total_quantity,
         acquisition_cost_amount = EXCLUDED.acquisition_cost_amount,
         acquisition_cost_currency_code = EXCLUDED.acquisition_cost_currency_code,
         last_stream_version = EXCLUDED.last_stream_version,
         updated_at = EXCLUDED.updated_at
       WHERE marketplace_supply_items.account_id = EXCLUDED.account_id
         AND marketplace_supply_items.last_stream_version < EXCLUDED.last_stream_version
       RETURNING item_id`,
      [
        params.inventoryItemId,
        params.accountId,
        recorded.catalogItemId,
        recorded.productId,
        JSON.stringify(recorded.selectedOptions),
        recorded.gradedCard ? JSON.stringify(recorded.gradedCard) : null,
        recorded.storageLocationId,
        recorded.totalQuantity,
        cost.acquisitionCostAmount,
        cost.acquisitionCostCurrencyCode,
        recorded.streamVersion,
      ],
    );
    if (item.rows.length > 0) return;
    // Nothing written: the account's row is as new already, or the row is another account's.
    const owned = await deps.db.query(
      "SELECT item_id FROM marketplace_supply_items WHERE item_id = $1 AND account_id = $2",
      [params.inventoryItemId, params.accountId],
    );
    if (owned.rows.length === 0) {
      throw new MarketplaceListingDomainError("inventory-item-not-found", "Inventory item not found.");
    }
  }

  /** Inventory alone says what an item is and how many there are; a request's or a message's own values are never written. */
  async function resolveInventoryRecordedItem(params: Readonly<{ accountId: string; inventoryItemId: string }>) {
    const authority = deps.inventoryItemGradedCardAuthority;
    if (!authority) throw new Error("Inventory graded item details are unavailable.");
    let recorded;
    try {
      recorded = await authority.resolve({ accountId: params.accountId, inventoryItemId: params.inventoryItemId });
    } catch {
      throw new Error("Inventory graded item details are unavailable.");
    }
    if (!recorded) {
      throw new MarketplaceListingDomainError("inventory-item-not-found", "Inventory item not found.");
    }
    return recorded;
  }

  /** What Inventory records for the item now; a snapshot create writes these values, never the request's. */
  async function resolveInventoryCurrentItem(
    params: Readonly<{ accountId: string; inventoryItemId: string }>,
    context: EventStoreContext,
  ) {
    const authority = deps.inventoryCurrentItemAuthority;
    if (!authority) throw new Error("Inventory item details are unavailable.");
    let current;
    try {
      current = await authority.resolve(
        { accountId: params.accountId, inventoryItemId: params.inventoryItemId },
        context,
      );
    } catch {
      throw new Error("Inventory item details are unavailable.");
    }
    if (!current) {
      throw new MarketplaceListingDomainError("inventory-item-not-found", "Inventory item not found.");
    }
    return current;
  }

  function stringField(data: Readonly<Record<string, unknown>>, key: string) {
    const value = data[key];
    return typeof value === "string" && value.trim().length > 0 ? value : null;
  }

  function numberField(data: Readonly<Record<string, unknown>>, key: string) {
    const value = data[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function feeHistoryEntryFromEvent(
    event: Awaited<ReturnType<typeof deps.eventStore.readStream>>[number],
  ): MarketplaceListingFeeHistoryEntry | null {
    const data =
      typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {};

    if (
      ![
        "marketplace.listing.created",
        "marketplace.listing.price-updated",
        "marketplace.listing.quantity-cap-updated",
      ].includes(event.eventType)
    ) {
      return null;
    }

    return {
      event_type: event.eventType,
      stream_version: event.streamVersion,
      price_amount: stringField(data, "priceAmount"),
      price_currency_code: stringField(data, "priceCurrencyCode"),
      quantity_cap: numberField(data, "quantityCap"),
      marketplace_sales_fee_unit_amount: stringField(data, "marketplaceSalesFeeUnitAmount"),
      seller_net_unit_amount: stringField(data, "sellerNetUnitAmount"),
      shipping_allowance_percentage_bps: Number(data.shippingAllowancePercentageBps ?? 500),
      terms_schedule_id: stringField(data, "termsScheduleId"),
      terms_agreement_id: stringField(data, "termsAgreementId"),
      terms_resolved_at: stringField(data, "termsResolvedAt"),
      fee_quote_fingerprint: stringField(data, "feeQuoteFingerprint"),
      recorded_at: String(event.recordedAt),
      performed_by_user_id: event.performedByUserId ? String(event.performedByUserId) : null,
    } satisfies MarketplaceListingFeeHistoryEntry;
  }

  function createListing(
    params: MarketplaceCreateListingParams & { publicationScope: "channel-only" },
    context: EventStoreContext,
  ): Promise<MarketplaceCreateListingResult<null>>;
  function createListing(
    params: MarketplaceCreateListingParams & { publicationScope?: "native" },
    context: EventStoreContext,
  ): Promise<MarketplaceCreateListingResult<string>>;
  function createListing(
    params: MarketplaceCreateListingParams,
    context: EventStoreContext,
  ): Promise<MarketplaceCreateListingResult>;
  async function createListing(
    params: Parameters<MarketplaceListingServices["createListing"]>[0],
    context: EventStoreContext,
  ): Promise<MarketplaceCreateListingResult> {
    return createListingWithSource(params, context);
  }

  /**
   * `prepare` runs only on an attempt's first run, never on a replay, so a retry of a create that already
   * succeeded answers its Listing even when the facts `prepare` checks have since changed.
   */
  async function createListingWithSource(
    params: MarketplaceCreateListingParams,
    context: EventStoreContext,
    options: Readonly<{
      creationSource?: InventoryDraftSource;
      prepare?: () => Promise<void>;
      onlyIfUnlisted?: Readonly<{ earlierListingIds: readonly string[] }>;
    }> = {},
  ): Promise<MarketplaceCreateListingResult> {
    const { creationSource, prepare, onlyIfUnlisted } = options;
    const attempt = attemptFor(
      "listing.create",
      params,
      {
        inventoryItemId: params.inventoryItemId,
        listingIdOverride: params.listingIdOverride ?? null,
        publicationScope: params.publicationScope ?? "native",
        priceAmount: params.priceAmount,
        priceCurrencyCode: params.priceCurrencyCode,
        quantityCap: params.quantityCap,
        purchaseLimits: params.purchaseLimits ?? null,
      },
      params.inventoryItemId,
      params.listingIdOverride,
    );
    const listingId = (attempt?.receiptId ?? params.listingIdOverride ?? createId("lst")) as ListingId;
    return runListingAttempt(
      deps.eventStore,
      attempt,
      async (receipt) => {
        const current = await repository.load(`marketplace.listing-${listingId}`);
        return {
          listingId,
          version: receipt.version,
          feeQuoteFingerprint: current.state.feeQuoteFingerprint,
          state: current.state,
        };
      },
      async () => {
        await prepare?.();
        // The attempt owns this Listing id; a Listing already on it under another inventory item or kind is a
        // changed request under the same key, never a resume (only an explicit override may resume a draft).
        if (attempt && !params.listingIdOverride) {
          const existing = await repository.load(`marketplace.listing-${listingId}`);
          if (existing.state.listingId !== null)
            throw new MarketplaceAttemptError(
              "attempt_conflict",
              "Marketplace attempt identity was already used for a different command.",
            );
        }
        return createListingOnce(params, listingId, attempt, context, creationSource, onlyIfUnlisted);
      },
    );
  }

  async function createListingOnce(
    params: Parameters<MarketplaceListingServices["createListing"]>[0],
    listingId: ListingId,
    attempt: ListingAttempt | null,
    context: EventStoreContext,
    creationSource?: InventoryDraftSource,
    onlyIfUnlisted?: Readonly<{ earlierListingIds: readonly string[] }>,
  ): Promise<MarketplaceCreateListingResult> {
    const streamId = `marketplace.listing-${listingId}`;
    const existing = await repository.load(streamId);
    if (existing.state.listingId !== null) {
      if (existing.state.accountId !== params.accountId) {
        throw new MarketplaceListingDomainError("listing-not-found", "Listing not found.");
      }
      assert(
        existing.state.publicationScope === (params.publicationScope ?? "native"),
        "Listing publication scope cannot change.",
      );
      const feeQuoteFingerprint = existing.state.feeQuoteFingerprint;
      if (existing.state.publicationScope === "native")
        assert(feeQuoteFingerprint, "Listing fee quote fingerprint is missing.");
      if (params.listingPhotoUploads?.length) {
        const photoResult = await addListingPhotos(
          {
            accountId: params.accountId,
            listingId,
            listingPhotoUploads: params.listingPhotoUploads,
            signal: params.signal,
          },
          context,
        );
        return {
          listingId,
          version: photoResult.version,
          feeQuoteFingerprint: photoResult.state.feeQuoteFingerprint,
          state: photoResult.state,
        };
      }
      return {
        listingId,
        version: existing.version,
        feeQuoteFingerprint,
        state: existing.state,
      };
    }
    const supply = await getInventoryItemSupply(deps.db, params.inventoryItemId, params.accountId);
    if (!supply) {
      throw new MarketplaceListingDomainError("inventory-item-not-found", "Inventory item not found.");
    }
    if (params.publicationScope !== "channel-only") assertListingShippingMeasure(supply.product_measure_snapshot);
    const quote =
      params.publicationScope === "channel-only" ? null : await quoteListingTerms(params.accountId, params.priceAmount);
    const evidence = await normalizePhotoUploads({
      accountId: params.accountId,
      listingId,
      listingPhotoUploads: params.listingPhotoUploads ?? [],
      signal: params.signal,
    });
    const evaluatedAt = new Date().toISOString();
    const native = params.publicationScope !== "channel-only";
    // A channel-only Listing carries no requirement snapshot, but graded supply still takes its Certificate
    // Number Formats from the policy.
    let evaluation = null;
    if (native || supply.graded_card !== null) {
      try {
        evaluation = await resolveListingEvidenceEvaluation(deps, {
          accountId: params.accountId,
          catalogItemId: supply.catalog_catalog_item_id,
          productId: supply.product_id,
          selectedOptions: supply.selected_options,
          gradedItem: supply.graded_card !== null,
          priceAmount: params.priceAmount,
          evaluatedAt,
        });
      } catch (cause) {
        throw new Error("Listing evidence requirements are unavailable.", { cause });
      }
    }
    const evidenceRequirements =
      native && evaluation ? createListingEvidenceRequirementSnapshot(evaluation, evaluatedAt) : null;

    const committed = await commitListingCreation(
      streamId,
      supply.item_id,
      {
        type: "CreateListing",
        publicationScope: params.publicationScope ?? "native",
        listingId,
        accountId: params.accountId,
        inventoryItemId: supply.item_id,
        catalogItemId: supply.catalog_catalog_item_id as CatalogItemId,
        productId: supply.product_id as ProductKey,
        itemLanguageCode: supply.item_language_code,
        itemTitle: supply.item_title,
        itemSubtitle: supply.item_subtitle,
        selectedOptions: supply.selected_options,
        productSummary: supply.product_summary,
        productMeasureSnapshot: supply.product_measure_snapshot,
        gradedCard: supply.graded_card,
        certificateNumberFormats: evaluation?.certificateNumberFormats ?? [],
        storageLocationName: supply.storage_location_name,
        shipFromCode: supply.ship_from_code,
        shipFromAddress: supply.ship_from_address,
        priceAmount: params.priceAmount,
        priceCurrencyCode: params.priceCurrencyCode,
        followsStock: params.quantityCap === null,
        purchaseLimits: params.purchaseLimits,
        evidenceRequirements,
        evidence,
      },
      async (registeredListingIds) => {
        // Checked against the item's own registry inside the append's version guard, so two requests cannot both pass.
        // The draft Inventory asked for with a new item can come late, when the seller has listed the item themselves.
        if (onlyIfUnlisted || creationSource === "inventory-new-item-draft")
          await assertStockUnlisted(registeredListingIds, listingId, onlyIfUnlisted ? supply.available_quantity : 1);
        const quantityCap =
          params.quantityCap ?? (await everythingInStock(registeredListingIds, listingId, supply.available_quantity));
        return { quantityCap, feeLock: quote ? feeLockFromMarketplaceTermsQuote(quantityCap, quote) : null };
      },
      context,
      attempt,
      creationSource,
      onlyIfUnlisted?.earlierListingIds,
    );

    return {
      listingId,
      version: committed.version,
      feeQuoteFingerprint: committed.state.feeQuoteFingerprint,
      state: committed.state,
    };
  }

  async function addListingPhotos(
    params: Readonly<{
      accountId: string;
      listingId: string;
      listingPhotoUploads: readonly MarketplaceListingPhotoUpload[];
      signal?: AbortSignal;
    }>,
    context: EventStoreContext,
  ) {
    const listing = await loadOwnedListingState(params.listingId, params.accountId);
    const evidence = await normalizePhotoUploads({
      accountId: params.accountId,
      listingId: params.listingId,
      listingPhotoUploads: params.listingPhotoUploads,
      existingEvidence: listing.evidence,
      signal: params.signal,
    });

    const result = await commandHandler({
      streamId: `marketplace.listing-${params.listingId}`,
      command: {
        type: "AddListingPhotos",
        photos: evidence,
      },
      context,
    });

    return { listingId: params.listingId, version: result.version, state: result.state };
  }

  const listingStore = {
    load: (listingId: string) => repository.load(`marketplace.listing-${listingId}`),
    commit: async (
      listingId: string,
      loaded: Awaited<ReturnType<typeof repository.load>>,
      events: readonly MarketplaceListingEvent[],
      context: EventStoreContext,
    ) => {
      const streamId = `marketplace.listing-${listingId}`;
      const storedEvents = await deps.eventStore.appendToStream({
        streamId,
        expectedVersion: loaded.version,
        context,
        events: events.map(listingCodec.encode),
      });
      recordCommittedEvents(storedEvents);
      const state = applyEvents(loaded.state, evolveMarketplaceListing, events);
      repository.scheduleSnapshot?.({ streamId, loaded, storedEvents, state });
    },
    decidedAgainOnConflict,
  };
  const draftPhotos = createDraftPhotoServices({
    ...listingStore,
    readPolicy: resolveListingGatePolicy,
    store: ({ body, contentType, ...listing }) =>
      normalizePhotoUploads({ ...listing, listingPhotoUploads: [{ body, contentType, originalFilename: null }] }),
    removeStored: removeStoredPhotos,
    contentTypes: LISTING_PHOTO_UPLOAD_CONTENT_TYPES,
  });

  type BulkPriceTarget = Readonly<{
    targetId: string;
    update: MarketplaceBulkListingPriceUpdateInput;
    attempt: ListingAttempt | null;
  }>;

  /**
   * Drives price targets through the chunked lane, wave by wave. A recorded target attempt returns its first
   * receipt; a lane failure leaves its wave `unknown`, except that a Listing whose earlier request is not settled yet
   * is sent apart from the others and stays `unknown` alone; a non-applied lane outcome re-reads the target's receipt so
   * an identical concurrent retry that won the append is reported as the success it is.
   */
  async function driveBulkPriceUpdates(
    accountId: string,
    targets: readonly BulkPriceTarget[],
    context: EventStoreContext,
  ): Promise<ReadonlyMap<string, ListingBatchDecision>> {
    const decided = new Map<string, ListingBatchDecision>();
    if (targets.length === 0) return decided;
    const policy = await resolveBulkPriceUpdatePolicy();
    let termsSession: Awaited<ReturnType<typeof openMarketplaceListingTermsSession>> | undefined;
    const waves = chunkItems(targets, policy.chunkSize);
    const attemptsByListingId = new Map(targets.map((target) => [target.targetId, target.attempt] as const));

    for (let waveIndex = 0; waveIndex < waves.length; waveIndex += 1) {
      const laneItems: BulkAppendLaneItem<MarketplaceListingCommand>[] = [];
      for (const { update, attempt } of waves[waveIndex]!) {
        try {
          await assertPreparedListingAttempt(deps.eventStore, attempt);
          const first = await readListingAttemptReceipt(deps.eventStore, attempt);
          if (first) {
            decided.set(update.listingId, { outcome: "succeeded", version: first.version });
            continue;
          }
          const listing = await loadOwnedListingState(update.listingId, accountId);
          assertNativeListingCommand(listing);
          assert(listing.priceAmount !== null, "Listing price is missing.");
          termsSession ??= await openMarketplaceListingTermsSession(deps.commercialTermsResolver, { accountId });
          const quote = termsSession.quote(update.priceAmount);
          if (update.feeQuoteFingerprint) {
            assertConfirmedFeeQuote(update.feeQuoteFingerprint, quote);
          }
          const feeLocks = listing.feeLocks.map((lock) => requoteMarketplaceListingFeeLock(lock, update.priceAmount));
          laneItems.push({
            streamId: `marketplace.listing-${update.listingId}`,
            expectedVersion: update.expectedVersion,
            eventIdPrefix: attempt?.eventIdPrefix,
            eventMetadata: attempt ? listingAttemptMetadata(attempt) : undefined,
            command: {
              type: "UpdateListingPrice",
              priceAmount: update.priceAmount,
              priceCurrencyCode: update.priceCurrencyCode,
              feeLocks,
              minimumChange: update.minimumChange,
              changeSource: isRepricingEngineKey(update.idempotencyKey) ? "repricing-engine" : undefined,
            },
            context,
          });
        } catch (error) {
          decided.set(update.listingId, listingBatchFailure(update.listingId, error));
        }
      }

      if (laneItems.length > 0) {
        // One chunk's worth of items per lane call -- the lane's own internal chunking degenerates to a single
        // chunk here since `laneItems.length <= policy.chunkSize`, preserving the "one advisory-lock window and
        // one multi-row event INSERT per chunk" invariant. The inter-chunk yield happens below, between waves.
        const lane = createBulkAppendLane({
          eventStore: deps.eventStore,
          repository,
          codec: createPassthroughDomainEventCodec<MarketplaceListingEvent>(),
          evolve: evolveMarketplaceListing,
          decide: decideMarketplaceListing,
          chunkSize: laneItems.length,
          yieldIntervalMs: 0,
          telemetry: { holderKind: "bulk_listing_price_update", sourceContextName: "marketplace" },
        });
        const send = async (items: typeof laneItems): Promise<Awaited<ReturnType<typeof lane>>> => {
          try {
            return await lane(items);
          } catch (error) {
            const conflict = eventStoreConflict(error);
            if (items.length > 1 && conflict && !conflict.details && !(error instanceof ConfigurationEpochError)) {
              // A Listing in it waits for an earlier request, so nothing was written: halve until it stands alone.
              const middle = Math.ceil(items.length / 2);
              return [...(await send(items.slice(0, middle))), ...(await send(items.slice(middle)))];
            }
            // The chunk's one transaction may have committed: every target in it is unknown.
            logListingFailure(
              items.map((item) => item.streamId.slice("marketplace.listing-".length)),
              error,
            );
            return [];
          }
        };
        for (const laneOutcome of await send(laneItems)) {
          const listingId = laneOutcome.streamId.slice("marketplace.listing-".length);
          if (laneOutcome.outcome === "applied" || laneOutcome.outcome === "no_op") {
            decided.set(listingId, {
              outcome: "succeeded",
              version: laneOutcome.version,
              ...(laneOutcome.outcome === "no_op" ? { noOp: true as const } : {}),
            });
            continue;
          }
          const raced = await readListingAttemptReceipt(deps.eventStore, attemptsByListingId.get(listingId)).catch(
            () => null,
          );
          if (raced) decided.set(listingId, { outcome: "succeeded", version: raced.version });
          else if (laneOutcome.outcome === "conflict")
            decided.set(listingId, {
              outcome: "conflict",
              version: laneOutcome.version,
              message: laneOutcome.error?.message ?? "The Listing changed before this price update applied.",
            });
          else decided.set(listingId, listingBatchFailure(listingId, laneOutcome.error, laneOutcome.version));
        }
      }

      if (waveIndex < waves.length - 1) {
        await defaultLaneYield(policy.yieldIntervalMs);
      }
    }
    return decided;
  }

  type ListingBatchRunTarget = ListingBatchTarget &
    Readonly<{ run: () => Promise<Readonly<{ version: number; noOp?: true }>> }>;

  /** Each target's attempt is the batch id bound to that target, exactly as the single command derives it. */
  function listingBatchTargets(
    params: MarketplaceListingBatchInput,
    context: EventStoreContext,
  ): readonly ListingBatchRunTarget[] {
    const keyed = { accountId: params.accountId, idempotencyKey: params.batchId };
    const seller = (
      mutationKind: MarketplaceListingMutationKind,
      request: Record<string, unknown>,
      run: () => Promise<Readonly<{ version: number }>>,
    ): readonly ListingBatchRunTarget[] => [
      { targetId: params.accountId, attempt: attemptFor(mutationKind, keyed, request)!, run },
    ];
    switch (params.family) {
      case "listing.pause":
      case "listing.withdraw": {
        if (params.listingIds.length > MARKETPLACE_LISTING_BATCH_MAX_TARGETS)
          throw new MarketplaceAttemptError("invalid_attempt", "A Listing batch has too many targets.");
        const pause = params.family === "listing.pause";
        return params.listingIds.map((listingId) => ({
          targetId: listingId,
          attempt: attemptFor(
            params.family,
            keyed,
            pause ? { listingId, reason: "seller" } : { listingId },
            listingId,
          )!,
          run: () =>
            pause
              ? services.pauseListing({ ...keyed, listingId }, context)
              : services.withdrawListing({ ...keyed, listingId }, context),
        }));
      }
      case "seller.availability": {
        const availability = params.availability;
        if (availability.status === "available")
          return seller("seller.availability", { status: "available" }, () =>
            services.enableSellerListingAvailability(keyed, context),
          );
        return seller(
          "seller.availability",
          {
            status: "unavailable",
            reasonCategory: availability.reasonCategory,
            availableAgainOn: availability.availableAgainOn,
            availableAgainAt: availability.availableAgainAt ?? null,
          },
          () => services.disableSellerListingAvailability({ ...keyed, ...availability }, context),
        );
      }
      case "seller.away": {
        const away = params.away;
        if (away.action === "cancel")
          return seller("seller.away", { action: "cancel" }, () => services.cancelScheduledAwayWindow(keyed, context));
        return seller(
          "seller.away",
          { action: "schedule", startsAt: away.startsAt, endsAt: away.endsAt, reasonCategory: away.reasonCategory },
          () =>
            services.scheduleSellerAwayWindow(
              { ...keyed, startsAt: away.startsAt, endsAt: away.endsAt, reasonCategory: away.reasonCategory },
              context,
            ),
        );
      }
      case "seller.order-capacity": {
        const maxOpenOrders = params.maxOpenOrders;
        return seller("seller.order-capacity", { maxOpenOrders }, () =>
          maxOpenOrders === null
            ? services.clearSellerOrderCapacity(keyed, context)
            : services.setSellerOrderCapacity({ ...keyed, maxOpenOrders }, context),
        );
      }
    }
  }

  async function readInboundDarkPause(params: Readonly<{ listingId: string; accountId: string }>) {
    const listing = await readAuthoritativeListing(params);
    if (listing.kind === "absent") return null;
    const { version } = listing;
    const soldOut = isListingQuantitySold(listing.state);
    if (!isListingInboundDark(listing.state)) return { version, since: null, soldOut };
    let since: number | null = null;
    let state = initialMarketplaceListingState;
    const history = await readCompleteStream(deps.eventStore, {
      streamId: `marketplace.listing-${params.listingId}`,
    });
    for (const event of history) {
      if (event.streamVersion > version) break;
      // A refused publication leaves refreshed requirements behind, which change nothing the seller chose.
      const carries =
        isListingQuantitySold(state) ||
        event.eventType === "marketplace.listing.evidence-requirements-refreshed" ||
        Boolean((event.payload as { quantityUse?: unknown } | null)?.quantityUse);
      state = evolveMarketplaceListing(state, listingCodec.decode(event));
      if (!isListingInboundDark(state)) since = null;
      else if (since === null || !carries) since = event.streamVersion;
    }
    return { version, since, soldOut };
  }

  function unusableListingHistory(reason: string): never {
    throw new MarketplaceAttemptError("history_incomplete", `Listing history is unusable: ${reason}.`, "unsafe");
  }

  async function readAuthoritativeListing(
    params: Readonly<{ listingId: string; accountId: string }>,
  ): Promise<MarketplaceAuthoritativeListing> {
    const streamId = `marketplace.listing-${params.listingId}`;
    let history: Awaited<ReturnType<typeof readCompleteStream>>;
    try {
      history = await readCompleteStream(deps.eventStore, { streamId });
    } catch {
      throw new MarketplaceAttemptError("history_incomplete", "Listing history is unusable: history incomplete.");
    }
    if (history.length === 0) return { kind: "absent" };
    const created = history[0]!;
    // A history must open with this Listing's own creation: a later fact alone is a promoted-only history.
    if (
      created.eventType !== "marketplace.listing.created" ||
      (created.payload as Record<string, unknown>).listingId !== params.listingId
    )
      unusableListingHistory("history does not open with this Listing's creation");
    let state = initialMarketplaceListingState;
    for (const event of history) {
      if (event.streamId !== streamId) unusableListingHistory("history changed stream identity");
      try {
        state = evolveMarketplaceListing(state, listingCodec.decode(event));
      } catch {
        unusableListingHistory("history cannot be folded");
      }
    }
    if (state.listingId !== params.listingId || state.accountId !== params.accountId)
      unusableListingHistory("history names another Listing or owner");
    return { kind: "present", state, version: history.at(-1)!.streamVersion };
  }

  const services: MarketplaceListingServices = {
    commandHandler,
    sellerAvailabilityCommandHandler,
    orderCapacityCommandHandler,
    createListing,
    findListingIdsByInventoryItem,
    createListingForUnlistedStock: async ({ earlierListingIds, ...params }, context) => {
      const created = await createListingWithSource({ ...params, quantityCap: null }, context, {
        onlyIfUnlisted: { earlierListingIds },
      });
      return { listingId: created.listingId, version: created.version };
    },
    createBatchDraftListingFromInventorySnapshot: async (params, context) => {
      assert(
        params.quantityCap <= params.totalQuantity,
        "Listing quantity caps cannot exceed created available inventory.",
      );
      const recorded = await resolveInventoryRecordedItem(params);
      await upsertBatchInventorySnapshot({
        accountId: params.accountId,
        inventoryItemId: params.inventoryItemId,
        // An item recorded before selections were kept has none of its own; the import row that uses it has.
        recorded: { ...recorded, selectedOptions: params.selectedOptions },
        storageLocationId: params.storageLocationId,
        storageLocationName: params.storageLocationName,
        shipFromCode: params.shipFromCode,
        shipFromAddress: params.shipFromAddress,
      });
      const newItem = params.inventoryItemId === inventoryItemIdForDraftRow(params.importRowId);
      const result = await createListingWithSource(
        {
          idempotencyKey: createHash("sha256")
            .update(JSON.stringify(["inventory-draft", params.accountId, params.importBatchId, params.importRowId]))
            .digest("hex"),
          accountId: params.accountId as AccountId,
          inventoryItemId: params.inventoryItemId,
          priceAmount: params.priceAmount,
          priceCurrencyCode: params.priceCurrencyCode,
          quantityCap: params.quantityCap,
          purchaseLimits: params.purchaseLimits,
          listingIdOverride: params.listingIdOverride,
          listingPhotoUploads: params.listingPhotoUploads,
        },
        context,
        {
          creationSource: newItem ? "inventory-new-item-draft" : "inventory-import-draft",
        },
      );
      assert(result.feeQuoteFingerprint, "Listing fee quote fingerprint is missing.");
      const certificationNumber = result.state.gradedCard?.certificationNumber ?? null;
      return {
        listingId: result.listingId,
        version: result.version,
        feeQuoteFingerprint: result.feeQuoteFingerprint,
        shipsFrom: result.state,
        ...(recorded.gradedCard ? { recordedGradedCard: { ...recorded.gradedCard, certificationNumber } } : {}),
      };
    },
    createListingFromInventorySnapshot: async (params, context) => {
      attemptFor(
        "listing.create",
        params,
        { ...params, signal: undefined },
        params.inventoryItemId,
        params.listingIdOverride,
      );
      const prepare = async () => {
        const recorded = await resolveInventoryRecordedItem(params);
        const current = await resolveInventoryCurrentItem(params, context);
        // The snapshot only bridges projection lag; a page showing anything other than what Inventory records
        // now is told so rather than listing something else.
        if (
          current.catalogItemId !== params.catalogItemId ||
          current.productId !== params.productId ||
          current.storageLocation.storageLocationId !== params.storageLocationId ||
          current.storageLocation.status !== "active" ||
          current.totalQuantity !== params.totalQuantity ||
          (params.availableQuantity !== undefined && current.availableQuantity !== params.availableQuantity)
        ) {
          throw new MarketplaceListingRequestError(
            "inventory-snapshot-invalid",
            "Inventory snapshot does not match the item Inventory records.",
          );
        }
        assert(
          (params.quantityCap ?? 1) <= current.availableQuantity,
          "Listing quantity caps cannot exceed available listing stock.",
        );
        await upsertBatchInventorySnapshot({
          accountId: params.accountId,
          inventoryItemId: params.inventoryItemId,
          recorded,
          storageLocationId: current.storageLocation.storageLocationId,
          storageLocationName: current.storageLocation.name,
          shipFromCode: current.storageLocation.shipFromCode,
          shipFromAddress: current.storageLocation.shipFromAddress,
        });
      };
      return createListingWithSource(
        {
          accountId: params.accountId as AccountId,
          inventoryItemId: params.inventoryItemId,
          priceAmount: params.priceAmount,
          priceCurrencyCode: params.priceCurrencyCode,
          publicationScope: params.publicationScope,
          quantityCap: params.quantityCap,
          purchaseLimits: params.purchaseLimits,
          listingIdOverride: params.listingIdOverride,
          listingPhotoUploads: params.listingPhotoUploads,
          signal: params.signal,
          idempotencyKey: params.idempotencyKey,
          requestHash: params.requestHash,
        },
        context,
        { prepare },
      );
    },
    addListingPhotos,
    draftPhotos,
    replacementDrafts: createReplacementDraftServices({
      ...listingStore,
      db: deps.db,
      findListingIdsByInventoryItem,
      photoStorage: deps.listingPhotoStorage,
      createDraft: async ({ accountId, itemId, listingId, source }, context) => {
        const item = { accountId, inventoryItemId: itemId };
        const { selectedOptions } = await resolveInventoryRecordedItem(item);
        const { storageLocation, ...current } = await resolveInventoryCurrentItem(item, context);
        return services.createListingFromInventorySnapshot(
          {
            ...item,
            ...current,
            selectedOptions,
            storageLocationId: storageLocation.storageLocationId,
            storageLocationName: storageLocation.name,
            shipFromCode: storageLocation.shipFromCode,
            shipFromAddress: storageLocation.shipFromAddress,
            priceAmount: source.priceAmount!,
            priceCurrencyCode: source.priceCurrencyCode!,
            quantityCap: source.followsStock ? null : 1,
            listingIdOverride: listingId,
            idempotencyKey: createHash("sha256")
              .update(JSON.stringify(["replacement-draft", accountId, listingId]))
              .digest("hex"),
          },
          context,
        );
      },
    }),
    getListingPhotoJpeg: async (params) => {
      let listing: MarketplaceListingState;
      try {
        listing = await loadOwnedListingState(params.listingId, params.accountId);
      } catch (error) {
        if (error instanceof MarketplaceListingDomainError && error.code === "listing-not-found") return null;
        throw error;
      }
      const photo = listing.evidence.find((entry) => entry.photoId === params.photoId && entry.status === "active");
      if (!photo) return null;
      assertSupplied(deps.listingPhotoStorage, "Listing photo storage is not configured.");
      const photoStorage = deps.listingPhotoStorage;
      const body = await photoLines.download(params.accountId, (imageWork) =>
        imageWork(async () => {
          const source = await photoStorage.getObject(photo.assetSet.source.storageKey);
          if (!source) return null;
          return sharp(source.body, { limitInputPixels: STORED_LISTING_PHOTO_MAX_PIXELS })
            .flatten({ background: LISTING_PHOTO_JPEG_BACKGROUND })
            .jpeg({ quality: LISTING_PHOTO_JPEG_QUALITY })
            .toBuffer();
        }),
      );
      if (!body) return null;
      assert(body.byteLength <= LISTING_PHOTO_JPEG_MAX_BYTES, "Listing photo JPEG exceeds the byte budget.");
      return { body, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
    },
    classifyListingPhoto: async (params, context) => {
      await loadOwnedListingState(params.listingId, params.accountId);
      const result = await commandHandler({
        streamId: `marketplace.listing-${params.listingId}`,
        command: {
          type: "ClassifyListingPhoto",
          photoId: params.photoId,
          slotId: params.slotId,
          viewKind: params.viewKind,
          altText: params.altText,
          capturedAt: params.capturedAt,
        },
        context,
      });
      return { listingId: params.listingId, version: result.version };
    },
    classifyListingPhotos: ({ accountId, listingId, views }, context) =>
      decidedAgainOnConflict(async () => {
        await loadOwnedListingState(listingId, accountId);
        const result = await commandHandler({
          streamId: `marketplace.listing-${listingId}`,
          command: { type: "ClassifyListingPhotos", views },
          context,
        });
        return { listingId, version: result.version };
      }),
    replaceListingPhoto: async (params, context) => {
      const listing = await loadOwnedListingState(params.listingId, params.accountId);
      const target = listing.evidence.find(
        (photo) => photo.photoId === params.replacedPhotoId && photo.status === "active",
      );
      assert(target, "Listing evidence entry was not found.");
      assertSafeAuthoredText("listing-evidence-alt-text", params.upload.altText?.trim(), target.altText);
      assertSupplied(deps.listingPhotoStorage, "Listing photo storage is not configured.");
      const gatePolicy = await resolveListingGatePolicy();
      const contentType = params.upload.contentType.toLowerCase();
      assert(
        LISTING_PHOTO_UPLOAD_CONTENT_TYPES.has(contentType),
        "Listing evidence must be JPEG, PNG, or WebP images.",
      );
      assert(params.upload.body.byteLength > 0, "Listing photo uploads cannot be empty.");
      assert(
        params.upload.body.byteLength <= gatePolicy.maxListingEvidenceUploadBytes,
        `Listing photo uploads cannot exceed ${gatePolicy.maxListingEvidenceUploadBytes / (1024 * 1024)} MB.`,
      );

      const photoId = createId("lpho");
      const photoStorage = deps.listingPhotoStorage;
      const replacement = await photoLines.upload(
        params.accountId,
        (imageWork) =>
          normalizeListingPhoto({
            sourceBody: params.upload.body,
            storageBaseKey: listingPhotoStorageBaseKey(params.listingId, photoId),
            photoId,
            originalFilename: params.upload.originalFilename,
            altText: params.upload.altText ?? target.altText,
            slotId: params.slotId ?? target.slotId,
            viewKind: params.viewKind ?? target.viewKind,
            capturedAt: params.capturedAt ?? null,
            replacesPhotoId: target.photoId,
            sortOrder: target.sortOrder,
            generatedAt: new Date().toISOString(),
            photoStorage,
            imageWork,
          }),
        params.signal,
      );

      // Governance is evaluated against the post-replacement active set: the
      // demoted target no longer counts, the replacement does.
      assertEvidenceCountAndBytesWithinBudget({
        existingEvidence: listing.evidence.filter((photo) => photo.photoId !== target.photoId),
        additions: [replacement],
        maxEvidenceCount: gatePolicy.maxListingEvidenceCount,
        maxTotalStoredBytes: gatePolicy.maxListingEvidenceTotalBytes,
      });

      const result = await commandHandler({
        streamId: `marketplace.listing-${params.listingId}`,
        command: { type: "ReplaceListingPhoto", replacedPhotoId: target.photoId, photo: replacement },
        context,
      });
      return { listingId: params.listingId, version: result.version };
    },
    removeListingPhoto: async (params, context) => {
      await loadOwnedListingState(params.listingId, params.accountId);
      const result = await commandHandler({
        streamId: `marketplace.listing-${params.listingId}`,
        command: { type: "RemoveListingPhoto", photoId: params.photoId },
        context,
      });
      return { listingId: params.listingId, version: result.version };
    },
    reorderListingPhotos: async (params, context) => {
      await loadOwnedListingState(params.listingId, params.accountId);
      const result = await commandHandler({
        streamId: `marketplace.listing-${params.listingId}`,
        command: { type: "ReorderListingPhotos", orderedPhotoIds: params.orderedPhotoIds },
        context,
      });
      return { listingId: params.listingId, version: result.version };
    },
    getListingEvidenceSnapshot: async (params) => {
      const listing = await loadOwnedListingState(params.listingId, params.accountId);
      return buildListingEvidenceSnapshot({
        evidence: listing.evidence,
        policyHash: listing.evidenceRequirements?.policyHash ?? null,
        createdAt: new Date().toISOString(),
      });
    },
    getListingReadiness: async (params) => {
      const listing = await loadOwnedListingState(params.listingId, params.accountId);
      const evaluatedAt = params.now ?? new Date().toISOString();
      const snapshot = await resolveEvidenceRequirementsForListing(listing, evaluatedAt);
      const readiness = await evaluateListingReadiness(listing, snapshot, evaluatedAt);
      return buildMarketplaceListingReadiness(listing, snapshot, readiness);
    },
    previewListingEvidenceReadiness: async (params) => {
      const supply = await getInventoryItemSupply(deps.db, params.inventoryItemId, params.accountId);
      if (!supply) {
        throw new MarketplaceListingDomainError("inventory-item-not-found", "Inventory item not found.");
      }
      const evaluatedAt = params.now ?? new Date().toISOString();
      const snapshot = await resolveListingEvidenceRequirements(deps, {
        accountId: params.accountId,
        catalogItemId: supply.catalog_catalog_item_id,
        productId: supply.product_id,
        selectedOptions: supply.selected_options,
        gradedItem: supply.graded_card !== null,
        priceAmount: params.priceAmount,
        evaluatedAt,
      });
      const requiresSellerFacts = snapshot.requirements.sellerTrustRequirements.length > 0;
      const accountRisk = requiresSellerFacts
        ? await getMarketplaceAccountRisk(deps.db, params.accountId)
        : { review_count: 0, badges: [] as readonly string[] };
      const readiness = evaluateListingEvidenceReadiness({
        snapshot,
        evidence: [],
        seller: { reviewCount: accountRisk.review_count, badgeKeys: accountRisk.badges },
        now: evaluatedAt,
      });
      return buildMarketplaceListingEvidenceReadiness(snapshot, [], readiness);
    },
    previewListingTerms: async (params) => {
      return quoteListingTerms(params.accountId, params.priceAmount);
    },
    previewListingPrice: async ({ accountId, listingId, priceAmount }) => {
      const basis_amount = normalizePriceAmount(priceAmount);
      const listing = await loadOwnedListingState(listingId, accountId);
      assertNativeListingCommand(listing);
      // Every Fee Lock is requoted first: a sold out Listing still has its last ones, and saving the price requotes them.
      const requoted = previewListingUnits(listing.feeLocks, priceAmount);
      // The next units of a sold out Listing are all new ones.
      const listing_units = isListingQuantitySold(listing) ? [] : requoted;
      try {
        return { ...(await quoteListingTerms(accountId, priceAmount)), listing_units };
      } catch (error) {
        // Today's fee can be above a price that the Listing's own units can have. Only units added now would pay it.
        if (error instanceof SalesFeeExceedsPriceError && listing_units.length > 0)
          return { basis_amount, listing_units };
        throw error;
      }
    },
    previewPublicStandardListingTerms: async (params) => {
      return quotePublicStandardListingTerms(params.priceAmount);
    },
    createAnonymousListingDraftIntent,
    getAnonymousListingDraftIntent,
    claimAnonymousListingDraftIntent,
    updateListingPrice: async (params, context) => {
      const attempt = attemptFor(
        "listing.update-price",
        params,
        { listingId: params.listingId, priceAmount: params.priceAmount, priceCurrencyCode: params.priceCurrencyCode },
        params.listingId,
      );
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => ({ listingId: params.listingId, version: receipt.version }),
        async () => {
          const listing = await loadOwnedListingState(params.listingId, params.accountId);
          assertNativeListingCommand(listing);
          normalizePriceAmount(params.priceAmount);
          const feeLocks = listing.feeLocks.map((lock) => requoteMarketplaceListingFeeLock(lock, params.priceAmount));
          const result = await appendAttemptCommand(
            listingOwner,
            {
              streamId: `marketplace.listing-${params.listingId}`,
              command: {
                type: "UpdateListingPrice",
                priceAmount: params.priceAmount,
                priceCurrencyCode: params.priceCurrencyCode,
                feeLocks,
              },
              context,
              ...(params.expectedVersion === undefined ? {} : { expectedVersion: params.expectedVersion }),
            },
            attempt,
          );
          return { listingId: params.listingId, version: result.version };
        },
      );
    },
    applyBulkListingPriceUpdates: async (params, context) => {
      if (params.updates.length === 0) {
        return [];
      }
      if (params.batchId !== undefined) assertListingBatchId(params.batchId);

      // One target attempt per Listing: the batch id, or a caller-owned target attempt, bound to that Listing.
      type PreparedPriceTarget =
        | Readonly<{ kind: "runnable"; target: BulkPriceTarget }>
        | Readonly<{ kind: "rejected"; targetId: string; decision: ListingBatchDecision }>;
      const prepared = params.updates.map((update): PreparedPriceTarget => {
        try {
          const attempt = attemptFor(
            "listing.update-price",
            { ...update, idempotencyKey: update.idempotencyKey ?? params.batchId, accountId: params.accountId },
            {
              listingId: update.listingId,
              priceAmount: update.priceAmount,
              priceCurrencyCode: update.priceCurrencyCode,
            },
            attemptTargetId(update.listingId),
          );
          return { kind: "runnable", target: { targetId: update.listingId, update, attempt } };
        } catch (error) {
          return {
            kind: "rejected",
            targetId: update.listingId,
            decision: listingBatchFailure(update.listingId, error),
          };
        }
      });
      const runnable = prepared.flatMap((entry) => (entry.kind === "runnable" ? [entry.target] : []));
      const priceOutcome = (
        listingId: string,
        decision: ListingBatchDecision,
      ): MarketplaceBulkListingPriceUpdateOutcome => ({
        listingId,
        outcome: decision.outcome === "succeeded" ? (decision.noOp ? "no_op" : "applied") : decision.outcome,
        version: decision.version,
        ...(decision.outcome === "succeeded" || decision.message === undefined ? {} : { message: decision.message }),
      });

      if (params.batchId === undefined) {
        // These callers carry no batch vector; a keyed update still replays its own receipt.
        const decided = await driveBulkPriceUpdates(params.accountId, runnable, context);
        return prepared.map((entry) =>
          entry.kind === "rejected"
            ? priceOutcome(entry.targetId, entry.decision)
            : priceOutcome(entry.target.targetId, decided.get(entry.target.targetId) ?? listingBatchUnknownDecision),
        );
      }

      // Decisions return in target order, so each input row keeps its own decision even for a repeated Listing.
      const vectorTargets: (BulkPriceTarget & ListingBatchTarget)[] = [];
      const vectorIndexByInput = new Map<number, number>();
      prepared.forEach((entry, inputIndex) => {
        if (entry.kind !== "runnable" || entry.target.attempt === null) return;
        vectorIndexByInput.set(inputIndex, vectorTargets.length);
        vectorTargets.push({ ...entry.target, attempt: entry.target.attempt });
      });
      const decisions = await runListingBatch({
        store: deps.eventStore,
        batch: { accountId: params.accountId, family: "listing.update-price", batchId: params.batchId },
        context,
        targets: vectorTargets,
        drive: (pending) => driveBulkPriceUpdates(params.accountId, pending, context),
      });
      return prepared.map((entry, inputIndex) => {
        if (entry.kind === "rejected") return priceOutcome(entry.targetId, entry.decision);
        const vectorIndex = vectorIndexByInput.get(inputIndex);
        return priceOutcome(
          entry.target.targetId,
          (vectorIndex === undefined ? undefined : decisions[vectorIndex]) ?? listingBatchUnknownDecision,
        );
      });
    },
    applyListingBatch: async (params, context) => {
      assertListingBatchId(params.batchId);
      const targets = listingBatchTargets(params, context);
      const decisions = await runListingBatch({
        store: deps.eventStore,
        batch: { accountId: params.accountId, family: params.family, batchId: params.batchId },
        context,
        targets,
        drive: async (pending) => {
          const decided = new Map<string, ListingBatchDecision>();
          for (const target of pending) {
            try {
              const result = await target.run();
              decided.set(target.targetId, {
                outcome: "succeeded",
                version: result.version,
                ...(result.noOp ? { noOp: true as const } : {}),
              });
            } catch (error) {
              decided.set(target.targetId, listingBatchFailure(target.targetId, error));
            }
          }
          return decided;
        },
      });
      return {
        batchId: params.batchId,
        family: params.family,
        items: targets.map((target, index) => {
          const decision = decisions[index]!;
          return {
            targetId: target.targetId,
            outcome: decision.outcome,
            version: decision.version,
            ...(decision.message === undefined ? {} : { message: decision.message }),
          };
        }),
      };
    },
    ...createListingRecovery(deps.eventStore),
    lookupListingBatch: (params) =>
      lookupPersistedListingBatch(deps.eventStore, {
        accountId: params.accountId,
        family: params.family,
        batchId: params.batchId,
      }),
    readAuthoritativeListing,
    readInboundDarkPause,
    endInboundDarkPause: async ({ listingId, expectedVersion }, context) => {
      await commandHandler({
        streamId: `marketplace.listing-${listingId}`,
        command: { type: "EndChannelInboundDark" },
        context,
        expectedVersion,
      });
    },
    updateListingQuantityCap: async (params, context) => {
      const attempt = attemptFor(
        "listing.update-quantity",
        params,
        { listingId: params.listingId, quantityCap: params.quantityCap, purchaseLimits: params.purchaseLimits ?? null },
        params.listingId,
      );
      return decidedAgainOnConflict(() =>
        runListingAttempt(
          deps.eventStore,
          attempt,
          (receipt) => ({ listingId: params.listingId, version: receipt.version }),
          async () => {
            const streamId = `marketplace.listing-${params.listingId}`;
            const { state: listing, version: decidedVersion } = await repository.load(streamId);
            if (listing.listingId === null || listing.accountId !== params.accountId) {
              throw new MarketplaceListingDomainError("listing-not-found", "Listing not found.");
            }
            assertNativeListingCommand(listing);
            assert(listing.priceAmount, "Listing price is missing.");
            assert(listing.inventoryItemId, "Listing inventory item is missing.");
            const supply = await getInventoryItemSupply(deps.db, listing.inventoryItemId, params.accountId);
            // Every unit of a sold-out quantity is gone, so all of the new one is added.
            const soldOut = isListingQuantitySold(listing);
            const quantityCap =
              params.quantityCap ??
              Math.max(
                soldOut ? 1 : listing.quantityCap,
                await everythingInStock(
                  await registeredInventoryListingIds(listing.inventoryItemId),
                  params.listingId,
                  supply?.available_quantity ?? 0,
                ),
              );
            const addedUnitCount = Math.max(0, quantityCap - (soldOut ? 0 : listing.quantityCap));
            const quote = addedUnitCount > 0 ? await quoteListingTerms(params.accountId, listing.priceAmount) : null;
            if (quote) {
              assertConfirmedFeeQuote(params.feeQuoteFingerprint, quote);
            }
            // A paused Listing can go back on sale partly sold, so its added units, and the fee terms they lock,
            // need stock now. A draft's whole cap is checked when it is published.
            if (addedUnitCount > 0 && listing.status === "paused") {
              assertActiveListingCapacity([{ status: "active", quantityCap }], supply?.available_quantity ?? 0, true);
            }
            // It goes back on sale by itself unless its seller had paused it, and publishing asks then.
            if (soldOut && listing.pauseReasonBeforeSold !== "seller")
              if (await isListedElsewhere(deps, params.accountId, listing.inventoryItemId))
                throw new MarketplaceListingDomainError("listed-elsewhere", "The item may sell in an outside listing.");

            const command = {
              type: "UpdateListingQuantityCap",
              quantityCap,
              followsStock: params.quantityCap === null,
              purchaseLimits: params.purchaseLimits,
              addedUnitsFeeLock: quote ? feeLockFromMarketplaceTermsQuote(addedUnitCount, quote) : null,
            } as const satisfies MarketplaceListingCommand;
            // Both writes are bound to the version read above: a Listing that moved since is decided again, so
            // its added units never skip the stock check or lock terms quoted for an old price.
            const version =
              listing.status === "active" || soldOut
                ? await commitCapacityBoundListingCommand(
                    params.listingId,
                    params.accountId,
                    command,
                    context,
                    attempt,
                    decidedVersion,
                  )
                : (
                    await appendAttemptCommand(
                      listingOwner,
                      { streamId, command, context, expectedVersion: decidedVersion },
                      attempt,
                    )
                  ).version;

            return { listingId: params.listingId, version };
          },
        ),
      );
    },
    updateListingPurchaseLimits: async (params, context) => {
      const attempt = attemptFor(
        "listing.update-purchase-limits",
        params,
        { listingId: params.listingId, purchaseLimits: params.purchaseLimits ?? null },
        params.listingId,
      );
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => ({ listingId: params.listingId, version: receipt.version }),
        async () => {
          await loadOwnedListingState(params.listingId, params.accountId);
          const result = await appendAttemptCommand(
            listingOwner,
            {
              streamId: `marketplace.listing-${params.listingId}`,
              command: { type: "UpdateListingPurchaseLimits", purchaseLimits: params.purchaseLimits ?? null },
              context,
            },
            attempt,
          );
          return { listingId: params.listingId, version: result.version };
        },
      );
    },
    setListingCertificationNumber: async (params, context) => {
      const attempt = attemptFor(
        "listing.set-certification-number",
        params,
        { listingId: params.listingId, certificationNumber: params.certificationNumber },
        params.listingId,
      );
      const streamId = `marketplace.listing-${params.listingId}`;
      // The formats are resolved for the Listing as read.
      return decidedAgainOnConflict(() =>
        runListingAttempt(
          deps.eventStore,
          attempt,
          (receipt) => ({ listingId: params.listingId, version: receipt.version }),
          async () => {
            const { state: listing, version } = await repository.load(streamId);
            if (listing.listingId === null || listing.accountId !== params.accountId) {
              throw new MarketplaceListingDomainError("listing-not-found", "Listing not found.");
            }
            let evaluation = null;
            if (listing.gradedCard && !listing.hasBeenPublished && listing.status !== "withdrawn") {
              assert(
                listing.catalogItemId && listing.productId && listing.priceAmount,
                "Listing evidence facts are missing.",
              );
              evaluation = await resolveListingEvidenceEvaluation(deps, {
                accountId: params.accountId,
                catalogItemId: listing.catalogItemId,
                productId: listing.productId,
                selectedOptions: listing.selectedOptions,
                gradedItem: true,
                priceAmount: listing.priceAmount,
                evaluatedAt: new Date().toISOString(),
                requireCatalogFacts: true,
              });
            }
            const result = await appendAttemptCommand(
              listingOwner,
              {
                streamId,
                expectedVersion: version,
                context,
                command: {
                  type: "SetListingCertificationNumber",
                  certificationNumber: params.certificationNumber,
                  certificateNumberFormats: evaluation?.certificateNumberFormats ?? [],
                },
              },
              attempt,
            );
            return { listingId: params.listingId, version: result.version };
          },
        ),
      );
    },
    publishListing: async (params, context) => {
      // Repricing-engine keys keep their shipped already-active no-op and carry no attempt.
      const repricing = isRepricingEngineKey(params.idempotencyKey);
      const attempt = repricing
        ? null
        : attemptFor("listing.publish", params, { listingId: params.listingId }, params.listingId);
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => ({ listingId: params.listingId, version: receipt.version }),
        async () => {
          const listing = await loadOwnedListingState(params.listingId, params.accountId);
          assertNativeListingCommand(listing);
          assertListingQuantityLeft(listing);
          assert(listing.inventoryItemId, "Listing inventory item is missing.");
          // Only who decides to sell is asked. A system caller puts back what was on sale before.
          if (!repricing && params.expectedVersion === undefined)
            if (await isListedElsewhere(deps, params.accountId, listing.inventoryItemId))
              throw new MarketplaceListingDomainError("listed-elsewhere", "The item may sell in an outside listing.");
          assertListingCertificationNumberForPublication(listing);
          assert(listing.priceAmount, "Listing price is missing.");
          assert(listing.productMeasureSnapshot, "Listings require a resolved shipping measure before publication.");
          const evaluatedAt = new Date().toISOString();
          const evidenceRequirements = await resolveEvidenceRequirementsForListing(listing, evaluatedAt, {
            requireCatalogFacts: true,
          });
          // The refresh is a preliminary fact, not the attempt's decisive write; only the publish append is stamped.
          const known = listing.evidenceRequirements?.requirementHash === evidenceRequirements.requirementHash;
          // One that must find a version is asked again after a refusal, so it records the same requirements once.
          const refreshed =
            params.expectedVersion !== undefined && known
              ? { version: (await repository.load(`marketplace.listing-${params.listingId}`)).version, newEvents: [] }
              : await commandHandler({
                  streamId: `marketplace.listing-${params.listingId}`,
                  command: { type: "RefreshListingEvidenceRequirements", evidenceRequirements },
                  context,
                  ...(params.expectedVersion === undefined ? {} : { expectedVersion: params.expectedVersion }),
                });
          if (params.expectedVersion !== undefined && refreshed.newEvents.length === 0)
            assertExpectedListingVersion(
              `marketplace.listing-${params.listingId}`,
              params.expectedVersion,
              refreshed.version,
            );
          const readiness = await evaluateListingReadiness(listing, evidenceRequirements, evaluatedAt);
          if (!readiness.ready) {
            const evidenceReadiness = buildMarketplaceListingEvidenceReadiness(
              evidenceRequirements,
              listing.evidence,
              readiness,
            );
            throw new MarketplaceListingEvidenceIncompleteError(evidenceReadiness);
          }
          const version = await commitCapacityBoundListingCommand(
            params.listingId,
            params.accountId,
            {
              type: "PublishListing",
              readiness,
              publishedAt: evaluatedAt,
              allowAlreadyActiveNoOp: repricing,
            },
            context,
            attempt,
            params.expectedVersion === undefined ? undefined : refreshed.version,
          );

          return { listingId: params.listingId, version };
        },
      );
    },
    pauseListing: async (params, context) => {
      const attempt = attemptFor(
        "listing.pause",
        params,
        { listingId: params.listingId, reason: params.reason ?? "seller" },
        params.listingId,
      );
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => ({ listingId: params.listingId, version: receipt.version }),
        async () => {
          await loadOwnedListingState(params.listingId, params.accountId);
          const result = await appendAttemptCommand(
            listingOwner,
            {
              streamId: `marketplace.listing-${params.listingId}`,
              command: { type: "PauseListing", reason: params.reason },
              context,
              ...(params.expectedVersion === undefined ? {} : { expectedVersion: params.expectedVersion }),
            },
            attempt,
          );
          return {
            listingId: params.listingId,
            version: result.version,
            ...(result.newEvents.length === 0 ? { noOp: true as const } : {}),
          };
        },
      );
    },
    operatorUnlistListing: async (params, context) => {
      const result = await commandHandler({
        streamId: `marketplace.listing-${params.listingId}`,
        command: {
          type: "OperatorUnlistListing",
          reportedContentActionId: params.sourceActionId,
          listingEnforcementActionId: params.listingEnforcementActionId,
          recordedAt: params.recordedAt,
        },
        context,
      });
      return { listingId: params.listingId, version: result.version };
    },
    withdrawListing: async (params, context) => {
      const attempt = attemptFor("listing.withdraw", params, { listingId: params.listingId }, params.listingId);
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => ({ listingId: params.listingId, version: receipt.version }),
        async () => {
          await loadOwnedListingState(params.listingId, params.accountId);
          const result = await appendAttemptCommand(
            listingOwner,
            {
              streamId: `marketplace.listing-${params.listingId}`,
              command: { type: "WithdrawListing" },
              context,
              ...(params.expectedVersion === undefined ? {} : { expectedVersion: params.expectedVersion }),
            },
            attempt,
          );
          return {
            listingId: params.listingId,
            version: result.version,
            ...(result.newEvents.length === 0 ? { noOp: true as const } : {}),
          };
        },
      );
    },
    getSellerListingAvailability: (accountId) => getSellerListingAvailability(deps.db, accountId),
    disableSellerListingAvailability: async (params, context) => {
      const attempt = attemptFor("seller.availability", params, {
        status: "unavailable",
        reasonCategory: params.reasonCategory,
        availableAgainOn: params.availableAgainOn,
        availableAgainAt: params.availableAgainAt ?? null,
        scope: params.scope,
      });
      const done = (version: number) => ({ accountId: params.accountId, version, status: "unavailable" as const });
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => done(receipt.version),
        async () => {
          const result = await appendAttemptCommand(
            sellerAvailabilityOwner,
            {
              streamId: `marketplace.seller-listing-availability-${params.accountId}`,
              command: {
                type: "DisableSellerListingAvailability",
                accountId: params.accountId,
                reasonCategory: params.reasonCategory,
                availableAgainOn: params.availableAgainOn,
                availableAgainAt: params.availableAgainAt ?? null,
                disabledAt: new Date().toISOString(),
                // A manual (seller-facing) disable; the Away Window start sweep
                // calls the command handler directly with "scheduled" instead of
                // routing through this public method.
                disabledBy: "seller",
                scope: params.scope,
                preserveOtherSide: params.preserveOtherSide,
              },
              context,
            },
            attempt,
          );
          return done(result.version);
        },
      );
    },
    enableSellerListingAvailability: async (params, context) => {
      const attempt = attemptFor("seller.availability", params, { status: "available" });
      const done = (version: number) => ({ accountId: params.accountId, version, status: "available" as const });
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => done(receipt.version),
        async () => {
          const result = await appendAttemptCommand(
            sellerAvailabilityOwner,
            {
              streamId: `marketplace.seller-listing-availability-${params.accountId}`,
              command: {
                type: "EnableSellerListingAvailability",
                accountId: params.accountId,
                enabledAt: new Date().toISOString(),
                enabledBy: params.enabledBy ?? "seller",
                dueBy: params.dueBy,
              },
              context,
            },
            attempt,
          );
          return done(result.version);
        },
      );
    },
    getSellerOrderCapacity: (accountId) => getSellerOrderCapacity(deps.db, accountId),
    setSellerOrderCapacity: async (params, context) => {
      const attempt = attemptFor("seller.order-capacity", params, { maxOpenOrders: params.maxOpenOrders });
      const done = (version: number) => ({ accountId: params.accountId, version, maxOpenOrders: params.maxOpenOrders });
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => done(receipt.version),
        async () => {
          const result = await appendAttemptCommand(
            orderCapacityOwner,
            {
              streamId: `marketplace.seller-order-capacity-${params.accountId}`,
              command: {
                type: "SetSellerOrderCapacity",
                accountId: params.accountId,
                maxOpenOrders: params.maxOpenOrders,
              },
              context,
            },
            attempt,
          );
          return done(result.version);
        },
      );
    },
    clearSellerOrderCapacity: async (params, context) => {
      const attempt = attemptFor("seller.order-capacity", params, { maxOpenOrders: null });
      const done = (version: number) => ({ accountId: params.accountId, version, maxOpenOrders: null });
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => done(receipt.version),
        async () => {
          const result = await appendAttemptCommand(
            orderCapacityOwner,
            {
              streamId: `marketplace.seller-order-capacity-${params.accountId}`,
              command: { type: "ClearSellerOrderCapacity", accountId: params.accountId },
              context,
            },
            attempt,
          );
          return done(result.version);
        },
      );
    },
    sweepDueSellerAvailabilityRestores: async (params, context) => {
      const now = params?.now ?? new Date().toISOString();
      const candidates = await listDueSellerAvailabilityRestores(deps.db, { now, limit: params?.limit });
      let checked = 0;
      let restored = 0;
      let skipped = 0;

      for (const candidate of candidates) {
        for (const [scope, dueBy] of [
          ["listings", candidate.available_again_at],
          ["offers", candidate.offers_available_again_at],
        ] as const) {
          if (dueBy == null) continue;
          checked += 1;
          const result = await sellerAvailabilityCommandHandler({
            streamId: `marketplace.seller-listing-availability-${candidate.account_id}`,
            command: {
              type: "EnableSellerListingAvailability",
              accountId: candidate.account_id,
              enabledAt: now,
              enabledBy: "scheduled",
              dueBy,
              scope,
            },
            context,
          });

          if (result.newEvents.length > 0) {
            restored += 1;
          } else {
            // The seller enabled, or pushed the resume instant forward,
            // between the due-query read above and this command -- the
            // decider's compare-and-swap already no-opped it cleanly.
            skipped += 1;
          }
        }
      }

      return { checked, restored, skipped };
    },
    scheduleSellerAwayWindow: async (params, context) => {
      const attempt = attemptFor("seller.away", params, {
        action: "schedule",
        startsAt: params.startsAt,
        endsAt: params.endsAt,
        reasonCategory: params.reasonCategory,
        scope: params.scope,
      });
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => ({ accountId: params.accountId, version: receipt.version }),
        async () => {
          const result = await appendAttemptCommand(
            sellerAvailabilityOwner,
            {
              streamId: `marketplace.seller-listing-availability-${params.accountId}`,
              command: {
                type: "ScheduleSellerAwayWindow",
                accountId: params.accountId,
                startsAt: params.startsAt,
                endsAt: params.endsAt,
                reasonCategory: params.reasonCategory,
                scheduledAt: new Date().toISOString(),
                scope: params.scope,
              },
              context,
            },
            attempt,
          );
          return { accountId: params.accountId, version: result.version };
        },
      );
    },
    cancelScheduledAwayWindow: async (params, context) => {
      const attempt = attemptFor("seller.away", params, { action: "cancel" });
      return runListingAttempt(
        deps.eventStore,
        attempt,
        (receipt) => ({ accountId: params.accountId, version: receipt.version }),
        async () => {
          const result = await appendAttemptCommand(
            sellerAvailabilityOwner,
            {
              streamId: `marketplace.seller-listing-availability-${params.accountId}`,
              command: {
                type: "CancelScheduledAwayWindow",
                accountId: params.accountId,
                cancelledAt: new Date().toISOString(),
              },
              context,
            },
            attempt,
          );
          return { accountId: params.accountId, version: result.version };
        },
      );
    },
    sweepDueSellerAwayWindowStarts: async (params, context) => {
      const now = params?.now ?? new Date().toISOString();
      const candidates = await listDueSellerAwayWindowStarts(deps.db, { now, limit: params?.limit });
      let started = 0;
      let skipped = 0;

      for (const candidate of candidates) {
        const result = await sellerAvailabilityCommandHandler({
          streamId: `marketplace.seller-listing-availability-${candidate.account_id}`,
          command: {
            type: "DisableSellerListingAvailability",
            accountId: candidate.account_id,
            reasonCategory: candidate.away_window_reason_category as SellerListingAvailabilityReasonCategory,
            availableAgainOn: null,
            availableAgainAt: candidate.away_window_ends_at,
            // The away period is dated from the window's own scheduled
            // start, not from whenever this tick of the sweep happens to
            // run -- a late-running sweep (e.g. after a missed interval)
            // must not retroactively violate "available again after
            // disable" for a window whose endsAt has since also elapsed.
            disabledAt: candidate.away_window_starts_at,
            disabledBy: "scheduled" satisfies SellerListingAvailabilityDisabledBy,
            dueBy: candidate.away_window_starts_at,
            scope: candidate.away_window_scope ?? "listings",
          },
          context,
        });

        if (result.newEvents.length > 0) {
          started += 1;
        } else {
          // The seller cancelled the window (or it no longer matches)
          // between the due-query read above and this command -- the
          // decider's compare-and-swap already no-opped it cleanly.
          skipped += 1;
        }
      }

      return { checked: candidates.length, started, skipped };
    },
    listSellerListings: (params) =>
      listSellerListings(deps.db, { ...params, photoDelivery: deps.listingPhotoStorage?.publicDelivery }),
    getSellerListingStatusCounts: (accountId) => getSellerListingStatusCounts(deps.db, accountId),
    listSellerInventoryItemSupply: (params) => listSellerInventoryItemSupply(deps.db, params),
    hasSellerSupplyLocationNamed: (params) => hasSellerSupplyLocationNamed(deps.db, params),
    getSellerListing: (listingId, accountId) => getSellerListing(deps.db, listingId, accountId),
    getListingEvidenceCoverage: async ({ accountId, listingId, now }) => {
      const listing = await loadOwnedListingState(listingId, accountId);
      const [catalogResult, accountRisk, listingRow] = await Promise.all([
        deps.db.query<{ blueprint_id: string | null; category_ids: unknown }>(
          `SELECT blueprint_id, category_ids
             FROM marketplace_catalog_items
            WHERE catalog_item_id = $1`,
          [listing.catalogItemId],
        ),
        getMarketplaceAccountRisk(deps.db, accountId),
        deps.db.query<{ updated_at: string }>(
          `SELECT updated_at::text AS updated_at
             FROM marketplace_listing_pages
            WHERE listing_id = $1 AND account_id = $2`,
          [listingId, accountId],
        ),
      ]);
      const catalog = catalogResult.rows[0];
      const categoryIds = Array.isArray(catalog?.category_ids)
        ? catalog.category_ids.filter((value): value is string => typeof value === "string")
        : [];
      const resolved = deps.policies
        ? await deps.policies.resolvePolicy(marketplaceListingEvidencePolicy)
        : {
            value: LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
            documentId: null,
            effectiveFrom: null,
            effectiveUntil: null,
          };
      const evaluation = evaluateListingEvidencePolicy(
        resolved.value,
        {
          catalogItemId: listing.catalogItemId ?? "",
          productId: listing.productId ?? "",
          blueprintId: catalog?.blueprint_id ?? null,
          categoryIds,
          selectedOptions: listing.selectedOptions,
          gradedItem: listing.gradedCard !== null,
          priceAmount: listing.priceAmount ?? "0",
          seller: {
            reviewCount: accountRisk.review_count,
            badgeKeys: accountRisk.badges,
            riskLevel: null,
          },
        },
        {
          policyId: resolved.documentId,
          policyVersion: null,
          effectiveFrom: resolved.effectiveFrom,
          effectiveUntil: resolved.effectiveUntil,
        },
      );
      return {
        listingId,
        listingStatus: listing.status,
        evidence: listing.evidence,
        policyHash: evaluation.policyHash,
        policyVersion: evaluation.policyVersion,
        requirements: evaluation.requirements,
        coverage: evaluateEvidenceCoverage(evaluation.requirements, listing.evidence, { now }),
        updatedAt: listingRow.rows[0]?.updated_at ?? new Date().toISOString(),
      };
    },
    listSellerListingFeeHistory: async (params) => {
      await loadOwnedListingState(params.listingId, params.accountId);
      const events = await readCompleteStream(deps.eventStore, {
        streamId: `marketplace.listing-${params.listingId}`,
      });

      return events
        .map(feeHistoryEntryFromEvent)
        .filter((entry): entry is MarketplaceListingFeeHistoryEntry => Boolean(entry))
        .sort((left, right) => right.stream_version - left.stream_version);
    },
    listSellerListingFeeLockReport: (params) => listSellerListingFeeLockReport(deps.db, params),
    getMarketSummaryForItem: (itemId) => getMarketSummaryForItem(deps.db, itemId),
    listItemListings: (productId, listingId) =>
      listItemListings(deps.db, productId, {
        ...(listingId === undefined ? {} : { listingId }),
        photoDelivery: deps.listingPhotoStorage?.publicDelivery,
      }),
    getInventoryItemSupply: (itemId, accountId) => getInventoryItemSupply(deps.db, itemId, accountId),
    ...createListingTargetRuntime({ eventStore: deps.eventStore, authority: deps.listingTargetAuthority }),
    loadListingState: async (listingId) => (await repository.load(`marketplace.listing-${listingId}`)).state,
    loadOwnedListing: async ({ listingId, accountId }) => {
      const { state, version } = await repository.load(`marketplace.listing-${listingId}`);
      return state.listingId !== null && state.accountId === accountId ? { state, version } : null;
    },
    reconcileInventoryCapacity,
    raiseListingFollowingStock,
    raiseListingsFollowingStock,
    raiseListingsBesideListing,
    sellListingQuantity: ({ listingId, ...sale }) =>
      commitListingQuantityUse(listingId, { type: "SellListingQuantity", ...sale }),
    returnListingQuantity: ({ listingId, ...sale }) =>
      commitListingQuantityUse(listingId, { type: "ReturnSoldQuantity", ...sale }),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "marketplace-listing-projection",
        handlers: buildMarketplaceListingProjectionHandlers(deps.db),
      }),
    ],
  };
  return services;
}

const decideUnfencedMarketplaceListing: typeof decideMarketplaceListing = (state, command) => {
  assert(
    command.type !== "AcceptListingTargetPrice" && command.type !== "ActivateListingForChannel",
    "Target commands require owner-fenced Listing services.",
  );
  return decideMarketplaceListing(state, command);
};

/** Why a Listing command provably wrote nothing, or null when it may have been applied or may pass when sent again. */
export function listingCommandRefusal(error: unknown): string | null {
  const decision = classifyListingFailure(error);
  return decision.outcome === "error" ? (decision.message ?? null) : null;
}
