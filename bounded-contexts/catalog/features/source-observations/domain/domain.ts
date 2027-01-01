import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { ProductAssetSet } from "../../../support/runtime-support/product-assets";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { assert, assertNever, normalizeLocaleCode } from "../../../support/runtime-support/common";
import {
  decodeSourceObservationPayloadChunks,
  encodeSourceObservationPayloadChunks,
  jsonByteLength,
  SOURCE_OBSERVATION_INLINE_EVENT_TARGET_BYTES,
  SOURCE_OBSERVATION_PAYLOAD_ENCODING,
} from "./source-observation-payload-chunks";

/**
 * The Catalog source-observation natural-key contract. Keep this value in the
 * source-observation mapping fingerprint so a normal-form change is visible in
 * replay and migration evidence.
 */
export const catalogNaturalKeyNormalizationContract = {
  version: 1,
  fields: {
    setCode: "trim and lowercase",
    collectorNumber: "trim and remove leading zeroes from numeric-only values",
    cardNumber: "trim and remove leading zeroes from numeric-only values",
    languageCode: "BCP-47",
    providerKey: "trim and lowercase",
    externalKey: "trim and preserve provider-issued casing and formatting",
  },
  paddingPolicy:
    "Numeric-only card and collector numbers use their unpadded form. Alphanumeric or composite numbers remain provider/game significant.",
} as const;

export type SourceObservationStatus = "observed" | "changed" | "promoted" | "rejected";

export type SourceObservationSourceProfileEvidence = Readonly<{
  sourceProfileKey: string;
  sourceProfileVersion: string;
  sourceMappingFingerprint: string;
}>;

/** One version of what a provider said about a record, as read by one mapping. */
export type SourceObservationRevision = SourceObservationSourceProfileEvidence & Readonly<{ sourceRecordHash: string }>;

export type SourceObservationPromotionProfileEvidence = Readonly<{
  promotionProfileKey: string;
  promotionProfileVersion: string;
  promotionPlanFingerprint: string;
}>;

export type SourceObservationExternalCatalogItemReference = Readonly<{
  providerKey: string;
  externalKey: string;
}>;

export type SourceObservationExternalProductReference = Readonly<{
  providerKey: string;
  externalKey: string;
  selectedOptions?: readonly SourceObservationSelectedOptionReference[];
  reviewEvidence?: JsonObject;
}>;

export type SourceObservationSelectedOptionReference = Readonly<{
  dimensionId: string;
  optionId: string;
}>;

export type SourceObservationProductContentsPromotionLine = JsonObject &
  Readonly<{
    contentTypeId: string | null;
    candidateContentTypeIds?: readonly string[];
    inclusionPolicyId?: string | null;
    quantity?: number | null;
    containedCatalogItemId?: string | null;
    containedSelectedOptions?: readonly SourceObservationSelectedOptionReference[];
    candidateCatalogItemIds?: readonly string[];
    provenance?: JsonObject;
  }>;

export type SourceObservationProductContentsPromotion = JsonObject &
  Readonly<{
    lines: readonly SourceObservationProductContentsPromotionLine[];
  }>;

export type SourceObservationMergeIdentity = Readonly<{
  tcg: string;
  productLineName: string | null;
  setName: string | null;
  printedProductName: string;
  collectorNumber: string | null;
  languageCode: string;
  productForm?: string | null;
  barcode?: string | null;
}>;

export type SourceObservationNormalizedKind =
  | "pokemon-card"
  | "pokemon-sealed-product"
  | "provider-product"
  | "magic-card-print"
  | "magic-set-reference"
  | "magic-sealed-product"
  | "yugioh-card-print"
  | "yugioh-set-reference"
  | "yugioh-sealed-product"
  | "yugioh-pack-reference"
  | "one-piece-card-print"
  | "one-piece-set-reference"
  | "one-piece-sealed-product"
  | "lorcana-card-print"
  | "lorcana-set-reference"
  | "lorcana-sealed-product";

export type SourceObservationNormalizedBase = Readonly<{
  kind: SourceObservationNormalizedKind;
  languageCode: string;
  name: string;
  setName: string | null;
  expansionName: string | null;
  cardNumber: string | null;
  imageUrls: readonly string[];
  mergeIdentity?: SourceObservationMergeIdentity;
  externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  externalProductReferences?: readonly SourceObservationExternalProductReference[];
  productContentsEvidence?: JsonObject | null;
  productContentsPromotion?: SourceObservationProductContentsPromotion | null;
}>;

export type SourceObservationPokemonCardNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "pokemon-card";
    tcg: "pokemon";
    languageCode: string;
    name: string;
    cardNumber: string;
    setId: string;
    setName: string;
    expansionId: string;
    expansionName: string;
    expansionAbbreviation: string | null;
    expansionCardCount: number | null;
    expansionParallelSetCardCount: number | null;
    seriesId: string | null;
    seriesName: string | null;
    rarity: string | null;
    illustrator: string | null;
    releaseDate: string | null;
    releaseYear: number | null;
    category: string;
    imageBaseUrl: string | null;
    imageUrls: readonly string[];
    productAssetSet: ProductAssetSet | null;
    parallelSet: boolean;
    cardVariantKey: string;
    cardVariantLabel: string;
    cardVariantSourceKey: string | null;
    cardVariantIsPrimaryImage: boolean;
    imageDisclaimer: string | null;
    variants: JsonObject;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationSealedProductForm =
  | "booster-pack"
  | "booster-box"
  | "collector-booster-box"
  | "elite-trainer-box"
  | "bundle"
  | "tin"
  | "commander-deck"
  | "theme-deck"
  | "starter-deck"
  | "starter-kit"
  | "gift-set"
  | "trove"
  /** Only on stored observations: imports now say which deck it is, or "sealed-product". */
  | "deck"
  | "sealed-product";

export type SourceObservationPokemonSealedProductNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "pokemon-sealed-product";
    tcg: "pokemon";
    languageCode: string;
    name: string;
    setId: string | null;
    setCode: string | null;
    setName: string;
    sealedProductForm: SourceObservationSealedProductForm;
    packCount: number;
    releaseDate: string | null;
    releaseYear: number | null;
    productLineName: "Pokemon";
    barcode: string | null;
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
    externalProductReferences?: readonly SourceObservationExternalProductReference[];
  }>;

export type SourceObservationProviderProductNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "provider-product";
    providerProductId: string;
    providerProductName: string;
    productLineName: string | null;
    productCategoryName: string | null;
    skuReferences: readonly SourceObservationExternalProductReference[];
    /**
     * Barcode/GTIN evidence, present when the provider supplies it. The
     * generic provider-product kind is what TCGplayer's active One Piece and
     * Lorcana sealed-product profiles normalize into (see
     * provider-integration-profiles.ts), so this is where their barcode
     * evidence actually lands even though the dedicated
     * *-sealed-product kinds also declare the field.
     */
    barcode?: string | null;
  }>;

export type SourceObservationMagicCardPrintNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "magic-card-print";
    tcg: "magic";
    languageCode: string;
    name: string;
    cardNumber: string;
    setCode: string;
    setName: string;
    setId: string | null;
    oracleId: string | null;
    rarity: string | null;
    illustrator: string | null;
    releaseDate: string | null;
    releaseYear: number | null;
    cardVariantKey: string | null;
    cardVariantLabel: string | null;
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationMagicSetReferenceNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "magic-set-reference";
    tcg: "magic";
    languageCode: string;
    name: string;
    setCode: string;
    setName: string;
    setId: string | null;
    releaseDate: string | null;
    releaseYear: number | null;
    cardCount: number | null;
    productLineName: "Magic: The Gathering";
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationMagicSealedProductNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "magic-sealed-product";
    tcg: "magic";
    languageCode: string;
    name: string;
    setCode: string;
    setName: string;
    setId: string | null;
    sealedProductForm: SourceObservationSealedProductForm;
    packCount: number;
    releaseDate: string | null;
    releaseYear: number | null;
    productLineName: "Magic: The Gathering";
    barcode: string | null;
    imageUrls: readonly string[];
    productContentsEvidence?: JsonObject | null;
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
    externalProductReferences?: readonly SourceObservationExternalProductReference[];
  }>;

export type SourceObservationYugiohCardPrintNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "yugioh-card-print";
    tcg: "yugioh";
    languageCode: string;
    name: string;
    cardNumber: string | null;
    passcode: string | null;
    setCode: string | null;
    setName: string;
    rarity: string | null;
    cardVariantKey?: string;
    cardType: string | null;
    attribute: string | null;
    archetype: string | null;
    releaseDate: string | null;
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationYugiohSetReferenceNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "yugioh-set-reference";
    tcg: "yugioh";
    languageCode: string;
    name: string;
    setId?: string;
    setCode: string | null;
    setName: string;
    releaseDate: string | null;
    cardCount: number | null;
    productLineName: "Yu-Gi-Oh!";
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationYugiohSealedProductNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "yugioh-sealed-product";
    tcg: "yugioh";
    languageCode: string;
    name: string;
    setCode: string | null;
    setName: string | null;
    sealedProductForm: SourceObservationSealedProductForm;
    releaseDate: string | null;
    productLineName: "Yu-Gi-Oh!";
    barcode: string | null;
    boxOfSetEvidence?: readonly string[];
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
    externalProductReferences?: readonly SourceObservationExternalProductReference[];
  }>;

export type SourceObservationYugiohPackReferenceNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "yugioh-pack-reference";
    tcg: "yugioh";
    languageCode: string;
    name: string;
    setCode: string | null;
    setName: string | null;
    packName: string;
    oddsSummary: JsonObject | null;
    contentsSummary: JsonObject | null;
    productLineName: "Yu-Gi-Oh!";
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationOnePieceCardPrintNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "one-piece-card-print";
    tcg: "one-piece";
    languageCode: string;
    name: string;
    cardNumber: string;
    /** Set only on a printing beside the card's ordinary one, which is its own Catalog Item. */
    cardVariantKey?: string | null;
    /** The printing the card is, when its provider says. */
    cardVariantLabel?: string | null;
    setId: string;
    setCode: string | null;
    setName: string;
    rarity: string | null;
    cardType: string | null;
    releaseDate: string | null;
    releaseYear: number | null;
    productLineName: "One Piece Card Game";
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
    externalProductReferences?: readonly SourceObservationExternalProductReference[];
  }>;

export type SourceObservationOnePieceSetReferenceNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "one-piece-set-reference";
    tcg: "one-piece";
    languageCode: string;
    name: string;
    setId: string;
    setCode: string | null;
    setName: string;
    releaseDate: string | null;
    releaseYear: number | null;
    cardCount: number | null;
    productLineName: "One Piece Card Game";
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationOnePieceSealedProductNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "one-piece-sealed-product";
    tcg: "one-piece";
    languageCode: string;
    name: string;
    setId: string | null;
    setCode: string | null;
    setName: string | null;
    sealedProductForm: SourceObservationSealedProductForm;
    releaseDate: string | null;
    releaseYear: number | null;
    productLineName: "One Piece Card Game";
    barcode: string | null;
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
    externalProductReferences?: readonly SourceObservationExternalProductReference[];
  }>;

export type SourceObservationLorcanaCardPrintNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "lorcana-card-print";
    tcg: "lorcana";
    languageCode: string;
    name: string;
    cardNumber: string;
    /** Set only on the foil of a card also printed nonfoil, which is its own Catalog Item. */
    cardVariantKey?: string | null;
    /** The finish the card is, when its provider says. */
    cardVariantLabel?: string | null;
    setId: string;
    setCode: string | null;
    setName: string;
    rarity: string | null;
    cardType: string | null;
    inkColor: string | null;
    releaseDate: string | null;
    releaseYear: number | null;
    productLineName: "Disney Lorcana";
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
    externalProductReferences?: readonly SourceObservationExternalProductReference[];
  }>;

export type SourceObservationLorcanaSetReferenceNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "lorcana-set-reference";
    tcg: "lorcana";
    languageCode: string;
    name: string;
    setId: string;
    setCode: string | null;
    setName: string;
    releaseDate: string | null;
    releaseYear: number | null;
    cardCount: number | null;
    productLineName: "Disney Lorcana";
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
  }>;

export type SourceObservationLorcanaSealedProductNormalized = JsonObject &
  SourceObservationNormalizedBase &
  Readonly<{
    kind: "lorcana-sealed-product";
    tcg: "lorcana";
    languageCode: string;
    name: string;
    setId: string | null;
    setCode: string | null;
    setName: string | null;
    sealedProductForm: SourceObservationSealedProductForm;
    releaseDate: string | null;
    releaseYear: number | null;
    productLineName: "Disney Lorcana";
    barcode: string | null;
    imageUrls: readonly string[];
    mergeIdentity?: SourceObservationMergeIdentity;
    externalCatalogItemReferences?: readonly SourceObservationExternalCatalogItemReference[];
    externalProductReferences?: readonly SourceObservationExternalProductReference[];
  }>;

export type SourceObservationNormalized =
  | SourceObservationPokemonCardNormalized
  | SourceObservationPokemonSealedProductNormalized
  | SourceObservationProviderProductNormalized
  | SourceObservationMagicCardPrintNormalized
  | SourceObservationMagicSetReferenceNormalized
  | SourceObservationMagicSealedProductNormalized
  | SourceObservationYugiohCardPrintNormalized
  | SourceObservationYugiohSetReferenceNormalized
  | SourceObservationYugiohSealedProductNormalized
  | SourceObservationYugiohPackReferenceNormalized
  | SourceObservationOnePieceCardPrintNormalized
  | SourceObservationOnePieceSetReferenceNormalized
  | SourceObservationOnePieceSealedProductNormalized
  | SourceObservationLorcanaCardPrintNormalized
  | SourceObservationLorcanaSetReferenceNormalized
  | SourceObservationLorcanaSealedProductNormalized;

export function isPokemonCardSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationPokemonCardNormalized {
  return normalized.kind === "pokemon-card";
}

export function isPokemonCatalogItemSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationPokemonCardNormalized | SourceObservationPokemonSealedProductNormalized {
  return normalized.kind === "pokemon-card" || normalized.kind === "pokemon-sealed-product";
}

export function isMagicCatalogItemSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationMagicCardPrintNormalized | SourceObservationMagicSealedProductNormalized {
  return normalized.kind === "magic-card-print" || normalized.kind === "magic-sealed-product";
}

export function isMagicSetReferenceSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationMagicSetReferenceNormalized {
  return normalized.kind === "magic-set-reference";
}

export function isYugiohSetReferenceSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationYugiohSetReferenceNormalized {
  return normalized.kind === "yugioh-set-reference";
}

export function isYugiohCatalogItemSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationYugiohSealedProductNormalized {
  return normalized.kind === "yugioh-sealed-product";
}

export function isOnePieceCatalogItemSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationOnePieceCardPrintNormalized | SourceObservationOnePieceSealedProductNormalized {
  return normalized.kind === "one-piece-card-print" || normalized.kind === "one-piece-sealed-product";
}

export function isOnePieceSetReferenceSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationOnePieceSetReferenceNormalized {
  return normalized.kind === "one-piece-set-reference";
}

export function isLorcanaCatalogItemSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationLorcanaCardPrintNormalized | SourceObservationLorcanaSealedProductNormalized {
  return normalized.kind === "lorcana-card-print" || normalized.kind === "lorcana-sealed-product";
}

export function isLorcanaSetReferenceSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is SourceObservationLorcanaSetReferenceNormalized {
  return normalized.kind === "lorcana-set-reference";
}

export function isSetReferenceSourceObservationNormalized(
  normalized: SourceObservationNormalized,
): normalized is
  | SourceObservationMagicSetReferenceNormalized
  | SourceObservationYugiohSetReferenceNormalized
  | SourceObservationOnePieceSetReferenceNormalized
  | SourceObservationLorcanaSetReferenceNormalized {
  return (
    isMagicSetReferenceSourceObservationNormalized(normalized) ||
    isYugiohSetReferenceSourceObservationNormalized(normalized) ||
    isOnePieceSetReferenceSourceObservationNormalized(normalized) ||
    isLorcanaSetReferenceSourceObservationNormalized(normalized)
  );
}

export type SourceObservationState = Readonly<{
  id: string | null;
  syncRunId: string | null;
  providerKey: string;
  externalKey: string;
  sourceUrl: string;
  languageCode: string;
  sourceRecordHash: string;
  sourceUpdatedAt: string | null;
  observedAt: string | null;
  sourceProfileKey: string;
  sourceProfileVersion: string;
  sourceMappingFingerprint: string;
  normalized: SourceObservationNormalized | null;
  sourcePayload: JsonValue;
  pendingSourcePayloadChunks: readonly string[] | null;
  pendingSourcePayloadChunkCount: number | null;
  pendingNormalizedEvidenceChunks: readonly string[] | null;
  pendingNormalizedEvidenceChunkCount: number | null;
  status: SourceObservationStatus;
  statusReason: string | null;
  promotedCatalogItemId: string | null;
  promotedReferenceRecordId: string | null;
  promotedAt: string | null;
  promotionProfileKey: string | null;
  promotionProfileVersion: string | null;
  promotionPlanFingerprint: string | null;
}>;

export const initialSourceObservationState: SourceObservationState = {
  id: null,
  syncRunId: null,
  providerKey: "",
  externalKey: "",
  sourceUrl: "",
  languageCode: "en",
  sourceRecordHash: "",
  sourceUpdatedAt: null,
  observedAt: null,
  sourceProfileKey: "",
  sourceProfileVersion: "",
  sourceMappingFingerprint: "",
  normalized: null,
  sourcePayload: null,
  pendingSourcePayloadChunks: null,
  pendingSourcePayloadChunkCount: null,
  pendingNormalizedEvidenceChunks: null,
  pendingNormalizedEvidenceChunkCount: null,
  status: "observed",
  statusReason: null,
  promotedCatalogItemId: null,
  promotedReferenceRecordId: null,
  promotedAt: null,
  promotionProfileKey: null,
  promotionProfileVersion: null,
  promotionPlanFingerprint: null,
};

export type RecordSourceObservationCommand = Readonly<{
  type: "RecordSourceObservation";
  observationId: string;
  syncRunId?: string | null;
  providerKey: string;
  externalKey: string;
  sourceUrl: string;
  languageCode: string;
  sourceRecordHash: string;
  sourceUpdatedAt?: string | null;
  observedAt: string;
  sourceProfileKey: string;
  sourceProfileVersion: string;
  sourceMappingFingerprint: string;
  normalized: SourceObservationNormalized;
  sourcePayload: JsonValue;
}>;

export type PromoteSourceObservationCommand = Readonly<{
  type: "PromoteSourceObservation";
  catalogItemId: string;
  promotedAt: string;
  promotionProfileKey: string;
  promotionProfileVersion: string;
  promotionPlanFingerprint: string;
  /** The revision that was applied. When an import has recorded another one since, this is refused. */
  appliedRevision?: SourceObservationRevision;
}>;

export type PromoteSourceObservationReferenceCommand = Readonly<{
  type: "PromoteSourceObservationReference";
  referenceRecordId: string;
  promotedAt: string;
  promotionProfileKey: string;
  promotionProfileVersion: string;
  promotionPlanFingerprint: string;
  /** The revision that was applied. When an import has recorded another one since, this is refused. */
  appliedRevision?: SourceObservationRevision;
}>;

export type RecordSourceObservationPromotionPlanCommand = Readonly<{
  type: "RecordSourceObservationPromotionPlan";
  catalogItemId: string;
  promotionProfileKey: string;
  promotionProfileVersion: string;
  promotionPlanFingerprint: string;
  /** The revision that was applied. When an import has recorded another one since, this is refused. */
  appliedRevision?: SourceObservationRevision;
}>;

export type RecordSourceObservationReferencePromotionPlanCommand = Readonly<{
  type: "RecordSourceObservationReferencePromotionPlan";
  referenceRecordId: string;
  promotionProfileKey: string;
  promotionProfileVersion: string;
  promotionPlanFingerprint: string;
  /** The revision that was applied. When an import has recorded another one since, this is refused. */
  appliedRevision?: SourceObservationRevision;
}>;

export type RejectSourceObservationCommand = Readonly<{
  type: "RejectSourceObservation";
  reason: string;
}>;

export type DeferSourceObservationCommand = Readonly<{
  type: "DeferSourceObservation";
  reason: string;
  deferredAt: string;
}>;

export type SourceObservationCommand =
  | RecordSourceObservationCommand
  | PromoteSourceObservationCommand
  | PromoteSourceObservationReferenceCommand
  | RecordSourceObservationPromotionPlanCommand
  | RecordSourceObservationReferencePromotionPlanCommand
  | RejectSourceObservationCommand
  | DeferSourceObservationCommand;

type SourceObservationRecordEventFields = Omit<RecordSourceObservationCommand, "type" | "sourceUpdatedAt"> &
  Readonly<{ sourceUpdatedAt: string | null }>;

type InlineSourceObservationRecordEventData = JsonObject & SourceObservationRecordEventFields;

type ChunkedSourceObservationRecordEventData = JsonObject &
  Omit<SourceObservationRecordEventFields, "sourcePayload"> &
  Readonly<{
    sourcePayloadEncoding: typeof SOURCE_OBSERVATION_PAYLOAD_ENCODING;
    sourcePayloadChunkCount: number;
  }>;

type NormalizedEvidenceChunkedSourceObservationRecordEventData = JsonObject &
  Omit<SourceObservationRecordEventFields, "normalized" | "sourcePayload"> &
  Readonly<{
    normalizedEvidenceEncoding: typeof SOURCE_OBSERVATION_PAYLOAD_ENCODING;
    normalizedEvidenceChunkCount: number;
    sourcePayload?: JsonValue;
    sourcePayloadEncoding?: typeof SOURCE_OBSERVATION_PAYLOAD_ENCODING;
    sourcePayloadChunkCount?: number;
  }>;

type SourceObservationRecordEventData =
  | InlineSourceObservationRecordEventData
  | ChunkedSourceObservationRecordEventData
  | NormalizedEvidenceChunkedSourceObservationRecordEventData;

export type SourceObservationRecordedEvent = DomainEvent<
  "catalog.source-observation.recorded",
  SourceObservationRecordEventData
>;

export type SourceObservationChangedEvent = DomainEvent<
  "catalog.source-observation.changed",
  SourceObservationRecordEventData
>;

export type SourceObservationRefreshedEvent = DomainEvent<
  "catalog.source-observation.refreshed",
  SourceObservationRecordEventData &
    Readonly<{
      status: SourceObservationStatus;
      statusReason: string | null;
      promotedCatalogItemId: string | null;
      promotedReferenceRecordId: string | null;
      promotedAt: string | null;
      promotionProfileKey: string | null;
      promotionProfileVersion: string | null;
      promotionPlanFingerprint: string | null;
    }>
>;

export type SourceObservationPayloadChunkRecordedEvent = DomainEvent<
  "catalog.source-observation.source-payload-chunk-recorded",
  Readonly<{
    observationId: string;
    sourceRecordHash: string;
    chunkIndex: number;
    chunkCount: number;
    encodedPayload: string;
  }>
>;

export type SourceObservationNormalizedEvidenceChunkRecordedEvent = DomainEvent<
  "catalog.source-observation.normalized-evidence-chunk-recorded",
  Readonly<{
    observationId: string;
    sourceRecordHash: string;
    chunkIndex: number;
    chunkCount: number;
    encodedNormalizedEvidence: string;
  }>
>;

export type SourceObservationPromotedEvent = DomainEvent<
  "catalog.source-observation.promoted",
  Readonly<{
    catalogItemId: string;
    promotedAt: string;
    promotionProfileKey: string;
    promotionProfileVersion: string;
    promotionPlanFingerprint: string;
  }>
>;

export type SourceObservationReferencePromotedEvent = DomainEvent<
  "catalog.source-observation.reference-promoted",
  Readonly<{
    referenceRecordId: string;
    promotedAt: string;
    promotionProfileKey: string;
    promotionProfileVersion: string;
    promotionPlanFingerprint: string;
  }>
>;

export type SourceObservationPromotionPlanRecordedEvent = DomainEvent<
  "catalog.source-observation.promotion-plan-recorded",
  Readonly<{
    catalogItemId: string;
    promotionProfileKey: string;
    promotionProfileVersion: string;
    promotionPlanFingerprint: string;
  }>
>;

export type SourceObservationReferencePromotionPlanRecordedEvent = DomainEvent<
  "catalog.source-observation.reference-promotion-plan-recorded",
  Readonly<{
    referenceRecordId: string;
    promotionProfileKey: string;
    promotionProfileVersion: string;
    promotionPlanFingerprint: string;
  }>
>;

export type SourceObservationRejectedEvent = DomainEvent<
  "catalog.source-observation.rejected",
  Readonly<{
    reason: string;
  }>
>;

export type SourceObservationDeferredEvent = DomainEvent<
  "catalog.source-observation.deferred",
  Readonly<{
    reason: string;
    deferredAt: string;
    reviewStatus: Extract<SourceObservationStatus, "observed" | "changed">;
  }>
>;

export type SourceObservationEvent =
  | SourceObservationRecordedEvent
  | SourceObservationChangedEvent
  | SourceObservationRefreshedEvent
  | SourceObservationPayloadChunkRecordedEvent
  | SourceObservationNormalizedEvidenceChunkRecordedEvent
  | SourceObservationPromotedEvent
  | SourceObservationReferencePromotedEvent
  | SourceObservationPromotionPlanRecordedEvent
  | SourceObservationReferencePromotionPlanRecordedEvent
  | SourceObservationRejectedEvent
  | SourceObservationDeferredEvent;

export const decideSourceObservation: AggregateDecider<
  SourceObservationState,
  SourceObservationCommand,
  SourceObservationEvent
> = (state, command) => {
  switch (command.type) {
    case "RecordSourceObservation":
      assert(command.observationId.trim().length > 0, "Source observations require an ID.");
      assert(command.providerKey.trim().length > 0, "Source observations require a provider.");
      assert(command.externalKey.trim().length > 0, "Source observations require an external key.");
      assert(command.sourceRecordHash.trim().length > 0, "Source observations require a source hash.");
      assertOptionalLaunchMarker(command.syncRunId, "Catalog sync run ID");
      assert(command.sourceProfileKey.trim().length > 0, "Source observations require a source profile key.");
      assert(command.sourceProfileVersion.trim().length > 0, "Source observations require a source profile version.");
      assert(
        command.sourceMappingFingerprint.trim().length > 0,
        "Source observations require a source mapping fingerprint.",
      );
      assertLaunchProfileMarker(command.sourceProfileKey, "Source observation source profile key");
      assertLaunchProfileMarker(command.sourceProfileVersion, "Source observation source profile version");
      assertLaunchProfileMarker(command.sourceMappingFingerprint, "Source observation source mapping fingerprint");

      if (state.id !== null) {
        if (
          state.sourceRecordHash === command.sourceRecordHash &&
          state.sourceUpdatedAt === (command.sourceUpdatedAt ?? null) &&
          state.sourceProfileKey === normalizeKey(command.sourceProfileKey) &&
          state.sourceProfileVersion === command.sourceProfileVersion.trim() &&
          state.sourceMappingFingerprint === command.sourceMappingFingerprint.trim()
        ) {
          return recordSourceObservationEvents("catalog.source-observation.refreshed", {
            ...recordEventData(command),
            status: state.status,
            statusReason: state.statusReason,
            promotedCatalogItemId: state.promotedCatalogItemId,
            promotedReferenceRecordId: state.promotedReferenceRecordId,
            promotedAt: state.promotedAt,
            promotionProfileKey: state.promotionProfileKey,
            promotionProfileVersion: state.promotionProfileVersion,
            promotionPlanFingerprint: state.promotionPlanFingerprint,
          });
        }

        assert(
          state.status === "observed" || state.status === "changed" || state.status === "promoted",
          "Only observed, changed, or promoted source observations can be refreshed.",
        );

        if (state.status === "changed" || state.status === "promoted") {
          return recordSourceObservationEvents("catalog.source-observation.changed", recordEventData(command));
        }
      }

      return recordSourceObservationEvents("catalog.source-observation.recorded", recordEventData(command));
    case "PromoteSourceObservation":
      requirePromotable(state);
      requireAppliedRevision(state, command.appliedRevision);
      assert(command.catalogItemId.trim().length > 0, "Promotion requires a catalog item.");
      assert(command.promotionProfileKey.trim().length > 0, "Promotion requires a profile key.");
      assert(command.promotionProfileVersion.trim().length > 0, "Promotion requires a profile version.");
      assert(command.promotionPlanFingerprint.trim().length > 0, "Promotion requires a plan fingerprint.");
      assertLaunchProfileMarker(command.promotionProfileKey, "Promotion profile key");
      assertLaunchProfileMarker(command.promotionProfileVersion, "Promotion profile version");
      assertLaunchProfileMarker(command.promotionPlanFingerprint, "Promotion plan fingerprint");

      return [
        {
          type: "catalog.source-observation.promoted",
          data: {
            catalogItemId: command.catalogItemId.trim(),
            promotedAt: command.promotedAt,
            promotionProfileKey: normalizeKey(command.promotionProfileKey),
            promotionProfileVersion: command.promotionProfileVersion.trim(),
            promotionPlanFingerprint: command.promotionPlanFingerprint.trim(),
          },
        },
      ];
    case "PromoteSourceObservationReference":
      requirePromotable(state);
      requireAppliedRevision(state, command.appliedRevision);
      assert(command.referenceRecordId.trim().length > 0, "Reference promotion requires a reference record.");
      assert(command.promotionProfileKey.trim().length > 0, "Reference promotion requires a profile key.");
      assert(command.promotionProfileVersion.trim().length > 0, "Reference promotion requires a profile version.");
      assert(command.promotionPlanFingerprint.trim().length > 0, "Reference promotion requires a plan fingerprint.");
      assertLaunchProfileMarker(command.promotionProfileKey, "Reference promotion profile key");
      assertLaunchProfileMarker(command.promotionProfileVersion, "Reference promotion profile version");
      assertLaunchProfileMarker(command.promotionPlanFingerprint, "Reference promotion plan fingerprint");

      return [
        {
          type: "catalog.source-observation.reference-promoted",
          data: {
            referenceRecordId: command.referenceRecordId.trim(),
            promotedAt: command.promotedAt,
            promotionProfileKey: normalizeKey(command.promotionProfileKey),
            promotionProfileVersion: command.promotionProfileVersion.trim(),
            promotionPlanFingerprint: command.promotionPlanFingerprint.trim(),
          },
        },
      ];
    case "RecordSourceObservationPromotionPlan":
      assert(state.id !== null, "Source observation must be recorded first.");
      requireAppliedRevision(state, command.appliedRevision);
      assert(command.catalogItemId.trim().length > 0, "Promotion plan requires a catalog item.");
      assert(command.promotionProfileKey.trim().length > 0, "Promotion plan requires a profile key.");
      assert(command.promotionProfileVersion.trim().length > 0, "Promotion plan requires a profile version.");
      assert(command.promotionPlanFingerprint.trim().length > 0, "Promotion plan requires a fingerprint.");
      assertLaunchProfileMarker(command.promotionProfileKey, "Promotion plan profile key");
      assertLaunchProfileMarker(command.promotionProfileVersion, "Promotion plan profile version");
      assertLaunchProfileMarker(command.promotionPlanFingerprint, "Promotion plan fingerprint");

      return [
        {
          type: "catalog.source-observation.promotion-plan-recorded",
          data: {
            catalogItemId: command.catalogItemId.trim(),
            promotionProfileKey: normalizeKey(command.promotionProfileKey),
            promotionProfileVersion: command.promotionProfileVersion.trim(),
            promotionPlanFingerprint: command.promotionPlanFingerprint.trim(),
          },
        },
      ];
    case "RecordSourceObservationReferencePromotionPlan":
      assert(state.id !== null, "Source observation must be recorded first.");
      requireAppliedRevision(state, command.appliedRevision);
      assert(command.referenceRecordId.trim().length > 0, "Reference promotion plan requires a reference record.");
      assert(command.promotionProfileKey.trim().length > 0, "Reference promotion plan requires a profile key.");
      assert(command.promotionProfileVersion.trim().length > 0, "Reference promotion plan requires a profile version.");
      assert(command.promotionPlanFingerprint.trim().length > 0, "Reference promotion plan requires a fingerprint.");
      assertLaunchProfileMarker(command.promotionProfileKey, "Reference promotion plan profile key");
      assertLaunchProfileMarker(command.promotionProfileVersion, "Reference promotion plan profile version");
      assertLaunchProfileMarker(command.promotionPlanFingerprint, "Reference promotion plan fingerprint");

      return [
        {
          type: "catalog.source-observation.reference-promotion-plan-recorded",
          data: {
            referenceRecordId: command.referenceRecordId.trim(),
            promotionProfileKey: normalizeKey(command.promotionProfileKey),
            promotionProfileVersion: command.promotionProfileVersion.trim(),
            promotionPlanFingerprint: command.promotionPlanFingerprint.trim(),
          },
        },
      ];
    case "RejectSourceObservation":
      requireObserved(state);
      assert(command.reason.trim().length > 0, "Rejection requires a reason.");

      return [
        {
          type: "catalog.source-observation.rejected",
          data: {
            reason: command.reason.trim(),
          },
        },
      ];
    case "DeferSourceObservation":
      requireReviewable(state);
      assert(command.reason.trim().length > 0, "Deferral requires a reason.");

      return [
        {
          type: "catalog.source-observation.deferred",
          data: {
            reason: command.reason.trim(),
            deferredAt: command.deferredAt,
            reviewStatus: state.status,
          },
        },
      ];
    default:
      return assertNever(command);
  }
};

export const evolveSourceObservation: AggregateEvolver<SourceObservationState, SourceObservationEvent> = (
  state,
  event,
) => {
  switch (event.type) {
    case "catalog.source-observation.recorded":
      return evolveSourceObservationRecord(state, event.data, "observed", null);
    case "catalog.source-observation.changed":
      return evolveSourceObservationRecord(state, event.data, "changed", null);
    case "catalog.source-observation.refreshed":
      return {
        ...evolveSourceObservationRecord(state, event.data, event.data.status, event.data.statusReason),
        promotedCatalogItemId: event.data.promotedCatalogItemId,
        promotedReferenceRecordId: event.data.promotedReferenceRecordId ?? null,
        promotedAt: event.data.promotedAt,
        promotionProfileKey: event.data.promotionProfileKey,
        promotionProfileVersion: event.data.promotionProfileVersion,
        promotionPlanFingerprint: event.data.promotionPlanFingerprint,
      };
    case "catalog.source-observation.source-payload-chunk-recorded": {
      assert(state.id === event.data.observationId, "Source Observation payload chunk targets the active observation.");
      assert(
        state.sourceRecordHash === event.data.sourceRecordHash,
        "Source Observation payload chunk targets the active source revision.",
      );
      assert(
        state.pendingSourcePayloadChunks !== null && state.pendingSourcePayloadChunkCount !== null,
        "Source Observation payload chunk requires an active assembly.",
      );
      assert(
        event.data.chunkCount === state.pendingSourcePayloadChunkCount,
        "Source Observation payload chunk count must match its header.",
      );
      assert(
        event.data.chunkIndex === state.pendingSourcePayloadChunks.length,
        "Source Observation payload chunks must replay in order.",
      );

      const chunks = [...state.pendingSourcePayloadChunks, event.data.encodedPayload];
      if (chunks.length < event.data.chunkCount) {
        return { ...state, pendingSourcePayloadChunks: chunks };
      }

      return {
        ...state,
        sourcePayload: decodeSourceObservationPayloadChunks(chunks),
        pendingSourcePayloadChunks: null,
        pendingSourcePayloadChunkCount: null,
      };
    }
    case "catalog.source-observation.normalized-evidence-chunk-recorded": {
      assert(
        state.id === event.data.observationId,
        "Source Observation normalized evidence chunk targets the active observation.",
      );
      assert(
        state.sourceRecordHash === event.data.sourceRecordHash,
        "Source Observation normalized evidence chunk targets the active source revision.",
      );
      assert(
        state.pendingNormalizedEvidenceChunks !== null && state.pendingNormalizedEvidenceChunkCount !== null,
        "Source Observation normalized evidence chunk requires an active assembly.",
      );
      assert(
        event.data.chunkCount === state.pendingNormalizedEvidenceChunkCount,
        "Source Observation normalized evidence chunk count must match its header.",
      );
      assert(
        event.data.chunkIndex === state.pendingNormalizedEvidenceChunks.length,
        "Source Observation normalized evidence chunks must replay in order.",
      );

      const normalizedChunks = [...state.pendingNormalizedEvidenceChunks, event.data.encodedNormalizedEvidence];
      if (normalizedChunks.length < event.data.chunkCount) {
        return {
          ...state,
          pendingNormalizedEvidenceChunks: normalizedChunks,
        };
      }
      return {
        ...state,
        normalized: decodeSourceObservationPayloadChunks(normalizedChunks) as SourceObservationNormalized,
        pendingNormalizedEvidenceChunks: null,
        pendingNormalizedEvidenceChunkCount: null,
      };
    }
    case "catalog.source-observation.promoted":
      return {
        ...state,
        status: "promoted",
        promotedCatalogItemId: event.data.catalogItemId,
        promotedReferenceRecordId: null,
        promotedAt: event.data.promotedAt,
        promotionProfileKey: promotionProfileKeyFromEvent(event.data),
        promotionProfileVersion: promotionProfileVersionFromEvent(event.data),
        promotionPlanFingerprint: promotionPlanFingerprintFromEvent(event.data),
      };
    case "catalog.source-observation.reference-promoted":
      return {
        ...state,
        status: "promoted",
        promotedCatalogItemId: null,
        promotedReferenceRecordId: event.data.referenceRecordId,
        promotedAt: event.data.promotedAt,
        promotionProfileKey: promotionProfileKeyFromEvent(event.data),
        promotionProfileVersion: promotionProfileVersionFromEvent(event.data),
        promotionPlanFingerprint: promotionPlanFingerprintFromEvent(event.data),
      };
    case "catalog.source-observation.promotion-plan-recorded":
      return {
        ...state,
        promotedCatalogItemId: event.data.catalogItemId,
        promotedReferenceRecordId: null,
        promotionProfileKey: event.data.promotionProfileKey,
        promotionProfileVersion: event.data.promotionProfileVersion,
        promotionPlanFingerprint: event.data.promotionPlanFingerprint,
      };
    case "catalog.source-observation.reference-promotion-plan-recorded":
      return {
        ...state,
        promotedCatalogItemId: null,
        promotedReferenceRecordId: event.data.referenceRecordId,
        promotionProfileKey: event.data.promotionProfileKey,
        promotionProfileVersion: event.data.promotionProfileVersion,
        promotionPlanFingerprint: event.data.promotionPlanFingerprint,
      };
    case "catalog.source-observation.rejected":
      return {
        ...state,
        status: "rejected",
        statusReason: event.data.reason,
      };
    case "catalog.source-observation.deferred":
      return {
        ...state,
        status: event.data.reviewStatus,
        statusReason: event.data.reason,
      };
    default:
      return assertNever(event);
  }
};

/** The events that hold a large provider payload, and nothing else a decision or a merge reads. */
export const SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES = [
  "catalog.source-observation.source-payload-chunk-recorded",
] as const satisfies readonly SourceObservationEvent["type"][];

/**
 * Folds a history whose payload chunks were read without their content, so `sourcePayload` is always null. One
 * large set's old revisions hold megabytes for every card. The chunks are counted against their header, which is
 * enough to tell a complete revision from an incomplete one.
 */
export const evolveSourceObservationWithoutSourcePayload: AggregateEvolver<
  SourceObservationState,
  SourceObservationEvent
> = (state, event) => {
  if (event.type !== "catalog.source-observation.source-payload-chunk-recorded") {
    return { ...evolveSourceObservation(state, event), sourcePayload: null };
  }
  assert(
    state.pendingSourcePayloadChunks !== null && state.pendingSourcePayloadChunkCount !== null,
    "Source Observation payload chunk requires an active assembly.",
  );
  const chunks = [...state.pendingSourcePayloadChunks, ""];
  return chunks.length < state.pendingSourcePayloadChunkCount
    ? { ...state, pendingSourcePayloadChunks: chunks }
    : { ...state, pendingSourcePayloadChunks: null, pendingSourcePayloadChunkCount: null };
};

function requireObserved(state: SourceObservationState): void {
  assert(state.id !== null, "Source observation must be recorded first.");
  assert(state.status === "observed", "Only observed source observations can transition.");
}

function requirePromotable(state: SourceObservationState): void {
  assert(state.id !== null, "Source observation must be recorded first.");
  assert(
    state.status === "observed" || state.status === "changed",
    "Only observed or changed source observations can be promoted.",
  );
}

/** A record that an import repeats with only a newer provider date is still the same revision. */
export function isSameSourceObservationRevision(
  left: SourceObservationRevision,
  right: SourceObservationRevision,
): boolean {
  return (
    left.sourceRecordHash === right.sourceRecordHash &&
    left.sourceProfileKey === right.sourceProfileKey &&
    left.sourceProfileVersion === right.sourceProfileVersion &&
    left.sourceMappingFingerprint === right.sourceMappingFingerprint
  );
}

/**
 * A plan is proven later against the revision it was recorded after, so one of an earlier revision would block the
 * record for good, and what the import recorded since would never be applied.
 */
export function requireAppliedRevision(
  state: SourceObservationState,
  applied: SourceObservationRevision | undefined,
): void {
  if (applied && !isSameSourceObservationRevision(applied, state)) {
    throw createEventStoreError(
      "concurrency_conflict",
      "An import changed this source observation while it was being applied. Apply it again.",
    );
  }
}

function requireReviewable(state: SourceObservationState): asserts state is SourceObservationState & {
  status: "observed" | "changed";
} {
  assert(state.id !== null, "Source observation must be recorded first.");
  assert(
    state.status === "observed" || state.status === "changed",
    "Only observed or changed source observations can be deferred.",
  );
}

function recordEventData(command: RecordSourceObservationCommand): InlineSourceObservationRecordEventData {
  return {
    observationId: command.observationId,
    syncRunId: normalizeOptionalKey(command.syncRunId),
    providerKey: normalizeSourceObservationProviderKey(command.providerKey),
    externalKey: normalizeSourceObservationExternalKey(command.externalKey),
    sourceUrl: command.sourceUrl.trim(),
    languageCode: normalizeSourceObservationLanguageCode(command.languageCode),
    sourceRecordHash: command.sourceRecordHash,
    sourceUpdatedAt: command.sourceUpdatedAt ?? null,
    observedAt: command.observedAt,
    sourceProfileKey: normalizeKey(command.sourceProfileKey),
    sourceProfileVersion: command.sourceProfileVersion.trim(),
    sourceMappingFingerprint: command.sourceMappingFingerprint.trim(),
    normalized: normalizeSourceObservationNaturalKeys(command.normalized),
    sourcePayload: command.sourcePayload,
  };
}

type SourceObservationRecordEventType =
  | SourceObservationRecordedEvent["type"]
  | SourceObservationChangedEvent["type"]
  | SourceObservationRefreshedEvent["type"];

function recordSourceObservationEvents(
  type: SourceObservationRecordEventType,
  data: InlineSourceObservationRecordEventData & JsonObject,
): readonly SourceObservationEvent[] {
  if (jsonByteLength(data) <= SOURCE_OBSERVATION_INLINE_EVENT_TARGET_BYTES) {
    return [{ type, data } as SourceObservationEvent];
  }

  const { sourcePayload, ...withoutSourcePayload } = data;
  const sourcePayloadChunks = encodeSourceObservationPayloadChunks(sourcePayload);
  const headerWithoutSource = {
    ...withoutSourcePayload,
    sourcePayloadEncoding: SOURCE_OBSERVATION_PAYLOAD_ENCODING,
    sourcePayloadChunkCount: sourcePayloadChunks.length,
  } as ChunkedSourceObservationRecordEventData;
  const normalizedEvidenceChunks =
    jsonByteLength(headerWithoutSource) <= SOURCE_OBSERVATION_INLINE_EVENT_TARGET_BYTES
      ? null
      : encodeSourceObservationPayloadChunks(data.normalized);
  const { normalized: _normalized, ...withoutNormalizedEvidence } = withoutSourcePayload;
  const header = normalizedEvidenceChunks
    ? ({
        ...withoutNormalizedEvidence,
        normalizedEvidenceEncoding: SOURCE_OBSERVATION_PAYLOAD_ENCODING,
        normalizedEvidenceChunkCount: normalizedEvidenceChunks.length,
        sourcePayloadEncoding: SOURCE_OBSERVATION_PAYLOAD_ENCODING,
        sourcePayloadChunkCount: sourcePayloadChunks.length,
      } as NormalizedEvidenceChunkedSourceObservationRecordEventData)
    : headerWithoutSource;

  assert(
    jsonByteLength(header) <= SOURCE_OBSERVATION_INLINE_EVENT_TARGET_BYTES,
    "Source Observation normalized facts exceed the bounded event target.",
  );

  const normalizedChunkEvents = (normalizedEvidenceChunks ?? []).map(
    (encodedNormalizedEvidence, chunkIndex): SourceObservationNormalizedEvidenceChunkRecordedEvent => ({
      type: "catalog.source-observation.normalized-evidence-chunk-recorded",
      data: {
        observationId: data.observationId,
        sourceRecordHash: data.sourceRecordHash,
        chunkIndex,
        chunkCount: normalizedEvidenceChunks!.length,
        encodedNormalizedEvidence,
      },
    }),
  );
  const sourceChunkEvents = sourcePayloadChunks.map(
    (encodedPayload, chunkIndex): SourceObservationPayloadChunkRecordedEvent => ({
      type: "catalog.source-observation.source-payload-chunk-recorded",
      data: {
        observationId: data.observationId,
        sourceRecordHash: data.sourceRecordHash,
        chunkIndex,
        chunkCount: sourcePayloadChunks.length,
        encodedPayload,
      },
    }),
  );
  assert(
    [...normalizedChunkEvents, ...sourceChunkEvents].every(
      (event) => jsonByteLength(event.data) <= SOURCE_OBSERVATION_INLINE_EVENT_TARGET_BYTES,
    ),
    "Source Observation identifiers exceed the bounded payload-chunk event target.",
  );

  return [{ type, data: header } as SourceObservationEvent, ...normalizedChunkEvents, ...sourceChunkEvents];
}

function evolveSourceObservationRecord(
  state: SourceObservationState,
  data: SourceObservationRecordEventData,
  status: SourceObservationStatus,
  statusReason: string | null,
): SourceObservationState {
  const isNormalizedInline = "normalized" in data;
  const isSourcePayloadInline = "sourcePayload" in data;
  const hasNormalizedEvidenceChunks = "normalizedEvidenceEncoding" in data;
  const hasSourcePayloadChunks = "sourcePayloadEncoding" in data;
  return {
    ...state,
    id: data.observationId,
    syncRunId: data.syncRunId ?? null,
    providerKey: data.providerKey,
    externalKey: data.externalKey,
    sourceUrl: data.sourceUrl,
    languageCode: data.languageCode,
    sourceRecordHash: data.sourceRecordHash,
    sourceUpdatedAt: data.sourceUpdatedAt,
    observedAt: data.observedAt,
    sourceProfileKey: sourceProfileKeyFromEvent(data),
    sourceProfileVersion: sourceProfileVersionFromEvent(data),
    sourceMappingFingerprint: sourceMappingFingerprintFromEvent(data),
    normalized: isNormalizedInline ? (data.normalized as SourceObservationNormalized) : null,
    sourcePayload: isSourcePayloadInline ? (data.sourcePayload ?? null) : null,
    pendingSourcePayloadChunks: isSourcePayloadInline || !hasSourcePayloadChunks ? null : [],
    pendingSourcePayloadChunkCount:
      isSourcePayloadInline || !hasSourcePayloadChunks ? null : (data.sourcePayloadChunkCount ?? null),
    pendingNormalizedEvidenceChunks: isNormalizedInline || !hasNormalizedEvidenceChunks ? null : [],
    pendingNormalizedEvidenceChunkCount:
      isNormalizedInline || !hasNormalizedEvidenceChunks ? null : (data.normalizedEvidenceChunkCount ?? null),
    status,
    statusReason,
  };
}

function sourceProfileKeyFromEvent(data: { sourceProfileKey?: string }): string {
  return requireLaunchProfileMarker(data.sourceProfileKey, "Source observation source profile key").toLowerCase();
}

function sourceProfileVersionFromEvent(data: { sourceProfileVersion?: string }): string {
  return requireLaunchProfileMarker(data.sourceProfileVersion, "Source observation source profile version");
}

function sourceMappingFingerprintFromEvent(data: { sourceMappingFingerprint?: string }): string {
  return requireLaunchProfileMarker(data.sourceMappingFingerprint, "Source observation source mapping fingerprint");
}

function promotionProfileKeyFromEvent(data: { promotionProfileKey?: string }): string {
  return requireLaunchProfileMarker(data.promotionProfileKey, "Promotion profile key").toLowerCase();
}

function promotionProfileVersionFromEvent(data: { promotionProfileVersion?: string }): string {
  return requireLaunchProfileMarker(data.promotionProfileVersion, "Promotion profile version");
}

function promotionPlanFingerprintFromEvent(data: { promotionPlanFingerprint?: string }): string {
  return requireLaunchProfileMarker(data.promotionPlanFingerprint, "Promotion plan fingerprint");
}

function assertLaunchProfileMarker(value: string, label: string): void {
  requireLaunchProfileMarker(value, label);
}

function assertOptionalLaunchMarker(value: string | null | undefined, label: string): void {
  const marker = value?.trim();
  if (!marker) {
    return;
  }
  assert(marker.toLowerCase() !== "legacy", `${label} cannot use the retired legacy marker.`);
}

function requireLaunchProfileMarker(value: string | null | undefined, label: string): string {
  const marker = value?.trim();
  assert(marker !== undefined && marker.length > 0, `${label} is required.`);
  assert(marker.toLowerCase() !== "legacy", `${label} cannot use the retired legacy marker.`);
  return marker;
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeOptionalKey(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

export class SourceObservationNaturalKeyError extends Error {
  readonly fieldPath: string;

  constructor(fieldPath: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.fieldPath = fieldPath;
  }
}

export function normalizeSourceObservationNaturalKeys(
  normalized: SourceObservationNormalized,
): SourceObservationNormalized {
  const record = { ...(normalized as unknown as Record<string, unknown>) };

  record.languageCode = normalizeNaturalKeyLanguageCode(String(record.languageCode ?? ""), "languageCode");

  if (typeof record.setCode === "string") {
    record.setCode = normalizeSetCode(record.setCode);
  }
  if (typeof record.cardNumber === "string") {
    record.cardNumber = normalizeCardNumber(record.cardNumber);
  }

  if (normalized.mergeIdentity) {
    record.mergeIdentity = normalizeNaturalKeyJson(
      normalized.mergeIdentity as unknown as JsonObject,
      "mergeIdentity.languageCode",
    ) as JsonObject;
  }

  if (normalized.externalCatalogItemReferences) {
    record.externalCatalogItemReferences = normalizeExternalReferences(
      normalized.externalCatalogItemReferences,
      "externalCatalogItemReferences",
    );
  }
  if (normalized.externalProductReferences) {
    record.externalProductReferences = normalizeExternalReferences(
      normalized.externalProductReferences,
      "externalProductReferences",
    );
  }

  return record as unknown as SourceObservationNormalized;
}

export function normalizeSourceObservationLanguageCode(languageCode: string): string {
  return normalizeLocaleCode(languageCode);
}

function normalizeNaturalKeyLanguageCode(value: string, fieldPath: string): string {
  try {
    return normalizeSourceObservationLanguageCode(value);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new SourceObservationNaturalKeyError(fieldPath, error.message, { cause: error });
  }
}

export function normalizeSourceObservationProviderKey(providerKey: string): string {
  return providerKey.trim().toLowerCase();
}

/** External keys are provider-issued identifiers; only surrounding whitespace is discarded. */
export function normalizeSourceObservationExternalKey(externalKey: string): string {
  return externalKey.trim();
}

export function sourceObservationLinkExternalKey(languageCode: string, externalKey: string): string {
  return `${normalizeSourceObservationLanguageCode(languageCode)}:${normalizeSourceObservationExternalKey(externalKey)}`;
}

/** Apply the same natural-key rules to configured hash material without mutating source payload evidence. */
export function normalizeSourceObservationNaturalKeyJson(value: JsonValue): JsonValue {
  return normalizeNaturalKeyJson(value, "languageCode");
}

function normalizeNaturalKeyJson(value: JsonValue, languageCodePath: string): JsonValue {
  if (Array.isArray(value)) {
    return value.map((child) => normalizeNaturalKeyJson(child, languageCodePath));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  const object = value as JsonObject;
  return Object.fromEntries(
    Object.entries(object).map(([key, child]) => [key, normalizeNaturalKeyJsonEntry(key, child, languageCodePath)]),
  );
}

function normalizeNaturalKeyJsonEntry(key: string, value: JsonValue, languageCodePath: string): JsonValue {
  if (typeof value !== "string") {
    return normalizeNaturalKeyJson(value, languageCodePath);
  }

  switch (key) {
    case "setCode":
      return normalizeSetCode(value);
    case "cardNumber":
    case "collectorNumber":
      return normalizeCardNumber(value);
    case "languageCode":
      return normalizeNaturalKeyLanguageCode(value, languageCodePath);
    case "providerKey":
      return normalizeSourceObservationProviderKey(value);
    case "externalKey":
      return normalizeSourceObservationExternalKey(value);
    default:
      return value;
  }
}

function normalizeSetCode(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeCardNumber(value: string): string {
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? trimmed.replace(/^0+(?=\d)/, "") : trimmed;
}

function normalizeExternalReferences(
  references: readonly (SourceObservationExternalCatalogItemReference | SourceObservationExternalProductReference)[],
  fieldPath: string,
): readonly (SourceObservationExternalCatalogItemReference | SourceObservationExternalProductReference)[] {
  if (!Array.isArray(references)) {
    throw new SourceObservationNaturalKeyError(fieldPath, "External references must be an array.");
  }
  return references.map((reference, index) => {
    if (typeof reference?.providerKey !== "string") {
      throw new SourceObservationNaturalKeyError(
        `${fieldPath}.${index}.providerKey`,
        "External reference providerKey must be a string.",
      );
    }
    if (typeof reference.externalKey !== "string") {
      throw new SourceObservationNaturalKeyError(
        `${fieldPath}.${index}.externalKey`,
        "External reference externalKey must be a string.",
      );
    }
    return {
      ...reference,
      providerKey: normalizeSourceObservationProviderKey(reference.providerKey),
      externalKey: normalizeSourceObservationExternalKey(reference.externalKey),
    };
  });
}
