import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import { z } from "zod";
import { marketplaceAttemptIdSchema, recoveryHashSchema } from "../../mutation-recovery/domain/contracts";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import type { ResolvedListingEvidenceRequirements } from "../../listing-evidence-policy/domain/policy";
import type { EvidenceCoverageResult } from "../domain/evidence-coverage";
import type { MarketplaceListingFeeLock } from "../domain/fee-lock";
import type { ListingEvidenceRequirementSnapshot } from "../domain/evidence-requirement-snapshot";
import type { ListingEvidenceReadinessCode } from "../domain/listing-evidence-readiness";
import type { InventoryCapacityRecoveryBlock, ListingPauseReason } from "../domain/domain";
import type { MarketplaceCatalogPicture } from "../domain/catalog-picture";

export type MarketplaceListingPhotoAssetRole = "source" | "thumbnail" | "search-card" | "catalog-detail";

export interface MarketplaceListingPhotoAssetVariant {
  role: MarketplaceListingPhotoAssetRole;
  width: number;
  height: number;
  density: 1 | 2 | null;
  mediaType: "image/webp";
  storageKey: string;
  publicUrl: string;
  byteSize: number;
  generatedAt: string;
}

export interface MarketplaceListingPhotoAssetSet {
  kind: "listing-photo";
  sourceHash: string;
  source: MarketplaceListingPhotoAssetVariant;
  variants: MarketplaceListingPhotoAssetVariant[];
}

export type MarketplaceListingPhotoStatus = "active" | "replaced" | "removed";

export interface MarketplaceListingPhoto {
  photoId: string;
  originalFilename: string | null;
  altText: string | null;
  slotId: string | null;
  viewKind: string | null;
  status: MarketplaceListingPhotoStatus;
  sortOrder: number;
  capturedAt: string | null;
  uploadedAt: string;
  assetRevision: string;
  replacesPhotoId: string | null;
  assetSet: MarketplaceListingPhotoAssetSet;
}

export interface MarketplaceListingPublicGalleryImageAsset {
  role: string;
  publicUrl: string;
  width: number;
  height: number;
  density: 1 | 2 | null;
}

export interface MarketplaceListingPublicGalleryImage {
  photoId: string;
  slotId: string | null;
  viewKind: string | null;
  altText: string | null;
  sortOrder: number;
  assets: readonly MarketplaceListingPublicGalleryImageAsset[];
}

export interface MarketplaceListingListItem {
  listing_id: string;
  account_id: string;
  inventory_item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_language_code: string | null;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  product_measure_snapshot: ProductMeasureSnapshot | null;
  graded_card: MarketplaceGradedCardDetails | null;
  storage_location_name: string | null;
  ship_from_code: string | null;
  ship_from_address: AddressSnapshot;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number | null;
  marketplace_sales_fee_unit_amount: string | null;
  seller_net_unit_amount: string | null;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string | null;
  fee_quote_fingerprint: string | null;
  fee_locks: readonly MarketplaceListingFeeLock[];
  quantity_cap: number;
  follows_stock?: boolean;
  visible_quantity?: number;
  max_units_per_order?: number | null;
  max_units_per_day?: number | null;
  max_units_per_customer_account?: number | null;
  evidence_requirements: ListingEvidenceRequirementSnapshot | null;
  evidence: readonly MarketplaceListingPhoto[];
  /** The catalog's reference picture of the item, never a photo of the seller's. */
  catalog_picture?: MarketplaceCatalogPicture | null;
  status: string;
  pause_reason?: ListingPauseReason | null;
  inventory_capacity_recovery_block?: InventoryCapacityRecoveryBlock | null;
  created_at: string;
  updated_at: string;
}

export interface MarketplaceSellerListingStatusCounts {
  active: number;
  draft: number;
  paused: number;
  withdrawn: number;
}

export interface MarketplaceListingBulkActionOutcome {
  listingId: string;
  label: string;
  outcome: "success" | "error";
  message: string | null;
}

export interface MarketplaceGradedCardDetails {
  gradingCompany: string;
  grade: string;
  certificationNumber: string | null;
  population: {
    populationAtGrade: number | null;
    populationHigher: number | null;
    source: string | null;
    asOf: string | null;
  } | null;
  conditionDescriptors: string[];
}

export type MarketplaceListingEvidenceReadiness = Readonly<{
  ready: boolean;
  policy: Readonly<{
    policyId: ListingEvidenceRequirementSnapshot["policyId"];
    policyVersion: ListingEvidenceRequirementSnapshot["policyVersion"];
    policyHash: ListingEvidenceRequirementSnapshot["policyHash"];
    requirementHash: ListingEvidenceRequirementSnapshot["requirementHash"];
    evaluatedAt: ListingEvidenceRequirementSnapshot["evaluatedAt"];
    explanationCodes: ListingEvidenceRequirementSnapshot["explanationCodes"];
  }>;
  requirements: ResolvedListingEvidenceRequirements;
  coverage: EvidenceCoverageResult;
  nextActions: readonly Readonly<{
    code: ListingEvidenceReadinessCode;
    localeKey: string;
    slotIds: readonly string[];
  }>[];
  publicGallery: readonly MarketplaceListingPublicGalleryImage[];
}>;

export interface MarketplaceListingDetail extends MarketplaceListingListItem {
  evidence_readiness: MarketplaceListingEvidenceReadiness;
}

export type MarketplaceListingEvidenceCoverage = Readonly<{
  listingId: string;
  listingStatus: string;
  evidence: readonly MarketplaceListingPhoto[];
  policyHash: string;
  policyVersion: number | null;
  requirements: ResolvedListingEvidenceRequirements;
  coverage: EvidenceCoverageResult;
  updatedAt: string;
}>;

export interface MarketplaceSellerListingAvailability {
  account_id: string;
  status: "available" | "unavailable";
  disabled_reason_category: string | null;
  available_again_on: string | null;
  available_again_at: string | null;
  disabled_at: string | null;
  enabled_at: string | null;
  /** The pending Away Window's start, or null when no window is scheduled. */
  away_window_starts_at: string | null;
  away_window_ends_at: string | null;
  away_window_reason_category: string | null;
  away_window_scope?: "listings" | "offers" | "both";
  offers_status?: "available" | "unavailable";
  offers_available_again_at?: string | null;
  offers_reason_category?: string | null;
  updated_at: string;
}

/**
 * The seller's Order Capacity setting (m127): the maximum number of
 * concurrently Open Orders the account will accept before new order intake
 * pauses. `max_open_orders: null` means unlimited (the default). This is the
 * marketplace-owned source of truth for the cap; the live "N of M" Open Order
 * count that pairs with it is read separately from Ordering, never
 * counted client-side.
 */
export interface MarketplaceSellerOrderCapacity {
  account_id: string;
  max_open_orders: number | null;
  updated_at: string;
}

export interface MarketplaceListingFeeLockReportEntry {
  listing_id: string;
  inventory_item_id: string;
  item_title: string | null;
  item_language_code: string | null;
  product_summary: string | null;
  status: string;
  price_amount: string;
  price_currency_code: string | null;
  quantity_cap: number;
  max_units_per_order?: number | null;
  max_units_per_day?: number | null;
  max_units_per_customer_account?: number | null;
  marketplace_sales_fee_unit_amount: string | null;
  seller_net_unit_amount: string | null;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string | null;
  fee_quote_fingerprint: string | null;
  fee_locks: readonly MarketplaceListingFeeLock[];
  created_at: string;
  updated_at: string;
}

export interface MarketplaceMarketSummary {
  lowest_price_amount: string | null;
  active_listing_count: number;
  total_visible_quantity: number;
}

/** A Listing as any caller may read it: declared key by key, extending no seller type. */
export interface MarketplaceItemListing {
  listing_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  graded_card: MarketplaceGradedCardDetails | null;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number | null;
  shipping_allowance_percentage_bps: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  status: string;
  seller_display_name: string | null;
  visible_quantity: number;
  /** Buyer-safe evidence gallery. */
  public_gallery: readonly MarketplaceListingPublicGalleryImage[];
}

export interface MarketplaceListingInventoryItemOption {
  item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_language_code: string | null;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  product_measure_snapshot: ProductMeasureSnapshot | null;
  graded_card: MarketplaceGradedCardDetails | null;
  storage_location_id: string;
  storage_location_name: string;
  ship_from_code: string;
  ship_from_address: AddressSnapshot;
  total_quantity: number;
  available_quantity: number;
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
}

export interface MarketplaceAnonymousListingDraftIntent {
  intent_id: string;
  anonymous_owner_id: string;
  source_path: string;
  catalog_item_id: string;
  product_id: string;
  selected_options: readonly { dimensionId: string; optionId: string }[];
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
}

export interface MarketplaceListingPriceInput {
  priceAmount: string;
  priceCurrencyCode: string;
}

/** The shipped Listing carrier every browser, MCP, Discovery, Checkout and Pricing command sends. */
export interface MarketplaceListingAttemptInput {
  idempotencyKey: string;
  requestHash?: string;
}

export interface MarketplaceCreateListingInput extends MarketplaceListingPriceInput, MarketplaceListingAttemptInput {
  inventoryItemId: string;
  /** Null offers everything in stock, including stock added later. */
  quantityCap: number | null;
  purchaseLimits?: Readonly<{
    maxUnitsPerOrder?: number | null;
    maxUnitsPerDay?: number | null;
    maxUnitsPerCustomerAccount?: number | null;
  }> | null;
  inventorySnapshot?: unknown;
  listingIdOverride?: string;
}

export interface MarketplaceUpdateListingPriceInput
  extends MarketplaceListingPriceInput, MarketplaceListingAttemptInput {
  feeQuoteFingerprint?: string | null;
}

export interface MarketplaceAnonymousListingDraftInput extends MarketplaceListingPriceInput {
  sourcePath: string;
  catalogItemId: string;
  productId: string;
  selectedOptions: readonly { dimensionId: string; optionId: string }[];
  productSummary?: string | null;
  quantityCap: number;
  purchaseLimits?: MarketplaceCreateListingInput["purchaseLimits"];
}

export interface MarketplaceListingTermsPreview {
  account_type: "personal" | "business" | "enterprise";
  basis_amount: string;
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
  marketplace_sales_fee_percentage_bps: number;
  marketplace_sales_fee_fixed_amount: string;
  marketplace_sales_fee_cap_amount: string | null;
  shipping_allowance_percentage_bps: number;
  schedule_id: string | null;
  agreement_id: string | null;
  resolved_at: string;
  fee_quote_fingerprint: string;
}

/**
 * One listing's price-update input to the bulk chunked-append path
 * (`applyBulkListingPriceUpdates`), part of the m113 repricing-at-scale
 * throughput lane. `feeQuoteFingerprint` is optional: a human-confirmed
 * price supplies it and gets the same
 * staleness protection as `updateListingPrice`; a bulk/system caller (e.g.
 * `pricing`'s `applyRecommendations`) omits it with nothing to confirm.
 * In both cases, every pre-existing fee-lock tranche is requoted from that
 * tranche's own stored terms; only a supplied fingerprint is matched against
 * the freshly-resolved quote for the account.
 */
export interface MarketplaceBulkListingPriceUpdateInput {
  listingId: string;
  priceAmount: string;
  priceCurrencyCode: string;
  feeQuoteFingerprint?: string | null;
  /**
   * Optional optimistic precondition used by automated repricing. A manual
   * edit after the evaluator's snapshot produces a per-listing conflict and
   * is never overwritten.
   */
  expectedVersion?: number;
  minimumChange?: Readonly<{ mode: "absolute"; amount: string }> | Readonly<{ mode: "percent"; percent: number }>;
  /** The target's attempt: the batch id, a caller-owned target attempt, or an exempt engine `repricing:` key. */
  idempotencyKey?: string;
  /** Canonical listingId + amount + currency hash; a changed value under the same key conflicts. */
  requestHash?: string;
}

/**
 * Per-listing outcome of a bulk price-update run -- failure isolation means one listing's conflict or error never
 * prevents the others from applying. `unknown` means the append may have committed: only those targets are re-sent.
 */
export interface MarketplaceBulkListingPriceUpdateOutcome {
  listingId: string;
  outcome: "applied" | "no_op" | "conflict" | "error" | "unknown";
  version: number;
  message?: string;
}

/** Listing families whose recovery vector Marketplace persists under one batch id. */
export type MarketplaceListingBatchFamily =
  | "listing.publish"
  | "listing.update-quantity"
  | "listing.update-purchase-limits"
  | "listing.update-price"
  | "listing.pause"
  | "listing.withdraw"
  | "seller.availability"
  | "seller.away"
  | "seller.order-capacity";

/** A batch target's terminal outcome; `unknown` is the only outcome a retry re-drives. */
export type MarketplaceListingBatchOutcome = "succeeded" | "conflict" | "error" | "unknown";

export interface MarketplaceListingBatchItem {
  /** The Listing id, or the seller account id for seller families. */
  targetId: string;
  outcome: MarketplaceListingBatchOutcome;
  version: number;
  message?: string;
  requestHash?: string;
  attemptKeyFingerprint?: string;
  noOp?: true;
}

export const listingRecoveryReferenceSchema = z.strictObject({
  batchId: marketplaceAttemptIdSchema,
  mutationKind: z.enum([
    "listing.publish",
    "listing.update-price",
    "listing.update-quantity",
    "listing.update-purchase-limits",
    "listing.pause",
    "listing.withdraw",
    "seller.availability",
    "seller.away",
    "seller.order-capacity",
  ]),
  bulk: z.boolean(),
});
export type ListingRecoveryReference = z.infer<typeof listingRecoveryReferenceSchema>;

const MAX_LISTING_RECOVERY_TARGETS = 500;
export const listingRecoveryFields = [
  "priceAmount",
  "priceCurrencyCode",
  "quantityCap",
  "maxUnitsPerOrder",
  "maxUnitsPerDay",
  "maxUnitsPerCustomerAccount",
  "reasonCategory",
  "availableAgainOn",
  "availableAgainAt",
  "scope",
  "awayWindowStartsAt",
  "awayWindowEndsAt",
  "awayWindowReasonCategory",
  "maxOpenOrders",
] as const;
export const listingRecoveryPreparationSchema = z.strictObject({
  intent: z.string().max(128),
  idempotencyKey: z.string().nullable(),
  listingId: z.string().nullable(),
  listingIds: z.array(z.string().max(512)).max(MAX_LISTING_RECOVERY_TARGETS),
  fields: z.partialRecord(z.enum(listingRecoveryFields), z.string()),
  retained: listingRecoveryReferenceSchema.optional(),
});
export type ListingRecoveryPreparation = z.infer<typeof listingRecoveryPreparationSchema>;

export type ListingRecoveryOutcome = MarketplaceListingBatchOutcome | "ambiguous";
export type ListingRecovery = {
  identity: ListingRecoveryReference | null;
  phase: "confirming" | "succeeded" | "partial" | "conflict" | "failed-safe" | "ambiguous";
  items: { targetId: string; outcome: ListingRecoveryOutcome }[];
  retryTargetIds: string[];
  reentry?: { intent: string; idempotencyKey: string };
};
export const ambiguousListingRecovery: ListingRecovery = {
  identity: null,
  phase: "ambiguous",
  items: [],
  retryTargetIds: [],
};
export type ListingRecoveryPreparationResult =
  | { reference: ListingRecoveryReference | null }
  | { recovery: ListingRecovery };

export const listingRecoveryIdentitySchema = listingRecoveryReferenceSchema
  .extend({
    targets: z
      .array(z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/), requestHash: recoveryHashSchema }))
      .min(1)
      .max(MAX_LISTING_RECOVERY_TARGETS),
  })
  .refine(
    (value) =>
      new Set(value.targets.map((target) => target.id)).size === value.targets.length &&
      (value.bulk
        ? value.mutationKind === "listing.pause" || value.mutationKind === "listing.withdraw"
        : value.targets.length === 1),
  );
export type ListingRecoveryIdentity = z.infer<typeof listingRecoveryIdentitySchema>;

export interface MarketplaceListingBatchResult {
  batchId: string;
  family: MarketplaceListingBatchFamily;
  items: readonly MarketplaceListingBatchItem[];
}

export interface MarketplacePublicStandardTermsPreview {
  account_type: "personal" | "business" | "enterprise";
  basis_amount: string;
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
  shipping_allowance_percentage_bps: number;
  source_kind: "public-standard-seller-terms";
  source_label: string;
  schedule_label: string;
  source_updated_at: string;
  resolved_at: string;
}

export interface MarketplaceListingFeeHistoryEntry {
  event_type: string;
  stream_version: number;
  price_amount: string | null;
  price_currency_code: string | null;
  quantity_cap: number | null;
  marketplace_sales_fee_unit_amount: string | null;
  seller_net_unit_amount: string | null;
  shipping_allowance_percentage_bps: number | null;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string | null;
  fee_quote_fingerprint: string | null;
  recorded_at: string;
  performed_by_user_id: string | null;
}
