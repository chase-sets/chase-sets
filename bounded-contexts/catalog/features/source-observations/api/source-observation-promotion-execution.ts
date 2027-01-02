import { createHash } from "node:crypto";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { isDurableJobHandoffError } from "@chase-sets/platform-runtime/durable-job-store";
import { type JsonValue } from "@chase-sets/primitives/json";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogItemId, BlueprintId, CategoryId, FieldId, ReferenceRecordId } from "../../../ids";
import type { ProductAssetSet } from "../../../support/runtime-support/product-assets";
import { t } from "../ui/localization/translator";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { PromotionTargetPlan, PromotionTargetSession } from "./promotion/promotion-target-exclusion";
import { guardPromotionMaterial } from "./promotion/promotion-material-guards";
import type { CatalogPromotionCurrentItem } from "./promotion/promotion-display-identity";
import type { ProductContentServices } from "../../product-contents/api/runtime";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import {
  isLorcanaCatalogItemSourceObservationNormalized,
  isMagicCatalogItemSourceObservationNormalized,
  isOnePieceCatalogItemSourceObservationNormalized,
  isPokemonCatalogItemSourceObservationNormalized,
  isYugiohCatalogItemSourceObservationNormalized,
  type SourceObservationLorcanaSetReferenceNormalized,
  type SourceObservationMagicSetReferenceNormalized,
  type SourceObservationNormalized,
  type SourceObservationOnePieceSetReferenceNormalized,
  type SourceObservationYugiohSetReferenceNormalized,
  type SourceObservationYugiohCardPrintNormalized,
  type SourceObservationPromotionProfileEvidence,
} from "../domain/domain";
import { BoundedHttpObjectError } from "./providers/bounded-http-object";
import { normalizeTcgdexImageAsset } from "./providers/tcgdex-client";
import { isKnownPictureUrl, PictureHostRefusedError } from "./providers/picture-hosts";
import { isUnnamedTcgdexPicture } from "./providers/tcgdex/card-corrections";
import {
  approvedPromotionImageUrls,
  extractApprovedLorcanaImageEvidence,
  namesOnlyUnknownPictures,
  normalizeLorcanaImageAsset,
  normalizePromotionImageAsset,
  type FindExistingPicture,
  normalizeProductAssetSet,
  productAssetShape,
  remakeProductAssetVariants,
  type ProductAssetShape,
} from "./seeding/product-asset-normalization";
import { type PromotionAliasServices } from "./promotion/provider-promotion-alias-writer";
import { createPromotionAliasReader } from "./promotion/provider-promotion-alias-reader";
import { upsertSourceObservationAliasCandidates } from "../../alias-equivalence/read-model/projection";
import {
  type CatalogProviderIntegrationProfile,
  type CatalogProviderIntegrationProfileVersionRecord,
  type CatalogProviderProfileVersionSelector,
} from "./provider-integration-profiles";
import {
  catalogProviderSourceMappingFingerprint,
  type CatalogProviderSourceObservationMappingContract,
} from "./promotion/provider-source-observation-normalizer";
import {
  planCatalogProviderPromotionCommands,
  type CatalogProviderPromotionMode,
  type CatalogProviderPromotionPicturePlan,
  type CatalogProviderPromotionResolvedCatalogMapping,
  type CatalogProviderPromotionCommandPlanResult,
} from "./promotion/provider-promotion-command-planner";
import { showsOperatorPicture } from "./promotion/operator-picture";
import { refreshedPictureNote } from "./promotion/picture-note";
import { planAsCreated, plansWithAnyNote, planWithNote } from "./promotion/picture-note-plan";
import type { CatalogProviderDuplicatePreventionResolvedReference } from "./promotion/provider-duplicate-prevention-resolver";
import type {
  CatalogProviderIntegrationProfileVersionReader,
  SourceObservationAliasPromotion,
  RepresentativeCatalogProductAssetSource,
  SourceObservationReapplyProfileMode,
} from "./source-observation-runtime-contracts";
import { defaultSourceObservationImportProviderKeyFromVersions } from "./providers/provider-option-queries";
import {
  isActiveSourceObservationImportProfileVersion,
  createCatalogIntegrationProfileVersionResolvers,
} from "./governance/catalog-integration-control-plane-readiness";
import {
  resolvePromotionReferenceHierarchy,
  resolvePromotionReferenceHierarchyReadOnly,
  type CatalogItemPromotableSourceObservationNormalized,
} from "./source-observation-promotion-reference-hierarchy";

/**
 * Promotion evidence plus the resolved reference-record ids keyed by reference
 * type key, so promotion alias planning can resolve set/series-equivalent
 * Reference Record targets before writing alias facts.
 */
type CatalogItemPromotionResult = SourceObservationPromotionProfileEvidence &
  Readonly<{
    referenceRecordIdsByTypeKey: Readonly<Record<string, string>>;
    /** Of a plan that was not executed: its fingerprint with each picture note it may have been recorded with. */
    recordablePlanFingerprints?: readonly string[];
  }>;

export async function createCatalogDraftFromObservation(input: {
  items: CatalogItemServices;
  referenceData: ReferenceDataServices;
  productContents: ProductContentServices | null;
  deps: CatalogRuntimeDeps;
  catalogItemId: CatalogItemId;
  normalized: CatalogItemPromotableSourceObservationNormalized;
  providerKey: string;
  externalKey: string;
  providerProfile: CatalogProviderIntegrationProfile;
  providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord;
  catalogMapping: CatalogProviderPromotionResolvedCatalogMapping;
  observedAt: string;
  /** What the provider sent, which says whether it names the picture itself. */
  sourcePayload?: unknown;
  productAssetSource?: RepresentativeCatalogProductAssetSource | null;
  context: EventStoreContext;
  executeCommands?: boolean;
  targetSession?: PromotionTargetSession;
  currentItem?: CatalogPromotionCurrentItem | null;
  /** Explicit review choice; omitted or false fails closed on a degraded identity. */
  promoteAsDraft?: boolean;
}): Promise<CatalogItemPromotionResult> {
  const { targetReferenceRecordId, referenceRecordIdsByTypeKey } = await resolvePromotionReferenceHierarchy({
    deps: input.deps,
    referenceData: input.referenceData,
    profile: input.providerProfile,
    normalized: input.normalized,
    context: input.context,
  });
  const metadata = await formatCatalogItemPromotionMetadata({
    deps: input.deps,
    normalized: input.normalized,
    targetReferenceRecordId,
  });
  if (input.targetSession)
    await guardPromotionMaterial({
      deps: input.deps,
      session: input.targetSession,
      profile: input.providerProfile,
      mapping: input.catalogMapping,
      normalized: input.normalized,
      chosenReferenceRecordId: targetReferenceRecordId,
    });
  const picture = pictureToPlan(
    input,
    "create",
    await preparePromotionPicture({ ...input, ...knownPictures(input.targetSession, "create") }),
  );
  const setReferenceId =
    input.normalized.kind === "magic-card-print" ||
    input.normalized.kind === "magic-sealed-product" ||
    input.normalized.kind === "lorcana-card-print" ||
    input.normalized.kind === "lorcana-sealed-product" ||
    input.normalized.kind === "one-piece-card-print" ||
    input.normalized.kind === "one-piece-sealed-product" ||
    input.normalized.kind === "yugioh-sealed-product"
      ? targetReferenceRecordId
      : undefined;
  const planned: PlanWithoutPicture = {
    db: input.deps.db,
    currentItem: input.currentItem,
    promoteAsDraft: input.promoteAsDraft === true,
    profile: input.providerProfile,
    profileKey: input.providerProfileVersion.profileKey,
    profileVersion: input.providerProfileVersion.profileVersion,
    providerKey: input.providerKey,
    externalKey: input.externalKey,
    mode: "create",
    catalogItemId: input.catalogItemId,
    normalized: input.normalized,
    catalog: {
      blueprintId: input.catalogMapping.blueprintId,
      categoryId: input.catalogMapping.categoryId,
      fieldIds: input.catalogMapping.fieldIds,
    },
    expansionReferenceId:
      input.normalized.kind === "pokemon-card" || input.normalized.kind === "pokemon-sealed-product"
        ? targetReferenceRecordId
        : undefined,
    setReferenceId,
    metadata,
    preflight: { status: "ready" },
  };
  const plan = await planAsBound(input.targetSession, planned, picture);

  if (input.executeCommands !== false) {
    await executeCatalogItemPromotionCommandPlan({
      productContents: input.productContents,
      plan,
      context: input.context,
      targetSession: input.targetSession,
    });
  }

  return {
    ...promotionEvidenceFromPlan(plan),
    referenceRecordIdsByTypeKey,
    ...(input.executeCommands === false
      ? { recordablePlanFingerprints: recordablePlanFingerprints(plan, input.normalized) }
      : {}),
  };
}

export async function refreshCatalogItemFromObservation(input: {
  items: CatalogItemServices;
  referenceData: ReferenceDataServices;
  productContents: ProductContentServices | null;
  deps: CatalogRuntimeDeps;
  catalogItemId: CatalogItemId;
  normalized: CatalogItemPromotableSourceObservationNormalized;
  providerKey: string;
  externalKey: string;
  providerProfile: CatalogProviderIntegrationProfile;
  providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord;
  catalogMapping: CatalogProviderPromotionResolvedCatalogMapping;
  observedAt: string;
  /** What the provider sent, which says whether it names the picture itself. */
  sourcePayload?: unknown;
  productAssetSource?: RepresentativeCatalogProductAssetSource | null;
  context: EventStoreContext;
  executeCommands?: boolean;
  targetSession?: PromotionTargetSession;
  currentItem?: CatalogPromotionCurrentItem | null;
  /** Explicit review choice; omitted or false fails closed on a degraded identity. */
  promoteAsDraft?: boolean;
}): Promise<CatalogItemPromotionResult> {
  const { targetReferenceRecordId, referenceRecordIdsByTypeKey } = await resolvePromotionReferenceHierarchy({
    deps: input.deps,
    referenceData: input.referenceData,
    profile: input.providerProfile,
    normalized: input.normalized,
    context: input.context,
  });
  const metadata = await formatCatalogItemPromotionMetadata({
    deps: input.deps,
    normalized: input.normalized,
    targetReferenceRecordId,
  });
  if (input.targetSession)
    await guardPromotionMaterial({
      deps: input.deps,
      session: input.targetSession,
      profile: input.providerProfile,
      mapping: input.catalogMapping,
      normalized: input.normalized,
      chosenReferenceRecordId: targetReferenceRecordId,
    });
  const { targetSession } = input;
  const picture: PicturePlanned =
    targetSession && showsOperatorPicture(targetSession.targetId, targetSession.evidence)
      ? { productAssetSet: null, picturePlan: "kept" }
      : pictureToPlan(
          input,
          "refresh",
          await preparePromotionPicture({ ...input, ...knownPictures(targetSession, "refresh") }),
        );
  const setReferenceId =
    input.normalized.kind === "magic-card-print" ||
    input.normalized.kind === "magic-sealed-product" ||
    input.normalized.kind === "lorcana-card-print" ||
    input.normalized.kind === "lorcana-sealed-product" ||
    input.normalized.kind === "one-piece-card-print" ||
    input.normalized.kind === "one-piece-sealed-product" ||
    input.normalized.kind === "yugioh-sealed-product"
      ? targetReferenceRecordId
      : undefined;
  const planned: PlanWithoutPicture = {
    db: input.deps.db,
    promoteAsDraft: input.promoteAsDraft === true,
    profile: input.providerProfile,
    profileKey: input.providerProfileVersion.profileKey,
    profileVersion: input.providerProfileVersion.profileVersion,
    providerKey: input.providerKey,
    externalKey: input.externalKey,
    mode: "refresh",
    currentItem: input.currentItem,
    catalogItemId: input.catalogItemId,
    normalized: input.normalized,
    catalog: {
      blueprintId: input.catalogMapping.blueprintId,
      categoryId: input.catalogMapping.categoryId,
      fieldIds: input.catalogMapping.fieldIds,
    },
    expansionReferenceId:
      input.normalized.kind === "pokemon-card" || input.normalized.kind === "pokemon-sealed-product"
        ? targetReferenceRecordId
        : undefined,
    setReferenceId,
    metadata,
    preflight: { status: "ready" },
  };
  const plan = await planAsBound(input.targetSession, planned, picture);

  if (input.executeCommands !== false) {
    await executeCatalogItemPromotionCommandPlan({
      productContents: input.productContents,
      plan,
      context: input.context,
      targetSession: input.targetSession,
    });
  }

  return {
    ...promotionEvidenceFromPlan(plan),
    referenceRecordIdsByTypeKey,
    ...(input.executeCommands === false
      ? { recordablePlanFingerprints: recordablePlanFingerprints(plan, input.normalized) }
      : {}),
  };
}

/**
 * READ-ONLY promotion planning for the review preview. Runs the same validated
 * planner entry as execution (display identity resolved against the current
 * Catalog data) but provisions no Reference Records, stores no assets, and
 * executes no command. Execution always revalidates before its first write.
 */
export async function previewCatalogItemPromotionPlan(input: {
  deps: CatalogRuntimeDeps;
  catalogItemId: CatalogItemId;
  mode: "create" | "refresh";
  normalized: CatalogItemPromotableSourceObservationNormalized;
  providerKey: string;
  externalKey: string;
  providerProfile: CatalogProviderIntegrationProfile;
  providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord;
  catalogMapping: CatalogProviderPromotionResolvedCatalogMapping;
  promoteAsDraft: boolean;
  productAssetSet?: ProductAssetSet | null;
  picturePlan?: CatalogProviderPromotionPicturePlan;
  currentItem?: CatalogPromotionCurrentItem | null;
  /** See `resolvePromotionReferenceHierarchyReadOnly`. */
  projectedSetsOnly?: boolean;
}): Promise<CatalogProviderPromotionCommandPlanResult> {
  const { targetReferenceRecordId } = await resolvePromotionReferenceHierarchyReadOnly({
    deps: input.deps,
    profile: input.providerProfile,
    normalized: input.normalized,
    projectedSetsOnly: input.projectedSetsOnly,
  });
  const metadata = await formatCatalogItemPromotionMetadata({
    deps: input.deps,
    normalized: input.normalized,
    targetReferenceRecordId,
  });

  return planCatalogProviderPromotionCommands({
    db: input.deps.db,
    promoteAsDraft: input.promoteAsDraft,
    profile: input.providerProfile,
    profileKey: input.providerProfileVersion.profileKey,
    profileVersion: input.providerProfileVersion.profileVersion,
    providerKey: input.providerKey,
    externalKey: input.externalKey,
    mode: input.mode,
    currentItem: input.currentItem,
    catalogItemId: input.catalogItemId,
    normalized: input.normalized,
    catalog: {
      blueprintId: input.catalogMapping.blueprintId,
      categoryId: input.catalogMapping.categoryId,
      fieldIds: input.catalogMapping.fieldIds,
    },
    expansionReferenceId:
      input.normalized.kind === "pokemon-card" || input.normalized.kind === "pokemon-sealed-product"
        ? targetReferenceRecordId
        : undefined,
    setReferenceId: setReferenceIdFor(input.normalized, targetReferenceRecordId),
    metadata,
    productAssetSet: input.productAssetSet ?? null,
    picturePlan: input.picturePlan,
    preflight: { status: "ready" },
  });
}

function setReferenceIdFor(
  normalized: CatalogItemPromotableSourceObservationNormalized,
  targetReferenceRecordId: ReferenceRecordId,
): ReferenceRecordId | undefined {
  return promotionReferenceFieldKey(normalized.kind) === "set" ? targetReferenceRecordId : undefined;
}

/**
 * The hierarchy Reference Record duplicate prevention compares, resolved read-only exactly as the
 * executing promotion resolves its target, so a name with no reference key (Japanese
 * トリプレットビート) still finds the record existing items reference. Writes nothing.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12662
 */
export async function resolveDuplicatePreventionReference(input: {
  deps: CatalogRuntimeDeps;
  profile: CatalogProviderIntegrationProfile;
  normalized: CatalogItemPromotableSourceObservationNormalized;
  /** See `resolvePromotionReferenceHierarchyReadOnly`. */
  projectedSetsOnly?: boolean;
}): Promise<CatalogProviderDuplicatePreventionResolvedReference | undefined> {
  const typeKey = promotionReferenceFieldKey(input.normalized.kind);
  if (!typeKey) {
    return undefined;
  }
  const { targetReferenceRecordId } = await resolvePromotionReferenceHierarchyReadOnly(input);
  return { typeKey, referenceRecordId: targetReferenceRecordId };
}

/** Which mapped Catalog field receives the resolved hierarchy Reference Record for a promotable kind. */
export function promotionReferenceFieldKey(
  kind: CatalogItemPromotableSourceObservationNormalized["kind"] | SourceObservationYugiohCardPrintNormalized["kind"],
): "expansion" | "set" | null {
  switch (kind) {
    case "pokemon-card":
    case "pokemon-sealed-product":
      return "expansion";
    case "magic-card-print":
    case "magic-sealed-product":
    case "lorcana-card-print":
    case "lorcana-sealed-product":
    case "one-piece-card-print":
    case "one-piece-sealed-product":
    case "yugioh-card-print":
    case "yugioh-sealed-product":
      return "set";
    default:
      return null;
  }
}

/**
 * Build the full promotion alias services from whatever the composition root
 * injected. Only the alias command handler is required; the read side defaults
 * to the read-model over the shared `deps.db`. Returns null when alias
 * promotion was not wired so promotion writes no alias facts.
 */
export function resolveAliasPromotionServices(
  deps: CatalogRuntimeDeps,
  aliasPromotion: SourceObservationAliasPromotion | null,
): PromotionAliasServices | null {
  if (!aliasPromotion) {
    return null;
  }
  if (
    "listCandidatesForObservation" in aliasPromotion &&
    "listPublishedCatalogItemAliases" in aliasPromotion &&
    "listPublishedReferenceRecordAliases" in aliasPromotion
  ) {
    return aliasPromotion;
  }
  return {
    ...createPromotionAliasReader(deps.db),
    catalogAliasCommandHandler: aliasPromotion.catalogAliasCommandHandler,
    upsertSourceObservationAliasCandidates: (candidates, observedAt) =>
      upsertSourceObservationAliasCandidates(deps.db, candidates, observedAt),
  };
}

function promotionEvidenceFromPlan(
  plan: CatalogProviderPromotionCommandPlanResult,
): SourceObservationPromotionProfileEvidence {
  if (plan.status === "blocked") {
    throw new Error(plan.diagnostics.map((diagnostic) => diagnostic.diagnosticText).join(" "));
  }

  return {
    promotionProfileKey: plan.plan.profileKey,
    promotionProfileVersion: plan.plan.profileVersion,
    promotionPlanFingerprint: plan.plan.planFingerprint,
  };
}

/** The fingerprints a promotion of this record may have recorded for this plan, whose picture note can differ. */
export function recordablePlanFingerprints(
  planned: CatalogProviderPromotionCommandPlanResult,
  normalized: CatalogItemPromotableSourceObservationNormalized,
): readonly string[] {
  return planned.status === "planned"
    ? plansWithAnyNote(planned.plan, normalized).map(({ planFingerprint }) => planFingerprint)
    : [];
}

export function referenceDataPromotionEvidence(input: {
  providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord;
  normalized:
    | SourceObservationMagicSetReferenceNormalized
    | SourceObservationLorcanaSetReferenceNormalized
    | SourceObservationOnePieceSetReferenceNormalized
    | SourceObservationYugiohSetReferenceNormalized;
  referenceRecordId: ReferenceRecordId;
}): SourceObservationPromotionProfileEvidence {
  return {
    promotionProfileKey: input.providerProfileVersion.profileKey,
    promotionProfileVersion: input.providerProfileVersion.profileVersion,
    promotionPlanFingerprint: referenceDataPromotionPlanFingerprint(input),
  };
}

function referenceDataPromotionPlanFingerprint(input: {
  providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord;
  normalized:
    | SourceObservationMagicSetReferenceNormalized
    | SourceObservationLorcanaSetReferenceNormalized
    | SourceObservationOnePieceSetReferenceNormalized
    | SourceObservationYugiohSetReferenceNormalized;
  referenceRecordId: ReferenceRecordId;
}): string {
  const payload = {
    providerKey: input.providerProfileVersion.providerKey,
    profileKey: input.providerProfileVersion.profileKey,
    profileVersion: input.providerProfileVersion.profileVersion,
    normalizedKind: input.normalized.kind,
    referenceRecordId: input.referenceRecordId,
    setCode: input.normalized.setCode,
    setName: input.normalized.setName,
    releaseDate: input.normalized.releaseDate,
    cardCount: input.normalized.cardCount,
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`;
}

async function executeCatalogItemPromotionCommandPlan(input: {
  productContents: ProductContentServices | null;
  plan: CatalogProviderPromotionCommandPlanResult;
  context: EventStoreContext;
  targetSession?: PromotionTargetSession;
}) {
  if (input.plan.status === "blocked") {
    throw new Error(input.plan.diagnostics.map((diagnostic) => diagnostic.diagnosticText).join(" "));
  }

  if (!input.targetSession) throw new Error("promotion-target-exclusion-required");
  try {
    await input.targetSession.applyPlan(input.plan.plan, input.context);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "concurrency_conflict") throw error;
    throw createEventStoreError(
      "concurrency_conflict",
      t("catalog.features.sourceObservations.api.promotion.itemChanged"),
      { cause: error },
    );
  }

  if (input.plan.plan.productContents) {
    if (!input.productContents) {
      throw new Error("Product Contents services are required to promote reviewed Product Contents evidence.");
    }
    const replacement = input.plan.plan.productContents.replacement;
    const authoring = await input.productContents.readProductContentsAuthoringState(
      replacement.containerCatalogItemId,
      replacement.containerSelectedOptions,
    );
    await input.productContents.replaceProductContents(
      { ...replacement, expectedVersion: authoring.version },
      input.context,
    );
  }
}

/**
 * Resumes a candidate's plan that an earlier release stored before it wrote the
 * Item. The bound session folds the complete target stream and its recorded
 * executions, so only the commands its exact suffix has not committed run. Those
 * commit together under one check of every guarded stream, so an interruption
 * leaves all of them or none. Unrelated or partial suffixes refuse inside
 * `preparePlan`. A new plan is bound and applied at once by `applyPlan`.
 */
export async function executeCatalogItemPromotionCommands(input: {
  targetSession: PromotionTargetSession;
  plan: PromotionTargetPlan;
  context: EventStoreContext;
}): Promise<void> {
  const completedCommands = await input.targetSession.preparePlan(input.plan);
  const remaining = input.plan.commands.slice(completedCommands);
  if (remaining.length > 0) await input.targetSession.applyCommands(remaining, input.context);
}

async function formatCatalogItemPromotionMetadata(input: {
  deps: CatalogRuntimeDeps;
  normalized: CatalogItemPromotableSourceObservationNormalized;
  targetReferenceRecordId: ReferenceRecordId;
}): Promise<{ title: string; subtitle: string }> {
  void input.deps;
  void input.targetReferenceRecordId;
  return {
    title: input.normalized.name,
    subtitle: "",
  };
}

export function isPromotableObservationStatus(status: string): boolean {
  return status === "observed" || status === "changed" || status === "promoted";
}

export function isReviewableObservationStatus(status: string): boolean {
  return status === "observed" || status === "changed";
}

export function requirePromotionAssetPorts(input: {
  deps: CatalogRuntimeDeps;
  normalized: CatalogItemPromotableSourceObservationNormalized;
  productAssetSource?: RepresentativeCatalogProductAssetSource | null;
}) {
  if (input.productAssetSource || (input.normalized.kind === "pokemon-card" && input.normalized.imageBaseUrl)) {
    requireCatalogAssetStorage(input.deps.assetStorage);
  }
}

// A Catalog asset download, processing, or storage failure during promotion
// (docs/runbooks/catalog-asset-storage.md Failure Policy). It keeps the original
// message, so a failed outcome's reason is unchanged; the promotion catch reads
// the class to record the asset-processing-failed diagnostic code.
export class CatalogAssetStorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CatalogAssetStorageError";
  }
}

/** Whether a picture's host answered without one, which asking again would not change. */
function isMissingPicture(error: unknown): boolean {
  const cause = error instanceof CatalogAssetStorageError && error.cause instanceof Error ? error.cause.cause : null;
  return cause instanceof BoundedHttpObjectError && (cause.code === "not-found" || cause.code === "response-invalid");
}

/**
 * `refused` when the record names a picture that Catalog does not ask for, which is not the same as naming none.
 * `missing` when Catalog worked the address out and there is no picture.
 */
type PromotionPicture = Readonly<{ productAssetSet: ProductAssetSet | null; refused: boolean; missing?: true }>;

export async function normalizePromotionProductAssetSet(
  input: Parameters<typeof storePromotionProductAssetSet>[0],
): Promise<ProductAssetSet | null> {
  return (await preparePromotionPicture(input)).productAssetSet;
}

/**
 * A picture whose address is not known is left out, and the promotion goes on. So is one TCGdex does not have at an
 * address its record does not name. Any other failure stands.
 */
async function preparePromotionPicture(
  input: Parameters<typeof storePromotionProductAssetSet>[0] & Readonly<{ sourcePayload?: unknown }>,
): Promise<PromotionPicture> {
  const { normalized } = input;
  const mayBeMissing =
    normalized.kind === "pokemon-card" && isUnnamedTcgdexPicture(normalized.imageBaseUrl, input.sourcePayload);
  const picture = await withClassifiedPictureFailure(input, async (): Promise<PromotionPicture> => {
    try {
      const productAssetSet = await storePromotionProductAssetSet(input);
      return { productAssetSet, refused: !productAssetSet && namesOnlyUnknownPictures(input) };
    } catch (error) {
      if (!(error instanceof PictureHostRefusedError)) throw error;
      return { productAssetSet: null, refused: true };
    }
  }).catch((error: unknown): PromotionPicture => {
    if (mayBeMissing && isMissingPicture(error)) return { productAssetSet: null, refused: false, missing: true };
    throw error;
  });
  if (picture.refused) logPictureFailure(input, new PictureHostRefusedError());
  return picture;
}

type PicturePlanned = Readonly<{
  productAssetSet: ProductAssetSet | null;
  picturePlan?: CatalogProviderPromotionPicturePlan;
}>;
type PlanWithoutPicture = Omit<Parameters<typeof planCatalogProviderPromotionCommands>[0], keyof PicturePlanned>;

/**
 * What a promotion does about the Item's picture. An unfinished plan resumes only with its own. Without a picture of
 * its own, a refused one leaves the Item's as it is, unless the Item shows an address that is refused now.
 */
function pictureToPlan(
  input: Readonly<{
    targetSession?: PromotionTargetSession;
    providerKey: string;
    normalized: CatalogItemPromotableSourceObservationNormalized;
  }>,
  mode: "create" | "refresh",
  made: PromotionPicture,
): PicturePlanned {
  const { targetSession: session, providerKey } = input;
  const planned =
    session &&
    boundPicture(session, mode, ({ sourceHash, sourcePolicy }) =>
      made.refused || made.missing
        ? sourcePolicy.sourceProviderKey === providerKey.toLowerCase()
        : sourceHash === made.productAssetSet?.sourceHash,
    );
  if (planned) return { productAssetSet: planned };
  // The Item keeps what it shows, and a new one never shows an address that has no picture.
  if (made.missing) return { productAssetSet: null, picturePlan: "kept" };
  if (!made.refused) return { productAssetSet: made.productAssetSet };
  const item = session?.evidence.items.get(session.targetId);
  if (mode === "create") {
    // The Item already shows what the first try wrote, so repeating that plan writes nothing and finishes it. A record
    // that names any other address gets no such plan.
    return input.normalized.imageUrls.every((url) => item?.imageUrls.includes(url))
      ? { productAssetSet: null, picturePlan: "unchecked" }
      : { productAssetSet: null };
  }
  return session && showsRefusedAddress(session)
    ? { productAssetSet: item?.productAssetSets[0] ?? null }
    : { productAssetSet: null, picturePlan: "kept" };
}

/** True when the Item shows an address that a record of it named and that is on no known picture host. */
function showsRefusedAddress({ evidence, targetId }: PromotionTargetSession): boolean {
  const shown = new Set(evidence.items.get(targetId)?.imageUrls);
  return [...evidence.sources.values()].some(({ revisions }) =>
    revisions.some(
      ({ normalized, providerKey }) =>
        normalized &&
        "imageUrls" in normalized &&
        normalized.imageUrls.some((url) => shown.has(url) && !isKnownPictureUrl(providerKey, url)),
    ),
  );
}

/**
 * The plan for this picture, or the unfinished one without a picture when that is what was bound: TCGdex may have
 * added the file since. Only that plan can resume, and the next refresh adds the picture. An unfinished plan also
 * resumes with the picture note it was bound with.
 */
async function planAsBound(
  session: PromotionTargetSession | undefined,
  input: PlanWithoutPicture,
  picture: PicturePlanned,
): Promise<CatalogProviderPromotionCommandPlanResult> {
  const planOf = async (chosen: PicturePlanned) =>
    withPictureNote(await planCatalogProviderPromotionCommands({ ...input, ...chosen }), session, input, chosen);
  const plan = await planOf(picture);
  if (!session) return plan;
  const bound = new Set(resumableExecutions(session, input.mode).map(({ planFingerprint }) => planFingerprint));
  if (bound.size === 0 || (plan.status === "planned" && bound.has(plan.plan.planFingerprint))) return plan;
  const others = picture.productAssetSet
    ? [plan, await planOf({ productAssetSet: null, picturePlan: "kept" })]
    : [plan];
  for (const other of others) {
    if (other.status !== "planned") continue;
    const unfinished = plansWithAnyNote(other.plan, input.normalized).find((each) => bound.has(each.planFingerprint));
    if (unfinished) return { ...other, plan: unfinished };
  }
  return plan;
}

/** The plan with the description its Item should have now. An Item that exists already is created as it was. */
function withPictureNote(
  planned: CatalogProviderPromotionCommandPlanResult,
  session: PromotionTargetSession | undefined,
  { mode, normalized }: PlanWithoutPicture,
  { productAssetSet, picturePlan }: PicturePlanned,
): CatalogProviderPromotionCommandPlanResult {
  if (planned.status !== "planned" || normalized.kind !== "pokemon-card") return planned;
  const item = session?.evidence.items.get(session.targetId);
  const history = session?.evidence.histories.get(`catalog.item-${session.targetId}`) ?? [];
  if (mode === "create") {
    const isPictured = productAssetSet !== null || picturePlan === "unchecked";
    const plan = isPictured ? planned.plan : planWithNote(planned.plan, "");
    return { ...planned, plan: planAsCreated(plan, normalized, history) };
  }
  const isOperators = session !== undefined && showsOperatorPicture(session.targetId, session.evidence);
  const note = refreshedPictureNote(normalized, item, history, {
    shows: productAssetSet ? "records" : isOperators ? "operators" : picturePlan === "kept" ? "same" : "none",
  });
  return { ...planned, plan: planWithNote(planned.plan, note) };
}

/**
 * A later release can give the sizes of the same source other names, so a retry takes the picture of the plan it
 * resumes, whose files were all stored before it was bound.
 */
function boundPicture(
  session: PromotionTargetSession,
  mode: "create" | "refresh",
  matches: (picture: ProductAssetSet) => boolean,
): ProductAssetSet | null {
  for (const { batches } of resumableExecutions(session, mode)) {
    for (const { eventType, payload } of batches.flat()) {
      if (eventType !== "catalog.catalog-item.product-asset-sets-set") continue;
      const planned = (payload as { productAssetSets: ProductAssetSet[] }).productAssetSets.find(matches);
      if (planned) return planned;
    }
  }
  return null;
}

/**
 * The bound plans a promotion may still have to finish. A create is always a first promotion or its retry. A refresh
 * whose events the Item already holds is finished.
 */
function resumableExecutions(session: PromotionTargetSession, mode: CatalogProviderPromotionMode) {
  const itemVersion = session.evidence.histories.get(`catalog.item-${session.targetId}`)?.length ?? 0;
  return [...session.evidence.bindings.values()].flatMap((binding) => {
    const execution = binding?.execution;
    if (!execution) return [];
    const finished = itemVersion >= execution.baselineVersion + execution.batches.flat().length;
    return mode === "refresh" && finished ? [] : [execution];
  });
}

/** The Item's pictures as its stream has them, because its row can be behind, and those of its unfinished plan. */
function knownPictures(
  session: PromotionTargetSession | undefined,
  mode: "create" | "refresh",
): Pick<Parameters<typeof storePromotionProductAssetSet>[0], "currentProductAssetSets" | "findPlanned"> {
  if (!session) return {};
  return {
    currentProductAssetSets: session.evidence.items.get(session.targetId)?.productAssetSets,
    findPlanned: (sourceHash) => boundPicture(session, mode, (picture) => picture.sourceHash === sourceHash),
  };
}

/** An Item's own picture with its sizes made again from its stored source. No provider is asked. */
export async function remakePromotedPicture(input: {
  deps: CatalogRuntimeDeps;
  catalogItemId: CatalogItemId;
  current: ProductAssetSet;
  shape: ProductAssetShape;
}): Promise<ProductAssetSet> {
  const { catalogItemId, current, shape } = input;
  return withClassifiedPictureFailure({ catalogItemId, providerKey: current.sourcePolicy.sourceProviderKey }, () =>
    remakeProductAssetVariants({
      current,
      shape,
      generatedAt: new Date().toISOString(),
      assetStorage: requireCatalogAssetStorage(input.deps.assetStorage),
    }),
  );
}

async function withClassifiedPictureFailure<T>(
  picture: Readonly<{ catalogItemId: CatalogItemId; providerKey: string }>,
  prepare: () => Promise<T>,
): Promise<T> {
  try {
    return await prepare();
  } catch (error) {
    if (error instanceof CatalogAssetStorageError || isDurableJobHandoffError(error)) {
      throw error;
    }
    logPictureFailure(picture, error);
    throw new CatalogAssetStorageError(error instanceof Error ? error.message : "Catalog asset processing failed.", {
      cause: error,
    });
  }
}

// A promotion without its picture still counts as promoted, so this line is the only record of why.
// Identifiers and codes only: messages can carry a source URL.
function logPictureFailure(
  { catalogItemId, providerKey }: Readonly<{ catalogItemId: CatalogItemId; providerKey: string }>,
  error: unknown,
) {
  console.warn(
    JSON.stringify({
      operation: "catalog.promotion-picture.failed",
      catalogItemId,
      providerKey,
      errorName: error instanceof Error ? error.name : null,
      ...(error instanceof BoundedHttpObjectError ? { code: error.code, httpStatus: error.httpStatus } : {}),
    }),
  );
}

async function storePromotionProductAssetSet(input: {
  deps: CatalogRuntimeDeps;
  catalogItemId: CatalogItemId;
  normalized: CatalogItemPromotableSourceObservationNormalized | SourceObservationYugiohCardPrintNormalized;
  providerKey: string;
  providerProfile: CatalogProviderIntegrationProfile;
  observedAt: string;
  productAssetSource?: RepresentativeCatalogProductAssetSource | null;
  currentProductAssetSets?: readonly ProductAssetSet[];
  findPlanned?: (sourceHash: string) => ProductAssetSet | null;
}): Promise<ProductAssetSet | null> {
  const shape = productAssetShape(input.normalized.kind);
  const findExisting: FindExistingPicture = async (sourceHash) =>
    (input.currentProductAssetSets
      ? input.currentProductAssetSets.find((set) => set.sourceHash === sourceHash)
      : await findStoredProductAssetSetBySourceHash(input.deps.db, input.catalogItemId, sourceHash)) ??
    input.findPlanned?.(sourceHash) ??
    null;
  if (input.productAssetSource) {
    const existing = await findStoredProductAssetSetBySourceHash(
      input.deps.db,
      input.catalogItemId,
      input.productAssetSource.sourceHash,
    );
    if (existing) {
      return existing;
    }

    return normalizeProductAssetSet({
      sourceBody: input.productAssetSource.body,
      shape,
      preparedSource: input.productAssetSource.preparedSource,
      sourceContentType: input.productAssetSource.contentType,
      sourceProviderKey: input.providerKey,
      sourceUrl: input.productAssetSource.sourceUrl,
      storageBaseKey: catalogItemAssetObjectBaseKey(input.catalogItemId),
      generatedAt: input.observedAt,
      assetStorage: requireCatalogAssetStorage(input.deps.assetStorage),
    });
  }

  if (input.normalized.kind === "pokemon-card" && input.normalized.imageBaseUrl) {
    return normalizeTcgdexImageAsset({
      profile: input.providerProfile,
      imageBaseUrl: input.normalized.imageBaseUrl,
      storageBaseKey: catalogItemAssetObjectBaseKey(input.catalogItemId),
      observedAt: input.observedAt,
      fetcher: globalThis.fetch,
      assetStorage: requireCatalogAssetStorage(input.deps.assetStorage),
    });
  }

  if (input.normalized.kind === "lorcana-card-print" || input.normalized.kind === "lorcana-sealed-product") {
    const evidence = extractApprovedLorcanaImageEvidence({
      providerKey: input.providerKey,
      imageUrls: input.normalized.imageUrls,
    });
    if (evidence.status !== "current") {
      return null;
    }

    return normalizeLorcanaImageAsset({
      shape,
      providerKey: input.providerKey,
      imageUrls: evidence.imageUrls,
      observedAt: input.observedAt,
      storageBaseKey: catalogItemAssetObjectBaseKey(input.catalogItemId),
      fetcher: globalThis.fetch,
      assetStorage: requireCatalogAssetStorage(input.deps.assetStorage),
      findExisting,
    });
  }

  const [sourceUrl] = approvedPromotionImageUrls(input);
  if (!sourceUrl) return null;
  const storageBaseKey = catalogItemAssetObjectBaseKey(input.catalogItemId);
  return normalizePromotionImageAsset({
    shape,
    providerKey: input.providerKey,
    sourceUrl,
    observedAt: input.observedAt,
    storageBaseKey,
    fetcher: globalThis.fetch,
    assetStorage: requireCatalogAssetStorage(input.deps.assetStorage),
    findExisting,
  });
}

async function findStoredProductAssetSetBySourceHash(
  db: PgQueryable,
  catalogItemId: CatalogItemId,
  sourceHash: string,
): Promise<ProductAssetSet | null> {
  const result = await db.query<Readonly<{ product_asset_sets: unknown }>>(
    "SELECT product_asset_sets FROM catalog_items WHERE catalog_item_id = $1",
    [catalogItemId],
  );
  const productAssetSets = result.rows[0]?.product_asset_sets;
  if (!Array.isArray(productAssetSets)) {
    return null;
  }

  const normalizedSourceHash = sourceHash.replace(/^sha256:/, "");
  return (
    productAssetSets.find(
      (candidate): candidate is ProductAssetSet =>
        isJsonRecord(candidate) && candidate.kind === "product-image" && candidate.sourceHash === normalizedSourceHash,
    ) ?? null
  );
}

export function requireCatalogItemPromotionObservation(
  normalized: SourceObservationNormalized,
  providerKey: string,
): CatalogItemPromotableSourceObservationNormalized {
  if (
    !isPokemonCatalogItemSourceObservationNormalized(normalized) &&
    !isMagicCatalogItemSourceObservationNormalized(normalized) &&
    !isLorcanaCatalogItemSourceObservationNormalized(normalized) &&
    !isOnePieceCatalogItemSourceObservationNormalized(normalized) &&
    !isYugiohCatalogItemSourceObservationNormalized(normalized)
  ) {
    throw new Error(
      `Catalog promotion for provider '${providerKey}' requires a Catalog Item source observation. Normalized kind '${normalized.kind}' is not promotable.`,
    );
  }

  return normalized;
}

export function capitalize(value: string): string {
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}

function requireCatalogAssetStorage(assetStorage: CatalogRuntimeDeps["assetStorage"]) {
  if (!assetStorage) {
    throw new CatalogAssetStorageError("Catalog asset storage is required to promote source observation image assets.");
  }

  return assetStorage;
}

function catalogItemAssetObjectBaseKey(catalogItemId: CatalogItemId): string {
  return `catalog/items/${catalogItemId}/product-image`;
}

export async function loadCatalogItemPromotionProfile(
  deps: CatalogRuntimeDeps,
  profile: CatalogProviderIntegrationProfile,
): Promise<CatalogProviderPromotionResolvedCatalogMapping> {
  const mapping = profile.catalogFieldMapping;
  const [blueprintId, categoryId, cardNumber, cardName, expansion, rarity, cardVariant, cardIllustrator, releaseYear] =
    await Promise.all([
      requireCatalogIdByKey<BlueprintId>(deps, profile, "catalog_blueprints", "blueprint_id", mapping.blueprintKey),
      requireCatalogIdByKey<CategoryId>(deps, profile, "catalog_categories", "category_id", mapping.categoryKey),
      requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", mapping.fieldKeys.cardNumber),
      requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", mapping.fieldKeys.cardName),
      requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", mapping.fieldKeys.expansion),
      requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", mapping.fieldKeys.rarity),
      requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", mapping.fieldKeys.cardVariant),
      requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", mapping.fieldKeys.cardIllustrator),
      requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", mapping.fieldKeys.releaseYear),
    ]);

  return {
    blueprintId,
    categoryId,
    fieldIds: {
      cardNumber,
      cardName,
      expansion,
      rarity,
      cardVariant,
      cardIllustrator,
      releaseYear,
      ...(profile.normalizedObservationMapping.kind === "lorcana-card-print"
        ? {
            inkColor: await requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", "ink-color"),
          }
        : {}),
      ...(profile.normalizedObservationMapping.kind === "lorcana-card-print" ||
      profile.normalizedObservationMapping.kind === "one-piece-card-print"
        ? { finish: await requireCatalogIdByKey<FieldId>(deps, profile, "catalog_fields", "field_id", "card-variant") }
        : {}),
      ...(mapping.fieldKeys.set
        ? {
            set: await requireCatalogIdByKey<FieldId>(
              deps,
              profile,
              "catalog_fields",
              "field_id",
              mapping.fieldKeys.set,
            ),
          }
        : {}),
      ...(mapping.fieldKeys.packCount
        ? {
            packCount: await requireCatalogIdByKey<FieldId>(
              deps,
              profile,
              "catalog_fields",
              "field_id",
              mapping.fieldKeys.packCount,
            ),
          }
        : {}),
    },
  };
}

async function requireCatalogIdByKey<TId extends string>(
  deps: CatalogRuntimeDeps,
  profile: CatalogProviderIntegrationProfile,
  tableName: "catalog_blueprints" | "catalog_categories" | "catalog_fields",
  idColumnName: "blueprint_id" | "category_id" | "field_id",
  key: string,
): Promise<TId> {
  const existing = await deps.db.query<Record<string, string>>(
    `SELECT ${idColumnName} AS id FROM ${tableName} WHERE key = $1 AND status = 'active' LIMIT 1`,
    [key],
  );
  const id = existing.rows[0]?.id;
  if (!id) {
    throw new Error(
      `${profile.displayName} promotion requires active Catalog ${tableName} key '${key}'. Run the Catalog integration bootstrap first.`,
    );
  }

  return id as TId;
}

export async function requireCatalogPromotionProfileVersion(
  profileVersions: CatalogProviderIntegrationProfileVersionReader,
  providerKey: string,
  normalized: SourceObservationNormalized,
  selector?: CatalogProviderProfileVersionSelector | null,
): Promise<CatalogProviderIntegrationProfileVersionRecord> {
  const profile = selector
    ? await profileVersions.getActiveProfileVersion(providerKey, selector)
    : selectPromotionProfileVersionForNormalizedKind(await profileVersions.listProfileVersions(providerKey), {
        providerKey,
        normalizedKind: normalized.kind,
      });
  if (
    profile &&
    isActivePromotionProfileVersion(profile) &&
    profile.profile.normalizedObservationMapping.kind === normalized.kind
  ) {
    return profile;
  }

  if (profile && profile.profile.normalizedObservationMapping.kind !== normalized.kind) {
    throw new Error(
      `Provider '${providerKey}' promotion mapping '${profile.profile.normalizedObservationMapping.kind}' is not compatible with '${normalized.kind}' observations.`,
    );
  }

  throw new Error(`Provider '${providerKey}' does not support Catalog Item promotion.`);
}

export async function requireReferenceDataPromotionProfileVersion(
  profileVersions: CatalogProviderIntegrationProfileVersionReader,
  providerKey: string,
  normalized:
    | SourceObservationMagicSetReferenceNormalized
    | SourceObservationLorcanaSetReferenceNormalized
    | SourceObservationOnePieceSetReferenceNormalized
    | SourceObservationYugiohSetReferenceNormalized,
  selector?: CatalogProviderProfileVersionSelector | null,
): Promise<CatalogProviderIntegrationProfileVersionRecord> {
  const profile = selector
    ? await profileVersions.getActiveProfileVersion(providerKey, selector)
    : selectReferenceDataPromotionProfileVersionForNormalizedKind(
        await profileVersions.listProfileVersions(providerKey),
        {
          providerKey,
          normalizedKind: normalized.kind,
        },
      );
  if (
    profile &&
    isActiveReferenceDataPromotionProfileVersion(profile) &&
    profile.profile.normalizedObservationMapping.kind === normalized.kind
  ) {
    return profile;
  }

  if (profile && profile.profile.normalizedObservationMapping.kind !== normalized.kind) {
    throw new Error(
      `Provider '${providerKey}' reference promotion mapping '${profile.profile.normalizedObservationMapping.kind}' is not compatible with '${normalized.kind}' observations.`,
    );
  }

  throw new Error(`Provider '${providerKey}' does not support Reference Data promotion.`);
}

function selectPromotionProfileVersionForNormalizedKind(
  versions: readonly CatalogProviderIntegrationProfileVersionRecord[],
  input: Readonly<{ providerKey: string; normalizedKind: SourceObservationNormalized["kind"] }>,
): CatalogProviderIntegrationProfileVersionRecord | null {
  const matching = versions.filter(
    (version) =>
      version.providerKey.trim().toLowerCase() === input.providerKey.trim().toLowerCase() &&
      isActivePromotionProfileVersion(version) &&
      version.profile.normalizedObservationMapping.kind === input.normalizedKind,
  );
  if (matching.length === 0) {
    return null;
  }
  if (matching.length === 1) {
    return matching[0] ?? null;
  }

  throw new Error(
    `Catalog provider '${input.providerKey}' has multiple active promotion profile units for '${input.normalizedKind}' observations. Select a profileKey or ingestionUnitKey.`,
  );
}

function selectReferenceDataPromotionProfileVersionForNormalizedKind(
  versions: readonly CatalogProviderIntegrationProfileVersionRecord[],
  input: Readonly<{ providerKey: string; normalizedKind: SourceObservationNormalized["kind"] }>,
): CatalogProviderIntegrationProfileVersionRecord | null {
  const matching = versions.filter(
    (version) =>
      version.providerKey.trim().toLowerCase() === input.providerKey.trim().toLowerCase() &&
      isActiveReferenceDataPromotionProfileVersion(version) &&
      version.profile.normalizedObservationMapping.kind === input.normalizedKind,
  );
  if (matching.length === 0) {
    return null;
  }
  if (matching.length === 1) {
    return matching[0] ?? null;
  }

  throw new Error(
    `Catalog provider '${input.providerKey}' has multiple active reference promotion profile units for '${input.normalizedKind}' observations. Select a profileKey or ingestionUnitKey.`,
  );
}

function requireOriginalSourceProfileMarker(
  value: string | null | undefined,
  label: string,
  observationId: string,
): string {
  const marker = value?.trim();
  if (!marker || marker.toLowerCase() === "legacy") {
    throw new Error(
      `Source Observation ${observationId} is missing original ${label} and cannot be reapplied with original-source-profile mode.`,
    );
  }
  return marker;
}

export function requireIntegrationJobReapplyProfileMode(
  mode: SourceObservationReapplyProfileMode | null | undefined,
  jobId: string,
): SourceObservationReapplyProfileMode {
  if (mode === "current-active-profile" || mode === "original-source-profile") {
    return mode;
  }
  throw new Error(`Source Observation reapply job ${jobId} is missing reapply profile mode.`);
}

export function requireBulkJobReapplyProfileMode(
  mode: SourceObservationReapplyProfileMode | null | undefined,
  jobId: string,
): SourceObservationReapplyProfileMode {
  if (mode === "current-active-profile" || mode === "original-source-profile") {
    return mode;
  }
  throw new Error(`Source Observation bulk reapply job ${jobId} is missing reapply profile mode.`);
}

function isActivePromotionProfileVersion(version: CatalogProviderIntegrationProfileVersionRecord): boolean {
  return (
    version.active &&
    version.lifecycle === "active" &&
    version.profile.status === "active" &&
    version.profile.capabilities.includes("catalog-item-promotion")
  );
}

function isActiveReferenceDataPromotionProfileVersion(
  version: CatalogProviderIntegrationProfileVersionRecord,
): boolean {
  return (
    version.active &&
    version.lifecycle === "active" &&
    version.profile.status === "active" &&
    version.profile.capabilities.includes("reference-data-promotion")
  );
}

export function requireSourceObservationMappingContract(
  version: CatalogProviderIntegrationProfileVersionRecord,
): CatalogProviderSourceObservationMappingContract {
  const contract = version.executableMappingContract;
  if (!contract?.sourceObservation) {
    throw new Error(
      `Catalog provider '${version.providerKey}' profile version '${version.profileVersion}' does not have a Source Observation mapping contract.`,
    );
  }

  return contract as CatalogProviderSourceObservationMappingContract;
}

export function prepareProviderAdapterSourceObservationPayload(input: {
  payload: JsonValue;
  providerProfile: CatalogProviderIntegrationProfile;
}): Readonly<{ kind: "payload"; payload: JsonValue }> | Readonly<{ kind: "failure"; reason: string }> {
  if (input.providerProfile.connector.kind === "tcgdex-json") {
    return {
      kind: "payload",
      payload:
        isJsonRecord(input.payload) && isJsonRecord(input.payload.payload) ? input.payload.payload : input.payload,
    };
  }

  if (input.providerProfile.providerKey === "tcgplayer") {
    return { kind: "failure", reason: "TCGplayer server transport is retired; use the browser handoff." };
  }

  return { kind: "payload", payload: input.payload };
}

export async function defaultSourceObservationImportProviderKey(
  profileVersions: CatalogProviderIntegrationProfileVersionReader,
): Promise<string> {
  const activeImportProfiles = (await profileVersions.listProfileVersions()).filter(
    isActiveSourceObservationImportProfileVersion,
  );
  if (activeImportProfiles.length === 0) {
    throw new Error("No active Catalog source observation import provider is configured.");
  }

  return defaultSourceObservationImportProviderKeyFromVersions(activeImportProfiles);
}

function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Profile-version resolvers shared by every Source Observation sub-runtime.
 * Bound here because each one closes over the promotion-profile selection and
 * mapping-contract helpers declared above.
 */
export const {
  requireCatalogImportProfileVersion,
  requireCatalogImportProfileVersionForJob,
  requireCatalogReapplyActiveProfileVersion,
  requireCatalogPromotionProfileVersionForReapply,
  requireReferenceDataPromotionProfileVersionForReapply,
  snapshotCatalogProfileVersion,
  snapshotCatalogReapplyProfileVersion,
  integrationProfileSnapshotKey,
  commonProfileSnapshot,
} = createCatalogIntegrationProfileVersionResolvers({
  defaultSourceObservationImportProviderKey,
  isActivePromotionProfileVersion,
  requireCatalogPromotionProfileVersion,
  requireReferenceDataPromotionProfileVersion,
  requireOriginalSourceProfileMarker,
  sourceMappingFingerprintForProfileVersion: (version) =>
    catalogProviderSourceMappingFingerprint(requireSourceObservationMappingContract(version)),
});
