import { z } from "zod";
import { marketplaceAttemptIdSchema, recoveryHashSchema } from "../../mutation-recovery/domain/contracts";
import type { ResolvedListingEvidenceRequirements } from "../../listing-evidence-policy/domain/policy";
import type { EvidenceCoverageResult } from "../domain/evidence-coverage";
import type { MarketplaceListingFeeLock } from "../domain/fee-lock";
import type { ListingEvidenceRequirementSnapshot } from "../domain/evidence-requirement-snapshot";
import type { ListingEvidenceReadinessCode } from "../domain/listing-evidence-readiness";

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

/** Where a Listing may be sold, and what its photos still need before Chase Sets can publish it. */
export type MarketplaceListingReadiness = Readonly<{
  publicationScope: "native" | "channel-only";
  evidenceReadiness: MarketplaceListingEvidenceReadiness;
}>;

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

/** Units of a listing that pay the same at a price, by the fee terms they were put on sale with. */
export type MarketplaceListingUnitsPreview = Readonly<{
  unit_count: number;
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
}>;

/**
 * A new price for a listing. `listing_units` is what its own units would pay, which is what saving the
 * price gives; it is empty for a sold out listing. The rest is for units put on sale today, and is left
 * out when today's sales fee is above the price.
 */
export type MarketplaceListingPricePreview = (MarketplaceListingTermsPreview | Readonly<{ basis_amount: string }>) &
  Readonly<{ listing_units: readonly MarketplaceListingUnitsPreview[] }>;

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
