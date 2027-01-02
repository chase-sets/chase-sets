import { MarketplaceListingDomainError } from "./listing-error";
import {
  listingPriceTargetKey,
  normalizeAcceptedListingPrice,
  type AcceptedListingTargetPriceV1,
} from "./target-price";
import { activeListingPhotos } from "./active-listing-photos";
import { isPhotoCaptureTime } from "./photo-capture-time";
import { changedPhotoViews, type ListingPhotoView } from "./photo-views";
import { assertSafeAuthoredText } from "../../reviews/domain/authored-text-safeguard";
import {
  parseMarketplaceListingAutoUnlistedPayload,
  parseMarketplaceListingCreatedPayload,
  parseMarketplaceListingEnforcementData,
  parseMarketplaceListingOperatorUnlistedPayload,
  type AggregateEvolver,
  type DomainEvent,
  type MarketplaceListingAutoUnlistedPayload,
  type MarketplaceListingEnforcementData,
  type MarketplaceListingOperatorUnlistedPayload,
} from "@chase-sets/event-core";
import { normalizeShipFromAddress, type AddressSnapshot } from "./ship-from-address";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import { centsToMoneyAmount, moneyToCents, roundRational, tryMoneyToCents } from "@chase-sets/primitives/money";
import type {
  AccountId,
  CatalogItemId,
  ListingEnforcementActionId,
  ListingId,
  ReportedContentActionId,
} from "@chase-sets/primitives/typed-ids";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import type { JsonObject } from "@chase-sets/primitives/json";
import { unhandledVariantMessage } from "@chase-sets/primitives/unhandled-variant";
import {
  appendFeeLockUnits,
  assertFeeLockTranchesPreserved,
  currentMarketplaceListingFeeLock,
  normalizeMarketplaceListingFeeLock,
  resizeMarketplaceListingFeeLocks,
  splitNewestFeeLockUnits,
  totalFeeLockedUnits,
  type MarketplaceListingFeeLock,
} from "./fee-lock";
import type { ListingEvidenceRequirementSnapshot } from "./evidence-requirement-snapshot";
import type { ListingEvidenceReadinessResult } from "./listing-evidence-readiness";
import type { CertificateNumberFormat } from "../../listing-evidence-policy/domain/policy";
export type { MarketplaceListingFeeLock, MarketplaceListingFeeTermsSnapshot } from "./fee-lock";
export { activeListingPhotos } from "./active-listing-photos";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new MarketplaceListingDomainError("command-rejected", message);
  }
}

function assertNever(value: never): never {
  throw new Error(unhandledVariantMessage(value));
}

function ensurePositiveInteger(value: number, message: string): number {
  assert(Number.isInteger(value) && value > 0, message);
  return value;
}

/** The most units a Listing can offer: what the read models can store. */
export const MAX_LISTING_QUANTITY = 2_147_483_647;

function ensureListingQuantity(value: number): number {
  ensurePositiveInteger(value, "Listing quantity cap must be a positive whole number.");
  assert(value <= MAX_LISTING_QUANTITY, `Listing quantity cap must be at most ${MAX_LISTING_QUANTITY}.`);
  return value;
}

function normalizeMoneyAmount(
  value: string,
  options: Readonly<{ fieldName?: string; allowZero?: boolean }> = {},
): string {
  const normalized = value.trim();
  const fieldName = options.fieldName ?? "Price amount";
  const cents = tryMoneyToCents(normalized);
  assert(cents !== null, `${fieldName} must be a valid decimal within the supported money range.`);
  assert(
    options.allowZero ? cents >= 0n : cents > 0n,
    `${fieldName} must be ${options.allowZero ? "zero or greater" : "greater than zero"}.`,
  );
  return centsToMoneyAmount(cents);
}

/**
 * Marketplace Listing owns the seller-authored denomination of its asking
 * price. The generic contract is the ISO-4217 code shape; allowed currencies
 * for a publication destination remain a downstream policy concern.
 */
export function normalizeListingPriceCurrencyCode(value: string): string {
  const normalized = value.trim().toUpperCase();
  assert(/^[A-Z]{3}$/.test(normalized), "Price currency code must be a three-letter ISO-4217 code.");
  return normalized;
}

function normalizePercentageBps(value: number, fieldName: string): number {
  assert(Number.isInteger(value), `${fieldName} must be a whole number of basis points.`);
  assert(value >= 0, `${fieldName} must be zero or greater.`);
  return value;
}

/**
 * Money amounts are decimal strings that are not guaranteed to be in canonical form (e.g. "145.0"
 * vs "145.00" represent the same value). Compare by cents, not raw string equality, so equivalent
 * amounts are treated as unchanged regardless of how the caller formatted them.
 */
function isMoneyAmountUnchanged(current: string | null, next: string): boolean {
  return current !== null && moneyToCents(current) === moneyToCents(next);
}

function isWithinMinimumListingPriceChange(
  currentAmount: string | null,
  nextAmount: string,
  minimumChange: NonNullable<UpdateListingPriceCommand["minimumChange"]>,
): boolean {
  if (currentAmount === null) {
    return false;
  }
  const current = moneyToCents(currentAmount);
  const next = moneyToCents(nextAmount);
  const delta = current >= next ? current - next : next - current;
  const threshold =
    minimumChange.mode === "absolute"
      ? moneyToCents(minimumChange.amount)
      : roundRational(current * BigInt(Math.round(minimumChange.percent * 100)), 10_000n, "nearest");
  return delta <= threshold;
}

function areFeeLockQuotesUnchanged(
  current: readonly MarketplaceListingFeeLock[],
  next: readonly MarketplaceListingFeeLock[],
): boolean {
  return current.every(
    (lock, index) =>
      isMoneyAmountUnchanged(lock.marketplaceSalesFeeUnitAmount, next[index]!.marketplaceSalesFeeUnitAmount) &&
      isMoneyAmountUnchanged(lock.sellerNetUnitAmount, next[index]!.sellerNetUnitAmount),
  );
}

function isPurchaseLimitsUnchanged(
  current: MarketplaceListingPurchaseLimits,
  next: MarketplaceListingPurchaseLimits,
): boolean {
  return (
    current.maxUnitsPerOrder === next.maxUnitsPerOrder &&
    current.maxUnitsPerDay === next.maxUnitsPerDay &&
    current.maxUnitsPerCustomerAccount === next.maxUnitsPerCustomerAccount
  );
}

function feeLockProjectionFields(feeLocks: readonly MarketplaceListingFeeLock[]) {
  const current = currentMarketplaceListingFeeLock(feeLocks);
  return {
    marketplaceSalesFeeUnitAmount: current.marketplaceSalesFeeUnitAmount,
    sellerNetUnitAmount: current.sellerNetUnitAmount,
    shippingAllowancePercentageBps: current.terms.shippingAllowancePercentageBps,
    termsScheduleId: current.terms.termsScheduleId,
    termsAgreementId: current.terms.termsAgreementId,
    termsResolvedAt: current.terms.termsResolvedAt,
    feeQuoteFingerprint: current.feeQuoteFingerprint,
    feeLocks: [...feeLocks],
  };
}

export const LISTING_STATUSES = ["draft", "active", "paused", "withdrawn"] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

export type ListingPauseReason =
  | "seller"
  | "policy-input-missing"
  | "channel-inbound-dark"
  /** Off sale here for want of photos alone. The seller still wants it sold, so their channels keep it. */
  | "photos-missing"
  | "inventory-capacity"
  | "quantity-sold";
/** What still keeps a Listing off sale once it offers units again. */
export type ListingPauseReasonBeforeSold = Exclude<ListingPauseReason, "inventory-capacity" | "quantity-sold">;
/** The Order that took units from a Listing's typed quantity, or gave them back when it was cancelled. */
export type ListingQuantityUse = Readonly<{
  orderId: string;
  change: "sold" | "returned";
  units: number;
  /** The sold units' own fee terms, so units that come back keep them. */
  feeLocks?: MarketplaceListingFeeLock[];
}>;
export type InventoryCapacityRecoveryBlock =
  | "evidence-incomplete"
  | "publication-unavailable"
  | "seller-away"
  | "native-visibility-disabled"
  | "shipping-measure-missing"
  | "price-incomplete";

export type MarketplaceListingPurchaseLimits = Readonly<{
  maxUnitsPerOrder: number | null;
  maxUnitsPerDay: number | null;
  maxUnitsPerCustomerAccount: number | null;
}>;

export type MarketplaceListingPhotoAssetRole = "source" | "thumbnail" | "search-card" | "catalog-detail";

export type MarketplaceListingPhotoAssetVariant = Readonly<{
  role: MarketplaceListingPhotoAssetRole;
  width: number;
  height: number;
  density: 1 | 2 | null;
  mediaType: "image/webp";
  storageKey: string;
  publicUrl: string;
  byteSize: number;
  generatedAt: string;
}>;

export type MarketplaceListingPhotoAssetSet = Readonly<{
  kind: "listing-photo";
  sourceHash: string;
  source: MarketplaceListingPhotoAssetVariant;
  variants: readonly MarketplaceListingPhotoAssetVariant[];
}>;

/**
 * Lifecycle status of a single Listing Evidence entry.
 *
 * - `active`: current evidence; the only status counted by coverage and the
 *   only status projected into the public gallery.
 * - `replaced`: superseded by a newer entry via `ReplaceListingPhoto`. Kept in
 *   the aggregate for auditable history and remains resolvable for any
 *   commitment snapshot that referenced its revision; never shown as current.
 * - `removed`: withdrawn by the seller via `RemoveListingPhoto`. Same
 *   audit/retention posture as `replaced`.
 */
export type MarketplaceListingPhotoStatus = "active" | "replaced" | "removed";

/**
 * A typed Listing Evidence entry. The generic `evidence` container enriches each entry
 * into typed evidence (configured slot/view kind, lifecycle status, immutable
 * asset revision, capture time) and adds the add-classify/replace/remove/
 * reorder lifecycle, coverage validation, and asset governance around it.
 */
export type MarketplaceListingPhoto = Readonly<{
  /** Stable evidence id (an `lpho_...` id); survives replace/remove. */
  photoId: string;
  originalFilename: string | null;
  /** Seller-provided accessible description (buyer-safe). */
  altText: string | null;
  /** Configured evidence slot this entry is classified into; null = unclassified. */
  slotId: string | null;
  /** Configured view kind (e.g. front/back/slab); null = unclassified. */
  viewKind: string | null;
  /** Lifecycle status. Only `active` entries are current. */
  status: MarketplaceListingPhotoStatus;
  sortOrder: number;
  /** When the source image was captured, if the seller provided it; drives max-age coverage. */
  capturedAt: string | null;
  uploadedAt: string;
  /**
   * Immutable revision key for the normalized asset set. Derived from the
   * source hash so the same bytes always yield the same revision, letting a
   * commitment snapshot reference an exact, retained asset revision.
   */
  assetRevision: string;
  /** For replacement lineage: the prior entry this one supersedes. */
  replacesPhotoId: string | null;
  assetSet: MarketplaceListingPhotoAssetSet;
}>;

/**
 * Loose input shape accepted by aggregate commands and normalization. The
 * typed-evidence fields are optional so callers (and legacy untyped uploads)
 * can omit them; `normalizeListingPhotos` fills the explicit defaults. This is
 * the migration/reclassification behavior for existing untyped photos: they
 * become `active`, unclassified evidence with a hash-derived asset revision.
 */
export type MarketplaceListingPhotoDraft = Readonly<{
  photoId: string;
  originalFilename?: string | null;
  altText?: string | null;
  slotId?: string | null;
  viewKind?: string | null;
  status?: MarketplaceListingPhotoStatus;
  sortOrder: number;
  capturedAt?: string | null;
  uploadedAt: string;
  assetRevision?: string | null;
  replacesPhotoId?: string | null;
  assetSet: MarketplaceListingPhotoAssetSet;
}>;

/** Derives the immutable asset revision key for a normalized asset set. */
export function listingPhotoAssetRevision(sourceHash: string): string {
  return `rev-${sourceHash.trim().slice(0, 16)}`;
}

export type MarketplaceGradedCardDetails = Readonly<{
  gradingCompany: string;
  grade: string;
  certificationNumber: string | null;
  population: Readonly<{
    populationAtGrade: number | null;
    populationHigher: number | null;
    source: string | null;
    asOf: string | null;
  }> | null;
  conditionDescriptors: string[];
}>;

export type MarketplaceListingState = Readonly<{
  publicationScope: "native" | "channel-only";
  nativeVisibility: "enabled" | "disabled";
  nativeFeeState: "enrolled" | "not-enrolled";
  acceptedTargetPrices: Readonly<Record<string, AcceptedListingTargetPriceV1>>;
  channelActivations: Readonly<Record<string, Readonly<{ revision: number; allocationRevision: number }>>>;
  listingId: ListingId | null;
  accountId: AccountId | null;
  inventoryItemId: string | null;
  catalogItemId: CatalogItemId | null;
  productId: ProductKey | null;
  itemLanguageCode: string | null;
  itemTitle: string | null;
  itemSubtitle: string | null;
  selectedOptions: readonly { dimensionId: string; optionId: string }[];
  productSummary: string | null;
  productMeasureSnapshot: ProductMeasureSnapshot | null;
  gradedCard: MarketplaceGradedCardDetails | null;
  storageLocationName: string | null;
  shipFromCode: string | null;
  shipFromAddress: AddressSnapshot | null;
  priceAmount: string | null;
  priceCurrencyCode: string | null;
  marketplaceSalesFeeUnitAmount: string | null;
  sellerNetUnitAmount: string | null;
  shippingAllowancePercentageBps: number;
  termsScheduleId: string | null;
  termsAgreementId: string | null;
  termsResolvedAt: string | null;
  feeQuoteFingerprint: string | null;
  feeLocks: readonly MarketplaceListingFeeLock[];
  quantityCap: number;
  /** The seller offers everything in stock, so stock added later raises the quantity cap. */
  followsStock: boolean;
  purchaseLimits: MarketplaceListingPurchaseLimits;
  evidenceRequirements: ListingEvidenceRequirementSnapshot | null;
  evidence: readonly MarketplaceListingPhoto[];
  status: ListingStatus;
  hasBeenPublished: boolean;
  pauseReason: ListingPauseReason | null;
  /** Kept while the typed quantity is used up. Null when the Listing was on sale until then. */
  pauseReasonBeforeSold: ListingPauseReasonBeforeSold | null;
  inventoryCapacityRecoveryBlock: InventoryCapacityRecoveryBlock | null;
  /** The latest Listing Enforcement Action, retained across republish and pause. */
  listingEnforcement: MarketplaceListingEnforcementData | null;
  /** Every applied removal source and its identity, replay-derived and JSON-native for snapshots. */
  appliedListingEnforcements: readonly AppliedListingEnforcement[];
}>;

export type AppliedListingEnforcement = Readonly<{
  sourceActionId: string;
  listingEnforcementActionId: ListingEnforcementActionId;
}>;

export const initialMarketplaceListingState: MarketplaceListingState = {
  publicationScope: "native",
  nativeVisibility: "enabled",
  nativeFeeState: "not-enrolled",
  acceptedTargetPrices: {},
  channelActivations: {},
  listingId: null,
  accountId: null,
  inventoryItemId: null,
  catalogItemId: null,
  productId: null,
  itemLanguageCode: null,
  itemTitle: null,
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  productMeasureSnapshot: null,
  gradedCard: null,
  storageLocationName: null,
  shipFromCode: null,
  shipFromAddress: null,
  priceAmount: null,
  priceCurrencyCode: null,
  marketplaceSalesFeeUnitAmount: null,
  sellerNetUnitAmount: null,
  shippingAllowancePercentageBps: 500,
  termsScheduleId: null,
  termsAgreementId: null,
  termsResolvedAt: null,
  feeQuoteFingerprint: null,
  feeLocks: [],
  quantityCap: 0,
  followsStock: false,
  purchaseLimits: {
    maxUnitsPerOrder: null,
    maxUnitsPerDay: null,
    maxUnitsPerCustomerAccount: null,
  },
  evidenceRequirements: null,
  evidence: [],
  status: "draft",
  hasBeenPublished: false,
  pauseReason: null,
  pauseReasonBeforeSold: null,
  inventoryCapacityRecoveryBlock: null,
  listingEnforcement: null,
  appliedListingEnforcements: [],
};

export type CreateListingCommand = Readonly<{
  type: "CreateListing";
  publicationScope?: "native" | "channel-only";
  listingId: ListingId;
  accountId: AccountId;
  inventoryItemId: string;
  catalogItemId: CatalogItemId;
  productId: ProductKey;
  itemLanguageCode?: string | null;
  itemTitle: string | null;
  itemSubtitle: string | null;
  selectedOptions: readonly { dimensionId: string; optionId: string }[];
  productSummary: string | null;
  productMeasureSnapshot?: ProductMeasureSnapshot | null;
  gradedCard?: MarketplaceGradedCardDetails | null;
  certificateNumberFormats?: readonly CertificateNumberFormat[];
  storageLocationName: string | null;
  shipFromCode: string | null;
  shipFromAddress: AddressSnapshot;
  priceAmount: string;
  priceCurrencyCode: string;
  feeLock: MarketplaceListingFeeLock | null;
  quantityCap: number;
  followsStock?: boolean;
  purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
  evidenceRequirements: ListingEvidenceRequirementSnapshot | null;
  evidence?: readonly MarketplaceListingPhotoDraft[] | null;
}>;

export type UpdateListingPriceCommand = Readonly<{
  type: "UpdateListingPrice";
  priceAmount: string;
  priceCurrencyCode: string;
  feeLocks: readonly MarketplaceListingFeeLock[];
  minimumChange?: Readonly<{ mode: "absolute"; amount: string }> | Readonly<{ mode: "percent"; percent: number }>;
  changeSource?: "repricing-engine";
}>;

export type UpdateListingQuantityCapCommand = Readonly<{
  type: "UpdateListingQuantityCap";
  quantityCap: number;
  /** Left out, the Listing keeps following stock or keeps its limit, as it was. */
  followsStock?: boolean;
  purchaseLimits?: Partial<MarketplaceListingPurchaseLimits> | null;
  addedUnitsFeeLock: MarketplaceListingFeeLock | null;
}>;

/**
 * An Order or a channel sale took units from the typed quantity. At zero the Listing goes off sale with the reason
 * `quantity-sold`.
 */
export type SellListingQuantityCommand = Readonly<{
  type: "SellListingQuantity";
  orderId: string;
  units: number;
  /** When a channel made the sale, which is before it arrives here. */
  soldAt?: string;
}>;
/** A cancelled Order gives its units back, with the fee terms they had. */
export type ReturnListingQuantityCommand = Readonly<{
  type: "ReturnListingQuantity";
  orderId: string;
  feeLocks: readonly MarketplaceListingFeeLock[];
}>;
/** A sold-out Listing's channel can be seen again, so its next units may go on sale. It stays sold out until then. */
export type EndChannelInboundDarkCommand = Readonly<{ type: "EndChannelInboundDark" }>;
export type UpdateListingPurchaseLimitsCommand = Readonly<{
  type: "UpdateListingPurchaseLimits";
  purchaseLimits: Partial<MarketplaceListingPurchaseLimits> | null;
}>;

export type AddListingPhotosCommand = Readonly<{
  type: "AddListingPhotos";
  photos: readonly MarketplaceListingPhotoDraft[];
}>;

/** Classify an existing active evidence entry into a configured slot/view kind. */
export type ClassifyListingPhotoCommand = Readonly<{
  type: "ClassifyListingPhoto";
  photoId: string;
  slotId: string | null;
  viewKind: string | null;
  altText?: string | null;
  capturedAt?: string | null;
}>;

/** Say in one change which needed view each of several photos shows: all of them, or none. */
export type ClassifyListingPhotosCommand = Readonly<{
  type: "ClassifyListingPhotos";
  views: readonly ListingPhotoView[];
}>;

/** Replace an active evidence entry with a freshly normalized asset; the prior entry is retained as `replaced`. */
export type ReplaceListingPhotoCommand = Readonly<{
  type: "ReplaceListingPhoto";
  replacedPhotoId: string;
  photo: MarketplaceListingPhotoDraft;
}>;

/** Remove an active evidence entry; retained as `removed` for commitment resolution. */
export type RemoveListingPhotoCommand = Readonly<{
  type: "RemoveListingPhoto";
  photoId: string;
}>;

/** Reorder the active evidence entries; `orderedPhotoIds` must be exactly the current active ids. */
export type ReorderListingPhotosCommand = Readonly<{
  type: "ReorderListingPhotos";
  orderedPhotoIds: readonly string[];
}>;

export type RefreshListingEvidenceRequirementsCommand = Readonly<{
  type: "RefreshListingEvidenceRequirements";
  evidenceRequirements: ListingEvidenceRequirementSnapshot;
}>;

export type PublishListingCommand = Readonly<{
  type: "PublishListing";
  readiness: ListingEvidenceReadinessResult;
  publishedAt: string;
  allowAlreadyActiveNoOp?: boolean;
}>;
export type PauseListingCommand = Readonly<{
  type: "PauseListing";
  reason?: ListingPauseReason;
  inventoryCapacityRecoveryBlock?: InventoryCapacityRecoveryBlock | null;
}>;
/** The dispatcher mints `listingEnforcementActionId` once; the report is the removal source. */
export type AutoUnlistListingCommand = Readonly<{
  type: "AutoUnlistListing";
  reportId: string;
  reportCount: number;
  threshold: number;
  autoUnlistedAt: string;
  listingEnforcementActionId: ListingEnforcementActionId;
}>;
/** Removal decided by one Reported Content action; its `recordedAt` is the removal time. */
export type OperatorUnlistListingCommand = Readonly<{
  type: "OperatorUnlistListing";
  reportedContentActionId: ReportedContentActionId;
  listingEnforcementActionId: ListingEnforcementActionId;
  recordedAt: string;
}>;
export type WithdrawListingCommand = Readonly<{ type: "WithdrawListing" }>;

export type AcceptListingTargetPriceCommand = Readonly<{
  type: "AcceptListingTargetPrice";
  pricingEvidenceHash?: string;
  acceptedTargetPrice: AcceptedListingTargetPriceV1;
  expectedTargetPriceRevision: number;
}>;
export type ActivateListingForChannelCommand = Readonly<{
  type: "ActivateListingForChannel";
  connectionId: string;
  expectedTargetPriceRevision: number;
  allocationRevision: number;
}>;
/** Fills the number on a graded Listing that was never published; the grading company and grade stay as created. */
export type SetListingCertificationNumberCommand = Readonly<{
  type: "SetListingCertificationNumber";
  certificationNumber: string;
  certificateNumberFormats: readonly CertificateNumberFormat[];
}>;

export type MarketplaceListingCommand =
  | CreateListingCommand
  | AcceptListingTargetPriceCommand
  | ActivateListingForChannelCommand
  | UpdateListingPriceCommand
  | UpdateListingQuantityCapCommand
  | SellListingQuantityCommand
  | ReturnListingQuantityCommand
  | EndChannelInboundDarkCommand
  | UpdateListingPurchaseLimitsCommand
  | SetListingCertificationNumberCommand
  | AddListingPhotosCommand
  | ClassifyListingPhotoCommand
  | ClassifyListingPhotosCommand
  | ReplaceListingPhotoCommand
  | RemoveListingPhotoCommand
  | ReorderListingPhotosCommand
  | RefreshListingEvidenceRequirementsCommand
  | PublishListingCommand
  | PauseListingCommand
  | AutoUnlistListingCommand
  | OperatorUnlistListingCommand
  | WithdrawListingCommand;

export const marketplaceListingCommandTypes = Object.keys({
  CreateListing: true,
  AcceptListingTargetPrice: true,
  ActivateListingForChannel: true,
  UpdateListingPrice: true,
  UpdateListingQuantityCap: true,
  SellListingQuantity: true,
  ReturnListingQuantity: true,
  EndChannelInboundDark: true,
  UpdateListingPurchaseLimits: true,
  SetListingCertificationNumber: true,
  AddListingPhotos: true,
  ClassifyListingPhoto: true,
  ClassifyListingPhotos: true,
  ReplaceListingPhoto: true,
  RemoveListingPhoto: true,
  ReorderListingPhotos: true,
  RefreshListingEvidenceRequirements: true,
  PublishListing: true,
  PauseListing: true,
  AutoUnlistListing: true,
  OperatorUnlistListing: true,
  WithdrawListing: true,
} satisfies Record<MarketplaceListingCommand["type"], true>) as MarketplaceListingCommand["type"][];

/** The seller's typed quantity is used up: nothing is left to offer, whatever number the cap still has. */
export function isListingQuantitySold(state: Pick<MarketplaceListingState, "pauseReason">): boolean {
  return state.pauseReason === "quantity-sold";
}

export function assertListingQuantityLeft(state: Pick<MarketplaceListingState, "pauseReason">): void {
  if (isListingQuantitySold(state))
    throw new MarketplaceListingDomainError("quantity-sold", "Every unit offered here has sold. Set a new quantity.");
}

/** Off sale because a channel's Orders can't be seen, or sold out and kept off sale for that once it has units again. */
export function isListingInboundDark(
  state: Pick<MarketplaceListingState, "pauseReason" | "pauseReasonBeforeSold">,
): boolean {
  return (isListingQuantitySold(state) ? state.pauseReasonBeforeSold : state.pauseReason) === "channel-inbound-dark";
}

/** Offered to buyers here or, while it waits for photos, on the seller's channels alone. */
export function isListingOffered(state: Readonly<{ status: string; pauseReason?: string | null }>): boolean {
  return state.status === "active" || (state.status === "paused" && state.pauseReason === "photos-missing");
}

/** Orders use up a typed quantity, and so do channel sales.
 * Stock alone limits a Listing that follows it. A channel-only one keeps its quantity, because its seller has no way
 * to set a new one.
 */
function countsOrders(state: MarketplaceListingState): boolean {
  return state.status !== "withdrawn" && !state.followsStock && state.publicationScope !== "channel-only";
}

function reasonKeptWhileSold(state: MarketplaceListingState): ListingPauseReasonBeforeSold | null {
  if (state.status !== "paused" || state.pauseReason === "inventory-capacity") return null;
  // A removed Listing has no reason of its own. It stays off sale until its seller publishes it.
  return state.pauseReason === null || state.pauseReason === "quantity-sold" ? "seller" : state.pauseReason;
}

/** The pause a Listing goes on with once it offers units again. A capacity pause ends by itself when they fit. */
function pausedAfterSold(state: MarketplaceListingState): ListingPausedEvent {
  return {
    type: "marketplace.listing.paused",
    data: { reason: state.pauseReasonBeforeSold ?? "inventory-capacity" },
  };
}

export function assertNativeListingCommand(state: MarketplaceListingState): void {
  assert(state.publicationScope !== "channel-only", "Native commands are not allowed for a channel-only Listing.");
}

/** A native Listing copies its Product's measure once, at creation, so one created without it can never publish. */
export function assertListingShippingMeasure(
  productMeasureSnapshot: ProductMeasureSnapshot | null | undefined,
): asserts productMeasureSnapshot is ProductMeasureSnapshot {
  if (!productMeasureSnapshot) {
    throw new MarketplaceListingDomainError(
      "shipping-measure-missing",
      "Listings require a resolved shipping measure before creation.",
    );
  }
}

export type ListingCreatedEvent = DomainEvent<
  "marketplace.listing.created",
  Readonly<{
    schemaVersion?: 2;
    publicationScope?: "native" | "channel-only";
    nativeVisibility?: "enabled" | "disabled";
    nativeFeeState?: "enrolled" | "not-enrolled";
    listingId: ListingId;
    accountId: AccountId;
    inventoryItemId: string;
    catalogItemId: CatalogItemId;
    productId: ProductKey;
    itemLanguageCode: string | null;
    itemTitle: string | null;
    itemSubtitle: string | null;
    selectedOptions: { dimensionId: string; optionId: string }[];
    productSummary: string | null;
    productMeasureSnapshot: ProductMeasureSnapshot | null;
    gradedCard: MarketplaceGradedCardDetails | null;
    storageLocationName: string | null;
    shipFromCode: string | null;
    shipFromAddress: AddressSnapshot;
    priceAmount: string;
    /** Missing only on historical amount-only events. */
    priceCurrencyCode?: string | null;
    marketplaceSalesFeeUnitAmount: string | null;
    sellerNetUnitAmount: string | null;
    shippingAllowancePercentageBps: number;
    termsScheduleId: string | null;
    termsAgreementId: string | null;
    termsResolvedAt: string | null;
    feeQuoteFingerprint: string | null;
    feeLocks: MarketplaceListingFeeLock[];
    changeSource?: "repricing-engine";
    quantityCap: number;
    /** Present only when the seller offers everything in stock. */
    followsStock?: true;
    purchaseLimits: MarketplaceListingPurchaseLimits;
    evidenceRequirements: ListingEvidenceRequirementSnapshot | null;
    evidence: MarketplaceListingPhoto[];
  }>
>;
export type ListingPriceUpdatedEvent = DomainEvent<
  "marketplace.listing.price-updated",
  Readonly<{
    priceAmount: string;
    /** Missing only on historical amount-only events. */
    priceCurrencyCode?: string | null;
    marketplaceSalesFeeUnitAmount: string;
    sellerNetUnitAmount: string;
    shippingAllowancePercentageBps: number;
    termsScheduleId: string | null;
    termsAgreementId: string | null;
    termsResolvedAt: string | null;
    feeQuoteFingerprint: string;
    feeLocks: MarketplaceListingFeeLock[];
  }>
>;
export type ListingQuantityCapUpdatedEvent = DomainEvent<
  "marketplace.listing.quantity-cap-updated",
  Readonly<{
    quantityCap: number;
    /** Present only when this update starts or stops following stock. */
    followsStock?: boolean;
    /** Present only when an Order, not the seller or stock, changed the cap. */
    quantityUse?: ListingQuantityUse;
    purchaseLimits: MarketplaceListingPurchaseLimits;
    marketplaceSalesFeeUnitAmount: string;
    sellerNetUnitAmount: string;
    shippingAllowancePercentageBps: number;
    termsScheduleId: string | null;
    termsAgreementId: string | null;
    termsResolvedAt: string | null;
    feeQuoteFingerprint: string;
    feeLocks: MarketplaceListingFeeLock[];
  }>
>;
export type ListingPurchaseLimitsUpdatedEvent = DomainEvent<
  "marketplace.listing.purchase-limits-updated",
  Readonly<{
    purchaseLimits: MarketplaceListingPurchaseLimits;
  }>
>;
export type ListingPhotosAddedEvent = DomainEvent<
  "marketplace.listing.photos-added",
  Readonly<{
    evidence: MarketplaceListingPhoto[];
  }>
>;
export type ListingPhotoClassifiedEvent = DomainEvent<
  "marketplace.listing.photo-classified",
  Readonly<{
    photoId: string;
    slotId: string | null;
    viewKind: string | null;
    altText: string | null;
    capturedAt: string | null;
  }>
>;
export type ListingPhotoReplacedEvent = DomainEvent<
  "marketplace.listing.photo-replaced",
  Readonly<{
    replacedPhotoId: string;
    photo: MarketplaceListingPhoto;
  }>
>;
export type ListingPhotoRemovedEvent = DomainEvent<
  "marketplace.listing.photo-removed",
  Readonly<{
    photoId: string;
  }>
>;
export type ListingPhotosReorderedEvent = DomainEvent<
  "marketplace.listing.photos-reordered",
  Readonly<{
    orderedPhotoIds: string[];
  }>
>;
export type ListingEvidenceRequirementsRefreshedEvent = DomainEvent<
  "marketplace.listing.evidence-requirements-refreshed",
  Readonly<{
    evidenceRequirements: ListingEvidenceRequirementSnapshot;
  }>
>;
export type ListingPublishedEvent = DomainEvent<
  "marketplace.listing.published",
  Readonly<{ listingId?: string; sellerAccountId?: AccountId; publishedAt?: string; csatOutcomeFact?: JsonObject }>
>;
export type ListingPausedEvent = DomainEvent<
  "marketplace.listing.paused",
  Readonly<{
    reason: ListingPauseReason;
    inventoryCapacityRecoveryBlock?: InventoryCapacityRecoveryBlock | null;
    /** Present only with `quantity-sold`, for a Listing that something else keeps off sale too. */
    reasonBeforeSold?: ListingPauseReasonBeforeSold;
    /** Present only when an Order used up the typed quantity. */
    quantityUse?: ListingQuantityUse;
  }>
>;
export type ListingAutoUnlistedEvent = DomainEvent<
  "marketplace.listing.auto-unlisted",
  MarketplaceListingAutoUnlistedPayload
>;
export type ListingOperatorUnlistedEvent = DomainEvent<
  "marketplace.listing.operator-unlisted",
  MarketplaceListingOperatorUnlistedPayload
>;
export type ListingWithdrawnEvent = DomainEvent<"marketplace.listing.withdrawn", Readonly<Record<string, never>>>;
export type ListingOfferCommitmentRecordedEvent = DomainEvent<
  "marketplace.listing.offer-commitment-recorded",
  Readonly<{
    offerId: string;
    quantity: number;
    evidenceSnapshotHash: string;
    committedAt: string;
  }>
>;

export type MarketplaceListingEvent =
  | ListingCreatedEvent
  | DomainEvent<
      "marketplace.listing.target-price-accepted",
      Readonly<{ schemaVersion: 1; acceptedTargetPrice: AcceptedListingTargetPriceV1 }>
    >
  | DomainEvent<
      "marketplace.listing.channel-activated",
      Readonly<{ schemaVersion: 1; connectionId: string; targetPriceRevision: number; allocationRevision: number }>
    >
  | ListingPriceUpdatedEvent
  | ListingQuantityCapUpdatedEvent
  | ListingPurchaseLimitsUpdatedEvent
  | DomainEvent<"marketplace.listing.certification-number-set", Readonly<{ certificationNumber: string }>>
  | ListingPhotosAddedEvent
  | ListingPhotoClassifiedEvent
  | ListingPhotoReplacedEvent
  | ListingPhotoRemovedEvent
  | ListingPhotosReorderedEvent
  | ListingEvidenceRequirementsRefreshedEvent
  | ListingPublishedEvent
  | ListingPausedEvent
  | ListingAutoUnlistedEvent
  | ListingOperatorUnlistedEvent
  | ListingWithdrawnEvent
  | ListingOfferCommitmentRecordedEvent;

/**
 * An Inventory draft's item: an earlier one its row only added to (`inventory-import-draft`), or one its own row made
 * (`inventory-new-item-draft`).
 */
export type InventoryDraftSource = "inventory-import-draft" | "inventory-new-item-draft";

export function decideMarketplaceListing(
  state: Readonly<MarketplaceListingState>,
  command: Readonly<MarketplaceListingCommand>,
  creationSource?: InventoryDraftSource,
): readonly MarketplaceListingEvent[] {
  if (
    state.publicationScope === "channel-only" &&
    ["PublishListing", "UpdateListingPrice", "UpdateListingQuantityCap", "UpdateListingPurchaseLimits"].includes(
      command.type,
    )
  ) {
    assertNativeListingCommand(state);
  }
  switch (command.type) {
    case "CreateListing": {
      assert(state.listingId === null, "Listing has already been created.");
      const quantityCap = ensureListingQuantity(command.quantityCap);
      const publicationScope = command.publicationScope ?? "native";
      assert(
        publicationScope === "native" || publicationScope === "channel-only",
        "Listing publication scope is invalid.",
      );
      const feeLock = command.feeLock === null ? null : normalizeMarketplaceListingFeeLock(command.feeLock);
      if (publicationScope === "native") {
        assertListingShippingMeasure(command.productMeasureSnapshot);
        assert(feeLock && feeLock.unitCount === quantityCap, "Creation-time fee lock must cover every listed unit.");
        assert(command.evidenceRequirements, "Native listing evidence requirements are unavailable.");
      } else {
        assert(feeLock === null, "Channel-only listings cannot enroll native fee terms.");
        assert(!command.followsStock, "Channel-only listings need a quantity.");
        assert(
          Intl.supportedValuesOf("currency").includes(normalizeListingPriceCurrencyCode(command.priceCurrencyCode)),
          "Channel-only reference currency must be an ISO-4217 currency.",
        );
        assert(
          command.evidenceRequirements === null,
          "Channel-only listings cannot carry native evidence requirements.",
        );
      }
      const event: ListingCreatedEvent = {
        type: "marketplace.listing.created",
        data: {
          ...(publicationScope === "channel-only"
            ? {
                schemaVersion: 2 as const,
                publicationScope,
                nativeVisibility: "disabled" as const,
                nativeFeeState: "not-enrolled" as const,
              }
            : {}),
          listingId: command.listingId,
          accountId: command.accountId,
          inventoryItemId: command.inventoryItemId.trim(),
          catalogItemId: command.catalogItemId.trim() as CatalogItemId,
          productId: command.productId,
          itemLanguageCode: command.itemLanguageCode?.trim() || null,
          itemTitle: command.itemTitle?.trim() ?? null,
          itemSubtitle: command.itemSubtitle?.trim() ?? null,
          selectedOptions: command.selectedOptions.map((selection) => ({
            dimensionId: selection.dimensionId.trim(),
            optionId: selection.optionId.trim(),
          })),
          productSummary: command.productSummary?.trim() ?? null,
          productMeasureSnapshot: command.productMeasureSnapshot ?? null,
          gradedCard: normalizeGradedCardDetails(
            command.gradedCard ?? null,
            command.certificateNumberFormats ?? [],
            publicationScope,
            creationSource,
          ),
          storageLocationName: command.storageLocationName?.trim() ?? null,
          shipFromCode: command.shipFromCode?.trim() ?? null,
          shipFromAddress: normalizeShipFromAddress(command.shipFromAddress),
          priceAmount: normalizeMoneyAmount(command.priceAmount),
          priceCurrencyCode: normalizeListingPriceCurrencyCode(command.priceCurrencyCode),
          ...(feeLock
            ? feeLockProjectionFields([feeLock])
            : {
                marketplaceSalesFeeUnitAmount: null,
                sellerNetUnitAmount: null,
                shippingAllowancePercentageBps: 0,
                termsScheduleId: null,
                termsAgreementId: null,
                termsResolvedAt: null,
                feeQuoteFingerprint: null,
                feeLocks: [],
              }),
          quantityCap,
          ...(command.followsStock ? { followsStock: true as const } : {}),
          purchaseLimits: normalizePurchaseLimits(command.purchaseLimits, quantityCap),
          evidenceRequirements: command.evidenceRequirements,
          evidence: assertSafeNewPhotoAltTexts(normalizeListingPhotos(command.evidence ?? [])),
        },
      };
      parseMarketplaceListingCreatedPayload(event.data);
      return [event];
    }
    case "AcceptListingTargetPrice": {
      assert(state.listingId !== null && state.status !== "withdrawn", "Listing cannot accept a target price.");
      assert(state.publicationScope === "channel-only", "Channel target acceptance requires a channel-only Listing.");
      const accepted = command.acceptedTargetPrice;
      assert(accepted.target.kind === "channel-connection", "Only channel target acceptance is enrolled.");
      assert(accepted.accountId === state.accountId && accepted.listingId === state.listingId, "Price owner mismatch.");
      const current = state.acceptedTargetPrices[listingPriceTargetKey(accepted.target)];
      assert(
        (current?.targetPriceRevision ?? 0) === command.expectedTargetPriceRevision,
        "Target price revision changed.",
      );
      assert(
        accepted.targetPriceRevision === command.expectedTargetPriceRevision + 1,
        "Target price revision must advance.",
      );
      const pair = normalizeAcceptedListingPrice(accepted.priceAmount, accepted.priceCurrencyCode);
      assert(
        pair.priceAmount === accepted.priceAmount && pair.priceCurrencyCode === accepted.priceCurrencyCode,
        "Complete normalized price pair is required.",
      );
      assert(
        accepted.connectionAuthority?.connectionId === accepted.target.connectionId,
        "Connection authority mismatch.",
      );
      assert(
        accepted.acceptedByUserId && accepted.sourceEventId && Number.isFinite(Date.parse(accepted.acceptedAt)),
        "Price provenance is incomplete.",
      );
      assert(
        accepted.decision.kind === "seller-reference" ||
          (typeof command.pricingEvidenceHash === "string" && /^[a-f0-9]{64}$/.test(command.pricingEvidenceHash)),
        "Pricing decision authority is unavailable.",
      );
      return [
        {
          type: "marketplace.listing.target-price-accepted",
          data: { schemaVersion: 1, acceptedTargetPrice: accepted },
        },
      ];
    }
    case "ActivateListingForChannel": {
      assert(
        state.listingId !== null && (state.status === "draft" || state.status === "active"),
        "Paused or withdrawn Listings cannot activate.",
      );
      assert(
        state.publicationScope === "channel-only" && state.pauseReason === null && !state.listingEnforcement,
        "Channel activation cannot clear a pause or enforcement.",
      );
      const accepted =
        state.acceptedTargetPrices[
          listingPriceTargetKey({ kind: "channel-connection", connectionId: command.connectionId })
        ];
      assert(
        accepted && accepted.targetPriceRevision === command.expectedTargetPriceRevision,
        "Current accepted target price is required.",
      );
      normalizeAcceptedListingPrice(accepted.priceAmount, accepted.priceCurrencyCode);
      assert(
        Number.isSafeInteger(command.allocationRevision) && command.allocationRevision > 0,
        "Positive allocation revision is required.",
      );
      return [
        {
          type: "marketplace.listing.channel-activated",
          data: {
            schemaVersion: 1,
            connectionId: command.connectionId,
            targetPriceRevision: command.expectedTargetPriceRevision,
            allocationRevision: command.allocationRevision,
          },
        },
      ];
    }
    case "UpdateListingPrice": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be updated.");
      const feeLocks = command.feeLocks.map(normalizeMarketplaceListingFeeLock);
      assertFeeLockTranchesPreserved(state.feeLocks, feeLocks);
      assert(totalFeeLockedUnits(feeLocks) === state.quantityCap, "Price edit fee locks must cover listed quantity.");
      const data = {
        priceAmount: normalizeMoneyAmount(command.priceAmount),
        priceCurrencyCode: normalizeListingPriceCurrencyCode(command.priceCurrencyCode),
        ...feeLockProjectionFields(feeLocks),
        ...(command.changeSource ? { changeSource: command.changeSource } : {}),
      };

      const currencyUnchanged = state.priceCurrencyCode === data.priceCurrencyCode;
      if (
        currencyUnchanged &&
        command.minimumChange &&
        isWithinMinimumListingPriceChange(state.priceAmount, data.priceAmount, command.minimumChange)
      ) {
        return [];
      }

      if (
        isMoneyAmountUnchanged(state.priceAmount, data.priceAmount) &&
        currencyUnchanged &&
        areFeeLockQuotesUnchanged(state.feeLocks, feeLocks)
      ) {
        return [];
      }

      return [{ type: "marketplace.listing.price-updated", data }];
    }
    case "UpdateListingQuantityCap": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be updated.");
      const quantityCap = ensureListingQuantity(command.quantityCap);
      const purchaseLimits = normalizePurchaseLimits(command.purchaseLimits ?? state.purchaseLimits, quantityCap);
      const soldOut = isListingQuantitySold(state);
      // Every unit of a used-up quantity is sold, so all the units offered now are new ones.
      const feeLocks = resizeMarketplaceListingFeeLocks(
        soldOut ? [] : state.feeLocks,
        quantityCap,
        command.addedUnitsFeeLock,
      );
      const followsStock = command.followsStock ?? state.followsStock;
      const data = {
        quantityCap,
        ...(followsStock === state.followsStock ? {} : { followsStock }),
        purchaseLimits,
        ...feeLockProjectionFields(feeLocks),
      };

      if (
        !soldOut &&
        state.quantityCap === quantityCap &&
        state.followsStock === followsStock &&
        isPurchaseLimitsUnchanged(state.purchaseLimits, purchaseLimits)
      ) {
        return [];
      }

      return [{ type: "marketplace.listing.quantity-cap-updated", data }, ...(soldOut ? [pausedAfterSold(state)] : [])];
    }
    case "SellListingQuantity": {
      assert(state.listingId !== null, "Listing must be created first.");
      const units = ensurePositiveInteger(command.units, "Sold units must be a positive whole number.");
      // A used-up quantity has nothing left to give.
      if (!countsOrders(state) || isListingQuantitySold(state)) return [];
      if (units >= state.quantityCap) {
        // The cap keeps its last number, because every stored cap is at least one.
        const reasonBeforeSold = reasonKeptWhileSold(state);
        return [
          {
            type: "marketplace.listing.paused",
            data: {
              reason: "quantity-sold",
              ...(reasonBeforeSold ? { reasonBeforeSold } : {}),
              quantityUse: {
                orderId: command.orderId,
                change: "sold",
                units: state.quantityCap,
                feeLocks: [...state.feeLocks],
              },
            },
          },
        ];
      }
      const { remaining, retired } = splitNewestFeeLockUnits(state.feeLocks, units);
      return [
        {
          type: "marketplace.listing.quantity-cap-updated",
          data: {
            quantityCap: state.quantityCap - units,
            // The seller's buyer limits stay as typed. One above what is left limits nothing.
            purchaseLimits: state.purchaseLimits,
            ...feeLockProjectionFields(remaining),
            quantityUse: { orderId: command.orderId, change: "sold", units, feeLocks: retired },
          },
        },
      ];
    }
    case "ReturnListingQuantity": {
      assert(state.listingId !== null, "Listing must be created first.");
      if (!countsOrders(state) || command.feeLocks.length === 0) return [];
      const returned = command.feeLocks.map(normalizeMarketplaceListingFeeLock);
      const soldOut = isListingQuantitySold(state);
      const feeLocks = appendFeeLockUnits(soldOut ? [] : state.feeLocks, returned);
      return [
        {
          type: "marketplace.listing.quantity-cap-updated",
          data: {
            quantityCap: totalFeeLockedUnits(feeLocks),
            purchaseLimits: state.purchaseLimits,
            ...feeLockProjectionFields(feeLocks),
            quantityUse: { orderId: command.orderId, change: "returned", units: totalFeeLockedUnits(returned) },
          },
        },
        ...(soldOut ? [pausedAfterSold(state)] : []),
      ];
    }
    case "EndChannelInboundDark":
      return isListingQuantitySold(state) && isListingInboundDark(state)
        ? [{ type: "marketplace.listing.paused", data: { reason: "quantity-sold" } }]
        : [];
    case "UpdateListingPurchaseLimits": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be updated.");
      const purchaseLimits = normalizePurchaseLimits(command.purchaseLimits, state.quantityCap);

      if (isPurchaseLimitsUnchanged(state.purchaseLimits, purchaseLimits)) {
        return [];
      }

      return [{ type: "marketplace.listing.purchase-limits-updated", data: { purchaseLimits } }];
    }
    case "SetListingCertificationNumber": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be updated.");
      assert(state.gradedCard, "Only graded Listings can have a certification number.");
      assert(!state.hasBeenPublished && !Object.keys(state.channelActivations).length, "Listing already published.");
      const certificationNumber = normalizeCertificationNumber(
        { ...state.gradedCard, certificationNumber: command.certificationNumber },
        command.certificateNumberFormats,
      );
      // The seller types this number, so its length is bounded here. A number Inventory recorded is taken as
      // recorded when a Listing is created. Anything over 128 code units is over 64 characters.
      if (certificationNumber.length > 128 || Array.from(certificationNumber).length > 64)
        throw new MarketplaceListingDomainError(
          "certification-number-invalid",
          "Certification numbers must be 64 characters or fewer.",
        );
      return [{ type: "marketplace.listing.certification-number-set", data: { certificationNumber } }];
    }
    case "AddListingPhotos":
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be updated.");
      return [
        {
          type: "marketplace.listing.photos-added",
          data: {
            evidence: mergeListingPhotos(
              state.evidence,
              assertSafeNewPhotoAltTexts(normalizeListingPhotos(command.photos)),
            ),
          },
        },
      ];
    case "ClassifyListingPhoto": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be reclassified.");
      const target = state.evidence.find((photo) => photo.photoId === command.photoId && photo.status === "active");
      assert(target, "Listing evidence entry was not found.");
      const slotId = normalizeSlotToken(command.slotId, "Listing evidence slot");
      const viewKind = normalizeSlotToken(command.viewKind, "Listing evidence view kind");
      const altText = command.altText === undefined ? target.altText : normalizeOptionalText(command.altText);
      assertSafeAuthoredText("listing-evidence-alt-text", altText, target.altText);
      return [
        {
          type: "marketplace.listing.photo-classified",
          data: {
            photoId: target.photoId,
            slotId,
            viewKind,
            altText,
            capturedAt: command.capturedAt === undefined ? target.capturedAt : normalizeCaptureTime(command.capturedAt),
          },
        },
      ];
    }
    case "ClassifyListingPhotos":
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be reclassified.");
      return changedPhotoViews(activeListingPhotos(state.evidence), command.views).flatMap((view) =>
        decideMarketplaceListing(state, { type: "ClassifyListingPhoto", ...view }),
      );
    case "ReplaceListingPhoto": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot have evidence replaced.");
      const target = state.evidence.find(
        (photo) => photo.photoId === command.replacedPhotoId && photo.status === "active",
      );
      assert(target, "Listing evidence entry was not found.");
      const [replacement] = normalizeListingPhotos([
        {
          ...command.photo,
          status: "active",
          replacesPhotoId: target.photoId,
          slotId: command.photo.slotId ?? target.slotId,
          viewKind: command.photo.viewKind ?? target.viewKind,
          sortOrder: command.photo.sortOrder ?? target.sortOrder,
        },
      ]);
      assert(replacement, "Replacement listing evidence entry is required.");
      assertSafeAuthoredText("listing-evidence-alt-text", replacement.altText, target.altText);
      assert(replacement.photoId !== target.photoId, "Replacement listing evidence must use a new evidence id.");
      assert(
        !state.evidence.some((photo) => photo.photoId === replacement.photoId),
        "Replacement listing evidence id is already in use.",
      );
      return [
        {
          type: "marketplace.listing.photo-replaced",
          data: { replacedPhotoId: target.photoId, photo: replacement },
        },
      ];
    }
    case "RemoveListingPhoto": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot have evidence removed.");
      const target = state.evidence.find((photo) => photo.photoId === command.photoId && photo.status === "active");
      assert(target, "Listing evidence entry was not found.");
      return [{ type: "marketplace.listing.photo-removed", data: { photoId: target.photoId } }];
    }
    case "ReorderListingPhotos": {
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot have evidence reordered.");
      const activeIds = activeListingPhotos(state.evidence).map((photo) => photo.photoId);
      const requested = command.orderedPhotoIds.map((id) => normalizeRequiredText(id, "Evidence id is required."));
      assert(requested.length === new Set(requested).size, "Reorder must not repeat an evidence id.");
      assert(
        requested.length === activeIds.length && activeIds.every((id) => requested.includes(id)),
        "Reorder must list exactly the current active evidence ids.",
      );
      return [{ type: "marketplace.listing.photos-reordered", data: { orderedPhotoIds: requested } }];
    }
    case "RefreshListingEvidenceRequirements":
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot refresh evidence requirements.");
      return [
        {
          type: "marketplace.listing.evidence-requirements-refreshed",
          data: { evidenceRequirements: command.evidenceRequirements },
        },
      ];
    case "PublishListing":
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Withdrawn listings cannot be published.");
      if (state.status === "active" && command.allowAlreadyActiveNoOp) {
        return [];
      }
      assert(state.status !== "active", "Listing is already active.");
      assertListingQuantityLeft(state);
      assertListingCertificationNumberForPublication(state);
      assert(
        state.priceAmount !== null && state.priceCurrencyCode !== null,
        "Listing price is incomplete. Supply an amount and currency before publication.",
      );
      assert(state.productMeasureSnapshot, "Listings require a resolved shipping measure before publication.");
      assert(state.evidenceRequirements, "Listing evidence requirements are unavailable.");
      assert(
        command.readiness.requirementHash === state.evidenceRequirements.requirementHash,
        "Listing evidence requirements changed. Refresh readiness before publication.",
      );
      assert(command.readiness.ready, "Listing evidence requirements are not met.");
      return [
        {
          type: "marketplace.listing.published",
          data: { listingId: state.listingId!, sellerAccountId: state.accountId!, publishedAt: command.publishedAt },
        },
      ];
    case "PauseListing": {
      assert(state.listingId !== null, "Listing must be created first.");
      const requestedReason = command.reason ?? "seller";
      const block = requestedReason === "inventory-capacity" ? (command.inventoryCapacityRecoveryBlock ?? null) : null;
      const data = { reason: requestedReason, ...(block === null ? {} : { inventoryCapacityRecoveryBlock: block }) };
      if (isListingQuantitySold(state)) {
        // It stays sold out. The new reason is kept for when it offers units again.
        if (requestedReason === "inventory-capacity" || requestedReason === "quantity-sold") return [];
        return state.pauseReasonBeforeSold === requestedReason
          ? []
          : [
              {
                type: "marketplace.listing.paused",
                data: { reason: "quantity-sold", reasonBeforeSold: requestedReason },
              },
            ];
      }
      if (state.status === "paused") {
        // Capacity owns only pauses it created from an offered Listing, never seller or clamp intent.
        if (
          requestedReason === "inventory-capacity" &&
          state.pauseReason !== "inventory-capacity" &&
          !isListingOffered(state)
        )
          return [];
        return state.pauseReason === requestedReason && state.inventoryCapacityRecoveryBlock === block
          ? []
          : [{ type: "marketplace.listing.paused", data }];
      }
      assert(state.status === "active", "Only active listings can be paused.");
      return [{ type: "marketplace.listing.paused", data }];
    }
    case "AutoUnlistListing": {
      const listingEnforcement = decideListingRemoval(state, {
        listingEnforcementActionId: command.listingEnforcementActionId,
        source: "automatic-report-threshold",
        sourceActionId: command.reportId,
        occurredAt: command.autoUnlistedAt,
      });
      if (!listingEnforcement) {
        return [];
      }
      assert(Number.isInteger(command.reportCount) && command.reportCount > 0, "Report count must be positive.");
      assert(Number.isInteger(command.threshold) && command.threshold > 0, "Report threshold must be positive.");
      assert(command.reportCount >= command.threshold, "Report threshold has not been reached.");
      const data = rejectInvalidListingEnforcement(() =>
        parseMarketplaceListingAutoUnlistedPayload({
          reportId: command.reportId,
          reportCount: command.reportCount,
          threshold: command.threshold,
          autoUnlistedAt: command.autoUnlistedAt,
          listingEnforcement,
        }),
      );
      return [{ type: "marketplace.listing.auto-unlisted", data }];
    }
    case "OperatorUnlistListing": {
      const listingEnforcement = decideListingRemoval(state, {
        listingEnforcementActionId: command.listingEnforcementActionId,
        source: "operator-unlist",
        sourceActionId: command.reportedContentActionId,
        occurredAt: command.recordedAt,
      });
      if (!listingEnforcement) {
        return [];
      }
      const data = rejectInvalidListingEnforcement(() =>
        parseMarketplaceListingOperatorUnlistedPayload({ listingEnforcement }),
      );
      return [{ type: "marketplace.listing.operator-unlisted", data }];
    }
    case "WithdrawListing":
      assert(state.listingId !== null, "Listing must be created first.");
      assert(state.status !== "withdrawn", "Listing has already been withdrawn.");
      return [{ type: "marketplace.listing.withdrawn", data: {} }];
    default:
      return assertNever(command);
  }
}

export const evolveMarketplaceListing: AggregateEvolver<MarketplaceListingState, MarketplaceListingEvent> = (
  state,
  event,
) => {
  switch (event.type) {
    case "marketplace.listing.created":
      parseMarketplaceListingCreatedPayload(event.data);
      return {
        publicationScope: event.data.publicationScope ?? "native",
        nativeVisibility: event.data.nativeVisibility ?? "enabled",
        nativeFeeState: event.data.nativeFeeState ?? "enrolled",
        acceptedTargetPrices: {},
        channelActivations: {},
        listingId: event.data.listingId,
        accountId: event.data.accountId,
        inventoryItemId: event.data.inventoryItemId,
        catalogItemId: event.data.catalogItemId,
        productId: event.data.productId,
        itemLanguageCode: event.data.itemLanguageCode,
        itemTitle: event.data.itemTitle,
        itemSubtitle: event.data.itemSubtitle,
        selectedOptions: event.data.selectedOptions,
        productSummary: event.data.productSummary,
        productMeasureSnapshot: event.data.productMeasureSnapshot ?? null,
        gradedCard: event.data.gradedCard,
        storageLocationName: event.data.storageLocationName,
        shipFromCode: event.data.shipFromCode,
        shipFromAddress: event.data.shipFromAddress,
        priceAmount: event.data.priceAmount,
        priceCurrencyCode: event.data.priceCurrencyCode ?? null,
        marketplaceSalesFeeUnitAmount: event.data.marketplaceSalesFeeUnitAmount,
        sellerNetUnitAmount: event.data.sellerNetUnitAmount,
        shippingAllowancePercentageBps: event.data.shippingAllowancePercentageBps,
        termsScheduleId: event.data.termsScheduleId,
        termsAgreementId: event.data.termsAgreementId,
        termsResolvedAt: event.data.termsResolvedAt,
        feeQuoteFingerprint: event.data.feeQuoteFingerprint,
        feeLocks: event.data.feeLocks,
        quantityCap: event.data.quantityCap,
        followsStock: event.data.followsStock ?? false,
        purchaseLimits: event.data.purchaseLimits ?? initialMarketplaceListingState.purchaseLimits,
        evidenceRequirements: event.data.evidenceRequirements ?? null,
        evidence: hydrateStoredListingPhotos(event.data.evidence),
        status: "draft",
        hasBeenPublished: false,
        pauseReason: null,
        pauseReasonBeforeSold: null,
        inventoryCapacityRecoveryBlock: null,
        listingEnforcement: null,
        appliedListingEnforcements: [],
      };
    case "marketplace.listing.target-price-accepted":
      return {
        ...state,
        acceptedTargetPrices: {
          ...state.acceptedTargetPrices,
          [listingPriceTargetKey(event.data.acceptedTargetPrice.target)]: event.data.acceptedTargetPrice,
        },
      };
    case "marketplace.listing.channel-activated":
      return {
        ...state,
        status: "active",
        channelActivations: {
          ...state.channelActivations,
          [event.data.connectionId]: {
            revision: event.data.targetPriceRevision,
            allocationRevision: event.data.allocationRevision,
          },
        },
      };
    case "marketplace.listing.price-updated":
      return {
        ...state,
        priceAmount: event.data.priceAmount,
        priceCurrencyCode: event.data.priceCurrencyCode ?? null,
        marketplaceSalesFeeUnitAmount: event.data.marketplaceSalesFeeUnitAmount,
        sellerNetUnitAmount: event.data.sellerNetUnitAmount,
        shippingAllowancePercentageBps: event.data.shippingAllowancePercentageBps,
        termsScheduleId: event.data.termsScheduleId,
        termsAgreementId: event.data.termsAgreementId,
        termsResolvedAt: event.data.termsResolvedAt,
        feeQuoteFingerprint: event.data.feeQuoteFingerprint,
        feeLocks: event.data.feeLocks,
      };
    case "marketplace.listing.purchase-limits-updated":
      return {
        ...state,
        purchaseLimits: event.data.purchaseLimits,
      };
    case "marketplace.listing.certification-number-set":
      return state.gradedCard
        ? { ...state, gradedCard: { ...state.gradedCard, certificationNumber: event.data.certificationNumber } }
        : state;
    case "marketplace.listing.photos-added":
      return {
        ...state,
        evidence: hydrateStoredListingPhotos(event.data.evidence),
      };
    case "marketplace.listing.photo-classified":
      return {
        ...state,
        evidence: state.evidence.map((photo) =>
          photo.photoId === event.data.photoId
            ? {
                ...photo,
                slotId: event.data.slotId,
                viewKind: event.data.viewKind,
                altText: event.data.altText,
                capturedAt: event.data.capturedAt,
              }
            : photo,
        ),
      };
    case "marketplace.listing.photo-replaced":
      return {
        ...state,
        evidence: [
          ...state.evidence.map((photo) =>
            photo.photoId === event.data.replacedPhotoId ? { ...photo, status: "replaced" as const } : photo,
          ),
          hydrateStoredListingPhoto(event.data.photo),
        ],
      };
    case "marketplace.listing.photo-removed":
      return {
        ...state,
        evidence: state.evidence.map((photo) =>
          photo.photoId === event.data.photoId ? { ...photo, status: "removed" as const } : photo,
        ),
      };
    case "marketplace.listing.photos-reordered": {
      const orderIndex = new Map(event.data.orderedPhotoIds.map((id, index) => [id, index]));
      return {
        ...state,
        evidence: state.evidence.map((photo) =>
          orderIndex.has(photo.photoId) ? { ...photo, sortOrder: orderIndex.get(photo.photoId)! } : photo,
        ),
      };
    }
    case "marketplace.listing.evidence-requirements-refreshed":
      return {
        ...state,
        evidenceRequirements: event.data.evidenceRequirements,
      };
    case "marketplace.listing.quantity-cap-updated":
      return {
        ...state,
        quantityCap: event.data.quantityCap,
        followsStock: event.data.followsStock ?? state.followsStock,
        purchaseLimits: event.data.purchaseLimits ?? state.purchaseLimits,
        marketplaceSalesFeeUnitAmount: event.data.marketplaceSalesFeeUnitAmount,
        sellerNetUnitAmount: event.data.sellerNetUnitAmount,
        shippingAllowancePercentageBps: event.data.shippingAllowancePercentageBps,
        termsScheduleId: event.data.termsScheduleId,
        termsAgreementId: event.data.termsAgreementId,
        termsResolvedAt: event.data.termsResolvedAt,
        feeQuoteFingerprint: event.data.feeQuoteFingerprint,
        feeLocks: event.data.feeLocks,
      };
    case "marketplace.listing.published":
      return {
        ...state,
        status: "active",
        hasBeenPublished: true,
        pauseReason: null,
        pauseReasonBeforeSold: null,
        inventoryCapacityRecoveryBlock: null,
      };
    case "marketplace.listing.paused":
      return {
        ...state,
        status: "paused",
        pauseReason: event.data.reason ?? "seller",
        pauseReasonBeforeSold: event.data.reasonBeforeSold ?? null,
        inventoryCapacityRecoveryBlock:
          event.data.reason === "inventory-capacity" ? (event.data.inventoryCapacityRecoveryBlock ?? null) : null,
      };
    case "marketplace.listing.auto-unlisted": {
      const data = parseMarketplaceListingAutoUnlistedPayload(event.data);
      return "listingEnforcement" in data
        ? applyListingEnforcement(state, data.listingEnforcement)
        : {
            ...state,
            status: "paused",
            pauseReason: null,
            pauseReasonBeforeSold: null,
            inventoryCapacityRecoveryBlock: null,
          };
    }
    case "marketplace.listing.operator-unlisted":
      return applyListingEnforcement(
        state,
        parseMarketplaceListingOperatorUnlistedPayload(event.data).listingEnforcement,
      );
    case "marketplace.listing.withdrawn":
      return {
        ...state,
        status: "withdrawn",
        pauseReason: null,
        pauseReasonBeforeSold: null,
        inventoryCapacityRecoveryBlock: null,
      };
    case "marketplace.listing.offer-commitment-recorded":
      return state;
    default:
      return assertNever(event);
  }
};

/**
 * Shared removal preconditions in decided order: a created, owned listing and a valid
 * identity; then source deduplication before status, so a redelivered source is inert
 * even after republish; then identity reuse; then only active listings are removed.
 * Returns the owner-attributed record to append, or null for a no-op.
 */
function decideListingRemoval(
  state: MarketplaceListingState,
  input: Readonly<{
    listingEnforcementActionId: string;
    source: MarketplaceListingEnforcementData["source"];
    sourceActionId: string;
    occurredAt: string;
  }>,
): MarketplaceListingEnforcementData | null {
  assert(state.listingId !== null, "Listing must be created first.");
  assert(state.accountId !== null, "Listing removal requires a listing owner.");
  const listingEnforcement = rejectInvalidListingEnforcement(() =>
    parseMarketplaceListingEnforcementData({ version: 1, ...input, accountId: state.accountId }),
  );
  if (state.appliedListingEnforcements.some(({ sourceActionId }) => sourceActionId === input.sourceActionId)) {
    return null;
  }
  assert(
    !state.appliedListingEnforcements.some(
      ({ listingEnforcementActionId }) => listingEnforcementActionId === input.listingEnforcementActionId,
    ),
    "Listing enforcement action id has already been used.",
  );
  return state.status === "active" ? listingEnforcement : null;
}

/** Replays one identity-bearing removal, failing on any history the decider could not have produced. */
function applyListingEnforcement(
  state: MarketplaceListingState,
  listingEnforcement: MarketplaceListingEnforcementData,
): MarketplaceListingState {
  assert(
    state.listingId !== null && state.status === "active",
    "Stored listing removal is invalid for the current status.",
  );
  assert(listingEnforcement.accountId === state.accountId, "Stored listing removal owner does not match the listing.");
  assert(
    !state.appliedListingEnforcements.some(
      ({ sourceActionId, listingEnforcementActionId }) =>
        sourceActionId === listingEnforcement.sourceActionId ||
        listingEnforcementActionId === listingEnforcement.listingEnforcementActionId,
    ),
    "Stored listing removal repeats an applied source or identity.",
  );
  return {
    ...state,
    status: "paused",
    pauseReason: null,
    pauseReasonBeforeSold: null,
    inventoryCapacityRecoveryBlock: null,
    listingEnforcement,
    appliedListingEnforcements: [
      ...state.appliedListingEnforcements,
      {
        sourceActionId: listingEnforcement.sourceActionId,
        listingEnforcementActionId: listingEnforcement.listingEnforcementActionId,
      },
    ],
  };
}

function rejectInvalidListingEnforcement<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new MarketplaceListingDomainError("command-rejected", error instanceof Error ? error.message : String(error));
  }
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

function normalizeRequiredText(value: string, message: string): string {
  const normalized = value.trim();
  assert(normalized.length > 0, message);
  return normalized;
}

function normalizePurchaseLimitValue(
  value: number | null | undefined,
  fieldName: string,
  quantityCap: number,
): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  assert(Number.isInteger(value) && value > 0, `${fieldName} must be a positive whole number.`);
  assert(value <= quantityCap, `${fieldName} cannot exceed the listing quantity cap.`);
  return value;
}

export function normalizePurchaseLimits(
  limits: Partial<MarketplaceListingPurchaseLimits> | null | undefined,
  quantityCapInput: number,
): MarketplaceListingPurchaseLimits {
  const quantityCap = ensurePositiveInteger(quantityCapInput, "Listing quantity cap must be a positive whole number.");
  const normalized = {
    maxUnitsPerOrder: normalizePurchaseLimitValue(limits?.maxUnitsPerOrder, "Maximum units per order", quantityCap),
    maxUnitsPerDay: normalizePurchaseLimitValue(limits?.maxUnitsPerDay, "Maximum units per day", quantityCap),
    maxUnitsPerCustomerAccount: normalizePurchaseLimitValue(
      limits?.maxUnitsPerCustomerAccount,
      "Maximum units per customer account",
      quantityCap,
    ),
  };

  if (normalized.maxUnitsPerOrder !== null && normalized.maxUnitsPerDay !== null) {
    assert(
      normalized.maxUnitsPerOrder <= normalized.maxUnitsPerDay,
      "Maximum units per order cannot exceed maximum units per day.",
    );
  }

  if (normalized.maxUnitsPerDay !== null && normalized.maxUnitsPerCustomerAccount !== null) {
    assert(
      normalized.maxUnitsPerDay <= normalized.maxUnitsPerCustomerAccount,
      "Maximum units per day cannot exceed maximum units per customer account.",
    );
  }

  if (normalized.maxUnitsPerOrder !== null && normalized.maxUnitsPerCustomerAccount !== null) {
    assert(
      normalized.maxUnitsPerOrder <= normalized.maxUnitsPerCustomerAccount,
      "Maximum units per order cannot exceed maximum units per customer account.",
    );
  }

  return normalized;
}

const LISTING_PHOTO_SLOT_TOKEN_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

/**
 * Validates a configured evidence slot/view-kind token. Slots are opaque
 * configured identifiers: the Listing aggregate never interprets
 * their business meaning, it only enforces that classified entries carry a
 * well-formed token so coverage can match them to policy-resolved slots.
 */
function normalizeSlotToken(value: string | null | undefined, fieldName: string): string | null {
  const normalized = value?.trim() ?? "";
  if (normalized.length === 0) {
    return null;
  }
  assert(LISTING_PHOTO_SLOT_TOKEN_PATTERN.test(normalized), `${fieldName} has an invalid format.`);
  return normalized;
}

function normalizeListingPhotoStatus(value: MarketplaceListingPhotoStatus | undefined): MarketplaceListingPhotoStatus {
  if (value === undefined) {
    return "active";
  }
  assert(value === "active" || value === "replaced" || value === "removed", "Listing evidence status is invalid.");
  return value;
}

function normalizeCaptureTime(value: string | null | undefined): string | null {
  const capturedAt = normalizeOptionalText(value);
  assert(
    capturedAt === null || isPhotoCaptureTime(capturedAt),
    "A photo's capture time must be a UTC date and time, such as 2026-12-30T18:00:00Z.",
  );
  return capturedAt;
}

function normalizeListingPhotos(photos: readonly MarketplaceListingPhotoDraft[]): MarketplaceListingPhoto[] {
  return photos.map((photo, index) => {
    const photoId = normalizeRequiredText(photo.photoId, "Listing photo id is required.");
    const uploadedAt = normalizeRequiredText(photo.uploadedAt, "Listing photo upload timestamp is required.");
    assert(
      Number.isInteger(photo.sortOrder) && photo.sortOrder >= 0,
      "Listing photo sort order must be zero or greater.",
    );
    const assetSet = normalizeListingPhotoAssetSet(photo.assetSet);

    return {
      photoId,
      originalFilename: normalizeOptionalText(photo.originalFilename),
      altText: normalizeOptionalText(photo.altText),
      slotId: normalizeSlotToken(photo.slotId, "Listing evidence slot"),
      viewKind: normalizeSlotToken(photo.viewKind, "Listing evidence view kind"),
      status: normalizeListingPhotoStatus(photo.status),
      sortOrder: photo.sortOrder ?? index,
      capturedAt: normalizeCaptureTime(photo.capturedAt),
      uploadedAt,
      assetRevision: normalizeOptionalText(photo.assetRevision) ?? listingPhotoAssetRevision(assetSet.sourceHash),
      replacesPhotoId: normalizeOptionalText(photo.replacesPhotoId),
      assetSet,
    };
  });
}

/** Every description on newly uploaded evidence is new public text and must pass the safeguard. */
function assertSafeNewPhotoAltTexts(photos: MarketplaceListingPhoto[]): MarketplaceListingPhoto[] {
  for (const photo of photos) {
    assertSafeAuthoredText("listing-evidence-alt-text", photo.altText);
  }
  return photos;
}

/**
 * Replay-safe defaulting for a single stored/legacy evidence entry. Legacy
 * untyped photos lack the typed fields; this is the
 * explicit migration/reclassification behavior — they become `active`,
 * unclassified evidence with a hash-derived asset revision. Unlike
 * `normalizeListingPhotos` this never throws, so historical events always
 * replay.
 */
export function hydrateStoredListingPhoto(photo: MarketplaceListingPhotoDraft): MarketplaceListingPhoto {
  return {
    photoId: photo.photoId,
    originalFilename: photo.originalFilename ?? null,
    altText: photo.altText ?? null,
    slotId: photo.slotId ?? null,
    viewKind: photo.viewKind ?? null,
    status: photo.status ?? "active",
    sortOrder: photo.sortOrder,
    capturedAt: photo.capturedAt ?? null,
    uploadedAt: photo.uploadedAt,
    assetRevision: photo.assetRevision ?? listingPhotoAssetRevision(photo.assetSet.sourceHash),
    replacesPhotoId: photo.replacesPhotoId ?? null,
    assetSet: photo.assetSet,
  };
}

function hydrateStoredListingPhotos(
  photos: readonly MarketplaceListingPhotoDraft[] | null | undefined,
): MarketplaceListingPhoto[] {
  return (photos ?? []).map(hydrateStoredListingPhoto);
}

function mergeListingPhotos(
  existing: readonly MarketplaceListingPhoto[],
  next: readonly MarketplaceListingPhoto[],
): MarketplaceListingPhoto[] {
  const byKey = new Map(existing.map((photo) => [photo.photoId, photo]));
  for (const photo of next) {
    byKey.set(photo.photoId, photo);
  }

  return [...byKey.values()].sort((left, right) =>
    left.sortOrder === right.sortOrder ? left.photoId.localeCompare(right.photoId) : left.sortOrder - right.sortOrder,
  );
}

function normalizeListingPhotoAssetSet(assetSet: MarketplaceListingPhoto["assetSet"]): MarketplaceListingPhotoAssetSet {
  assert(assetSet.kind === "listing-photo", "Listing photo asset set kind is invalid.");
  const sourceHash = normalizeRequiredText(assetSet.sourceHash, "Listing photo source hash is required.");

  return {
    kind: "listing-photo",
    sourceHash,
    source: normalizeListingPhotoAssetVariant(assetSet.source),
    variants: assetSet.variants.map(normalizeListingPhotoAssetVariant),
  };
}

function normalizeListingPhotoAssetVariant(
  variant: MarketplaceListingPhotoAssetVariant,
): MarketplaceListingPhotoAssetVariant {
  assert(
    ["source", "thumbnail", "search-card", "catalog-detail"].includes(variant.role),
    "Listing photo asset role is invalid.",
  );
  assert(variant.mediaType === "image/webp", "Listing photo assets must be stored as WebP.");
  assert(Number.isInteger(variant.width) && variant.width > 0, "Listing photo width is required.");
  assert(Number.isInteger(variant.height) && variant.height > 0, "Listing photo height is required.");
  assert(Number.isInteger(variant.byteSize) && variant.byteSize > 0, "Listing photo byte size is required.");
  assert(
    variant.density === null || variant.density === 1 || variant.density === 2,
    "Listing photo density is invalid.",
  );

  return {
    role: variant.role,
    width: variant.width,
    height: variant.height,
    density: variant.density,
    mediaType: "image/webp",
    storageKey: normalizeRequiredText(variant.storageKey, "Listing photo storage key is required."),
    publicUrl: normalizeRequiredText(variant.publicUrl, "Listing photo public URL is required."),
    byteSize: variant.byteSize,
    generatedAt: normalizeRequiredText(variant.generatedAt, "Listing photo generation timestamp is required."),
  };
}

export function assertListingCertificationNumberForPublication(state: MarketplaceListingState) {
  if (state.gradedCard && !state.gradedCard.certificationNumber) {
    throw new MarketplaceListingDomainError(
      "certification-number-required",
      "Add a certification number before publishing this Listing.",
    );
  }
}

function normalizeCertificationNumber(
  details: MarketplaceGradedCardDetails,
  certificateNumberFormats: readonly CertificateNumberFormat[],
): string {
  const code = "certification-number-invalid";
  const entered = details.certificationNumber ?? "";
  const certificationNumber = entered.replaceAll(/\s+/g, "");
  if (!certificationNumber)
    throw new MarketplaceListingDomainError(code, "Graded cards require a certification number.");
  // With no matched format any text is accepted, so refuse what the event store cannot hold. The surrogate
  // check reads the text as entered: dropping whitespace first could join two halves into a pair.
  if (/\p{Cs}/u.test(entered) || /\p{Cc}/u.test(certificationNumber))
    throw new MarketplaceListingDomainError(code, "Certification numbers cannot contain control characters.");
  for (const { minimumDigits, maximumDigits } of certificateNumberFormats) {
    if (
      !/^\d+$/.test(certificationNumber) ||
      certificationNumber.length < minimumDigits ||
      certificationNumber.length > maximumDigits
    ) {
      throw new MarketplaceListingDomainError(
        code,
        `${details.gradingCompany} certification numbers must use ${minimumDigits} to ${maximumDigits} digits.`,
      );
    }
  }
  return certificationNumber;
}

/**
 * `gradingCompany` and `grade` are Inventory's display copies and pass through as given. The certification number
 * must hold every Certificate Number Format the Listing Evidence Policy matched for the Listing. Stock may be kept
 * without one, so a native draft is created without it too. An Inventory draft takes the number its supply holds only
 * when its own row made that item, and only when the number holds the formats: added stock may be another card, and a
 * draft is worth keeping without its number. None of these can be published until the seller sets it. A channel-only
 * Listing always needs it.
 */
function normalizeGradedCardDetails(
  details: MarketplaceGradedCardDetails | null,
  certificateNumberFormats: readonly CertificateNumberFormat[],
  publicationScope: "native" | "channel-only",
  creationSource: InventoryDraftSource | undefined,
): MarketplaceGradedCardDetails | null {
  if (!details) return null;

  const withoutNumber =
    creationSource === "inventory-import-draft" ||
    (publicationScope === "native" && !details.certificationNumber?.trim());
  let certificationNumber: string | null = null;
  if (!withoutNumber) {
    try {
      certificationNumber = normalizeCertificationNumber(details, certificateNumberFormats);
    } catch (error) {
      if (creationSource !== "inventory-new-item-draft" || !(error instanceof MarketplaceListingDomainError))
        throw error;
    }
  }

  const population = details.population
    ? {
        populationAtGrade: details.population.populationAtGrade,
        populationHigher: details.population.populationHigher,
        source: normalizeOptionalText(details.population.source),
        asOf: normalizeOptionalText(details.population.asOf),
      }
    : null;

  if (population) {
    for (const value of [population.populationAtGrade, population.populationHigher]) {
      assert(
        value === null || (Number.isInteger(value) && value >= 0),
        "Population metadata must use whole numbers greater than or equal to zero.",
      );
    }
  }

  return {
    gradingCompany: details.gradingCompany,
    grade: details.grade,
    certificationNumber,
    population,
    conditionDescriptors: [
      ...new Set(
        details.conditionDescriptors
          .map((descriptor) => descriptor.trim())
          .filter((descriptor) => descriptor.length > 0),
      ),
    ],
  };
}
