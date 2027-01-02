import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { CatalogItemCommand } from "../../../catalog-items/domain/domain";
import type { BlueprintId, CatalogItemId, CategoryId, FieldId, ReferenceRecordId } from "../../../../ids";
import type {
  CatalogMergeCandidateConflict,
  CatalogMergeCandidateConflictResolution,
  CatalogMergeCandidateExternalCatalogItemReference,
  CatalogMergeCandidateExternalProductReference,
  CatalogMergeCandidateFieldProvenance,
  CatalogMergeCandidateObservationMember,
  CatalogMergeCandidatePromotionIntent,
  CatalogMergeCandidateReviewSnapshot,
  CatalogMergeCandidateStatus,
  CatalogMergeCandidateWarning,
} from "../../domain/catalog-merge-candidate";
import type { CatalogMergeCandidateListRow } from "../../read-model/queries";
import {
  normalizeConflictResolutionValues,
  snapshotWithConflictResolutions,
} from "../../domain/catalog-merge-candidate";
import type { LocalizedTextMap } from "../../../../support/runtime-support/common";
import type { ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import {
  promoteAsDraftBypassesDegradedIdentity,
  validatePromotionDisplayIdentity,
  type CatalogPromotionCurrentItem,
  type CatalogPromotionDisplayIdentityEvidence,
  type CatalogPromotionDisplayIdentityOutcome,
} from "./promotion-display-identity";
import { promotionImageFallbackCommand } from "./promotion-image-fallback";

export type CatalogMergeCandidatePromotionMode = "create" | "refresh" | "link-existing";
export type CatalogMergeCandidatePromotionApprovalStatus = Extract<CatalogMergeCandidateStatus, "ready" | "promoted">;

export type CatalogMergeCandidatePromotionFieldMapping = Readonly<
  {
    fieldPath: string;
    fieldId: FieldId;
    required?: boolean;
  } & (
    | Readonly<{
        valueKind: "raw";
        factKey: string;
      }>
    | Readonly<{
        valueKind: "localized-text";
        factKey: string;
      }>
    | Readonly<{
        valueKind: "reference-record";
        referenceRecordId: ReferenceRecordId | null;
      }>
  )
>;

export type CatalogMergeCandidatePromotionCatalogMapping = Readonly<{
  blueprintId: BlueprintId;
  blueprintKey?: string;
  categoryId: CategoryId;
  fields: readonly CatalogMergeCandidatePromotionFieldMapping[];
}>;

export type CatalogMergeCandidatePromotionAssetPlan = Readonly<{
  imageUrls?: readonly string[];
  productAssetSets?: readonly ProductAssetSet[];
}>;

export type CatalogMergeCandidatePromotionSourceProvenance = Readonly<{
  identityFingerprint: string;
  syncRunIds: readonly string[];
  membership: readonly CatalogMergeCandidateObservationMember[];
  fieldProvenance: readonly CatalogMergeCandidateFieldProvenance[];
  warnings: readonly CatalogMergeCandidateWarning[];
  conflicts: readonly CatalogMergeCandidateConflict[];
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[];
}>;

export type CatalogMergeCandidatePromotionCandidate =
  | Readonly<{
      candidateId: string;
      status: CatalogMergeCandidateStatus;
      snapshot: CatalogMergeCandidateReviewSnapshot;
    }>
  | CatalogMergeCandidateListRow;

export type CatalogMergeCandidatePromotionPlanDiagnostic = Readonly<{
  code:
    | "candidate-not-ready"
    | "candidate-has-blocking-conflicts"
    | "ambiguous-conflict-resolution"
    | "conflicting-external-reference-level"
    | "duplicate-external-catalog-item-reference"
    | "duplicate-external-product-reference"
    | "missing-catalog-item-target"
    | "missing-create-catalog-item-id"
    | "missing-field-value"
    | "missing-reference-record-target"
    | "missing-title"
    | "external-product-reference-missing-selected-options"
    | "external-product-reference-duplicate-dimension"
    | "unsupported-promotion-intent"
    | "display-identity-unresolvable";
  path: string;
  diagnosticText: string;
  /** Structured resolver evidence; present only on `display-identity-unresolvable`. */
  displayIdentity?: CatalogPromotionDisplayIdentityEvidence;
}>;

export type PromotableCatalogItemProductChange = Readonly<{
  changeKind: CatalogMergeCandidatePromotionIntent;
  approvalStatus: CatalogMergeCandidatePromotionApprovalStatus;
  candidateId: string;
  catalogItemId: CatalogItemId;
  catalogItemFacts: JsonObject;
  fieldChanges: readonly CatalogMergeCandidatePromotionFieldChange[];
  referenceRecordLinks: readonly CatalogMergeCandidatePromotionReferenceRecordLink[];
  productMappings: readonly CatalogMergeCandidatePromotionProductMapping[];
  externalCatalogItemReferences: readonly CatalogMergeCandidateExternalCatalogItemReference[];
  externalProductReferences: readonly CatalogMergeCandidateExternalProductReference[];
  sourceProvenance: CatalogMergeCandidatePromotionSourceProvenance;
  assetPlan: CatalogMergeCandidatePromotionAssetPlan | null;
}>;

export type CatalogMergeCandidatePromotionFieldChange = Readonly<{
  fieldPath: string;
  fieldId: FieldId;
  value: JsonValue;
  provenance: readonly CatalogMergeCandidateFieldProvenance[];
}>;

export type CatalogMergeCandidatePromotionReferenceRecordLink = Readonly<{
  fieldPath: string;
  fieldId: FieldId;
  referenceRecordId: ReferenceRecordId;
  provenance: readonly CatalogMergeCandidateFieldProvenance[];
}>;

export type CatalogMergeCandidatePromotionProductMapping = Readonly<{
  providerKey: string;
  externalKey: string;
  selectedOptions: CatalogMergeCandidateExternalProductReference["selectedOptions"];
  matchedProductIds: readonly string[];
  reviewEvidence: JsonObject | null;
}>;

export type CatalogMergeCandidatePromotionCommandPlan = Readonly<{
  planKind: "catalog-merge-candidate-promotion";
  candidateId: string;
  mode: CatalogMergeCandidatePromotionMode;
  catalogItemId: CatalogItemId;
  planFingerprint: string;
  requiresReview: true;
  commands: readonly CatalogItemCommand[];
  promotableChange: PromotableCatalogItemProductChange;
  /** Resolver outcome for the complete post-plan item; bound into the fingerprint. */
  displayIdentity: CatalogPromotionDisplayIdentityOutcome;
  /** The explicit review choice this plan was validated under. */
  promoteAsDraft: boolean;
  review: Readonly<{
    commandCount: number;
    fieldChangeCount: number;
    catalogItemReferencesLinked: number;
    productReferencesLinked: number;
    provenanceEntryCount: number;
  }>;
}>;

export type CatalogMergeCandidatePromotionCommandPlanResult =
  | Readonly<{
      status: "planned";
      plan: CatalogMergeCandidatePromotionCommandPlan;
      /** Non-blocking diagnostics kept visible: the degraded identity an
       * explicit promote-as-draft choice carried. Empty for a resolved plan. */
      diagnostics: readonly CatalogMergeCandidatePromotionPlanDiagnostic[];
    }>
  | Readonly<{
      status: "blocked";
      plan: null;
      diagnostics: readonly CatalogMergeCandidatePromotionPlanDiagnostic[];
    }>;

export type CatalogMergeCandidatePromotionPlanInput = Readonly<{
  candidate: CatalogMergeCandidatePromotionCandidate;
  catalog: CatalogMergeCandidatePromotionCatalogMapping;
  createCatalogItemId?: CatalogItemId | null;
  assetPlan?: CatalogMergeCandidatePromotionAssetPlan | null;
  /** The Item's description. `null` keeps the one it has. */
  pictureNote?: string | null;
  resolvedConflicts?: readonly CatalogMergeCandidateConflictResolution[];
}>;

/**
 * The validated production planning entry. Pure command construction stays
 * internal: this entry composes the complete post-plan Catalog Item (create
 * from the proposal; refresh overlays every mutation on the current item;
 * link-existing validates the unchanged current item), awaits the display
 * identity resolver against `db`, and only then exposes commands. A degraded
 * identity blocks with a bounded `display-identity-unresolvable` diagnostic
 * unless `promoteAsDraft` is explicitly true AND the commands are draft-only.
 */
export async function planCatalogMergeCandidatePromotionCommands(
  input: CatalogMergeCandidatePromotionPlanInput &
    Readonly<{ db: PgQueryable; promoteAsDraft?: boolean; currentItem?: CatalogPromotionCurrentItem | null }>,
): Promise<CatalogMergeCandidatePromotionCommandPlanResult> {
  const constructed = constructCatalogMergeCandidatePromotionCommands(input);
  if (constructed.status === "blocked") {
    return constructed;
  }

  const validation = await validatePromotionDisplayIdentity({
    db: input.db,
    mode: constructed.mode,
    catalogItemId: constructed.catalogItemId,
    commands: constructed.commands,
    currentItem: input.currentItem,
  });
  if (validation.status === "missing-current-item") {
    return {
      status: "blocked",
      plan: null,
      diagnostics: [
        {
          code: "missing-catalog-item-target",
          path: "candidate.snapshot.matches.catalogItemId",
          diagnosticText: "Catalog Merge Candidate promotion requires the matched Catalog Item to exist.",
        },
      ],
    };
  }

  const promoteAsDraft = input.promoteAsDraft === true;
  const degradedBypassed =
    validation.diagnostic !== null &&
    promoteAsDraftBypassesDegradedIdentity({
      promoteAsDraft,
      currentItemStatus: validation.currentItemStatus,
      commands: constructed.commands,
    });
  if (validation.diagnostic && !degradedBypassed) {
    return { status: "blocked", plan: null, diagnostics: [validation.diagnostic] };
  }

  const fallback =
    constructed.mode !== "link-existing" && validation.currentItemHasNoImageFallback && input.catalog.blueprintKey
      ? promotionImageFallbackCommand(input.catalog.blueprintKey, constructed.languageCode)
      : null;
  const commands = fallback ? [...constructed.commands, fallback] : constructed.commands;
  const planFingerprint = catalogMergeCandidatePromotionPlanFingerprint({
    candidateId: constructed.candidateId,
    mode: constructed.mode,
    catalogItemId: constructed.catalogItemId,
    commands,
    fieldChanges: constructed.fieldChanges,
    promotableChange: constructed.promotableChange,
    displayIdentity: validation.outcome,
    promoteAsDraft,
  });

  return {
    status: "planned",
    plan: {
      planKind: "catalog-merge-candidate-promotion",
      candidateId: constructed.candidateId,
      mode: constructed.mode,
      catalogItemId: constructed.catalogItemId,
      planFingerprint,
      requiresReview: true,
      commands,
      promotableChange: constructed.promotableChange,
      displayIdentity: validation.outcome,
      promoteAsDraft,
      review: { ...constructed.review, commandCount: commands.length },
    },
    diagnostics: validation.diagnostic ? [validation.diagnostic] : [],
  };
}

type ConstructedCatalogMergeCandidatePromotionCommands =
  | Readonly<{
      status: "constructed";
      candidateId: string;
      mode: CatalogMergeCandidatePromotionMode;
      catalogItemId: CatalogItemId;
      languageCode: string;
      commands: readonly CatalogItemCommand[];
      fieldChanges: readonly CatalogMergeCandidatePromotionFieldChange[];
      promotableChange: PromotableCatalogItemProductChange;
      review: CatalogMergeCandidatePromotionCommandPlan["review"];
    }>
  | Extract<CatalogMergeCandidatePromotionCommandPlanResult, { status: "blocked" }>;

function constructCatalogMergeCandidatePromotionCommands(
  input: CatalogMergeCandidatePromotionPlanInput,
): ConstructedCatalogMergeCandidatePromotionCommands {
  const normalized = normalizeCandidate(input.candidate);
  const resolutionValues = normalizeConflictResolutionValues(input.resolvedConflicts ?? []);
  if (resolutionValues.status === "ambiguous") {
    return {
      status: "blocked",
      plan: null,
      diagnostics: [
        {
          code: "ambiguous-conflict-resolution",
          path: resolutionValues.fieldPath,
          diagnosticText: "Choose an explicit scalar value instead of multiple existing alternatives.",
        },
      ],
    };
  }
  const resolvedConflicts = resolutionValues.resolutions;
  const candidate = {
    ...normalized,
    snapshot: snapshotWithConflictResolutions(normalized.snapshot, resolvedConflicts),
  };
  const catalog = {
    ...input.catalog,
    fields: input.catalog.fields.filter(
      (mapping) => !keepsExistingReference(mapping, candidate.snapshot, resolvedConflicts),
    ),
  };
  const diagnostics = candidatePromotionDiagnostics(
    candidate,
    catalog,
    input.createCatalogItemId ?? null,
    resolvedConflicts,
  );
  if (diagnostics.length > 0) {
    return { status: "blocked", plan: null, diagnostics };
  }

  const mode = modeForPromotionIntent(candidate.snapshot.promotionIntent);
  const catalogItemId =
    ((candidate.snapshot.matches.catalogItemId ?? input.createCatalogItemId) as CatalogItemId) ?? null;
  if (!catalogItemId) {
    return {
      status: "blocked",
      plan: null,
      diagnostics: [
        {
          code: "missing-create-catalog-item-id",
          path: "createCatalogItemId",
          diagnosticText: "Catalog Merge Candidate create planning requires the Catalog Item id that will be created.",
        },
      ],
    };
  }

  const fieldChanges = fieldChangesForCandidate(candidate.snapshot, catalog.fields, resolvedConflicts);
  const referenceRecordLinks = referenceRecordLinksForCandidate(candidate.snapshot, catalog.fields);
  const productMappings = productMappingsForCandidate(candidate.snapshot);
  const assetPlan = normalizeAssetPlan(input.assetPlan ?? null);
  const promotableChange: PromotableCatalogItemProductChange = {
    changeKind: candidate.snapshot.promotionIntent,
    approvalStatus: promotableApprovalStatus(candidate.status),
    candidateId: candidate.candidateId,
    catalogItemId,
    catalogItemFacts: candidate.snapshot.proposedCatalogItemFacts,
    fieldChanges,
    referenceRecordLinks,
    productMappings,
    externalCatalogItemReferences: candidate.snapshot.proposedExternalCatalogItemReferences,
    externalProductReferences: candidate.snapshot.proposedExternalProductReferences,
    sourceProvenance: sourceProvenanceForCandidate(candidate.snapshot, resolvedConflicts),
    assetPlan,
  };
  const commands = catalogItemCommandsForCandidatePromotion({
    mode,
    catalogItemId,
    snapshot: candidate.snapshot,
    catalog,
    fieldChanges,
    assetPlan,
    pictureNote: input.pictureNote === undefined ? "" : input.pictureNote,
  });

  return {
    status: "constructed",
    candidateId: candidate.candidateId,
    mode,
    catalogItemId,
    commands,
    languageCode: candidate.snapshot.identity.languageCode,
    fieldChanges,
    promotableChange,
    review: {
      commandCount: commands.length,
      fieldChangeCount: fieldChanges.length,
      catalogItemReferencesLinked: candidate.snapshot.proposedExternalCatalogItemReferences.length,
      productReferencesLinked: candidate.snapshot.proposedExternalProductReferences.length,
      provenanceEntryCount: fieldChanges.reduce((total, change) => total + change.provenance.length, 0),
    },
  };
}

function keepsExistingReference(
  mapping: CatalogMergeCandidatePromotionFieldMapping,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  resolutions: readonly CatalogMergeCandidateConflictResolution[],
): boolean {
  if (mapping.valueKind !== "reference-record" || snapshot.promotionIntent === "create-catalog-item") return false;
  return snapshot.conflicts.some(
    (conflict) =>
      conflict.fieldPath === mapping.fieldPath &&
      resolutions.some(
        (resolution) =>
          resolution.conflictCode === conflict.code &&
          resolution.fieldPath === mapping.fieldPath &&
          (Array.isArray(conflict.existingValue)
            ? conflict.existingValue.some((value) => isDeepStrictEqual(resolution.chosenValue, value))
            : isDeepStrictEqual(resolution.chosenValue, conflict.existingValue)) &&
          !isDeepStrictEqual(resolution.chosenValue, conflict.proposedValue),
      ),
  );
}

function candidatePromotionDiagnostics(
  candidate: ReturnType<typeof normalizeCandidate>,
  catalog: CatalogMergeCandidatePromotionCatalogMapping,
  createCatalogItemId: CatalogItemId | null,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): CatalogMergeCandidatePromotionPlanDiagnostic[] {
  const diagnostics: CatalogMergeCandidatePromotionPlanDiagnostic[] = [];
  const snapshot = candidate.snapshot;

  if (candidate.status !== "ready" && candidate.status !== "promoted") {
    diagnostics.push({
      code: "candidate-not-ready",
      path: "candidate.status",
      diagnosticText: `Catalog Merge Candidate '${candidate.candidateId}' is ${candidate.status}; only ready or promoted candidates can produce a promotable plan.`,
    });
  }

  for (const conflict of snapshot.conflicts.filter((conflict) => conflict.severity === "blocking")) {
    const mapping = catalog.fields.find((entry) => entry.fieldPath === conflict.fieldPath);
    if (
      conflict.fieldPath &&
      /^catalogItem\.[^.]+$/.test(conflict.fieldPath) &&
      resolvedConflicts.some(
        (resolution) =>
          resolution.conflictCode === conflict.code &&
          resolution.fieldPath === conflict.fieldPath &&
          (mapping?.valueKind !== "reference-record" ||
            isDeepStrictEqual(resolution.chosenValue, conflict.proposedValue)),
      )
    )
      continue;
    diagnostics.push({
      code: "candidate-has-blocking-conflicts",
      path: conflict.fieldPath ?? "candidate.conflicts",
      diagnosticText: conflict.message,
    });
  }

  if (
    (snapshot.promotionIntent === "update-catalog-item" || snapshot.promotionIntent === "link-existing-catalog-item") &&
    !snapshot.matches.catalogItemId
  ) {
    diagnostics.push({
      code: "missing-catalog-item-target",
      path: "candidate.snapshot.matches.catalogItemId",
      diagnosticText: "Catalog Merge Candidate update planning requires exactly one matched Catalog Item.",
    });
  }

  if (
    snapshot.promotionIntent !== "create-catalog-item" &&
    snapshot.promotionIntent !== "update-catalog-item" &&
    snapshot.promotionIntent !== "link-existing-catalog-item"
  ) {
    diagnostics.push({
      code: "unsupported-promotion-intent",
      path: "candidate.snapshot.promotionIntent",
      diagnosticText: `Catalog Merge Candidate promotion intent '${snapshot.promotionIntent}' is not supported.`,
    });
  }

  if (snapshot.promotionIntent === "create-catalog-item" && !createCatalogItemId) {
    diagnostics.push({
      code: "missing-create-catalog-item-id",
      path: "createCatalogItemId",
      diagnosticText: "Catalog Merge Candidate create planning requires the Catalog Item id that will be created.",
    });
  }

  if (!candidateTitle(snapshot)) {
    diagnostics.push({
      code: "missing-title",
      path: "candidate.snapshot.proposedCatalogItemFacts.name",
      diagnosticText: "Catalog Merge Candidate promotion requires a proposed name or printed product name.",
    });
  }

  const externalCatalogItemKeys = new Set(
    snapshot.proposedExternalCatalogItemReferences.map(
      (reference) => `${reference.providerKey.trim().toLowerCase()}:${reference.externalKey.trim().toLowerCase()}`,
    ),
  );
  const duplicateExternalCatalogItemKeys = duplicateKeys(
    snapshot.proposedExternalCatalogItemReferences.map(
      (reference) => `${reference.providerKey.trim().toLowerCase()}:${reference.externalKey.trim().toLowerCase()}`,
    ),
  );
  for (const referenceKey of duplicateExternalCatalogItemKeys) {
    diagnostics.push({
      code: "duplicate-external-catalog-item-reference",
      path: "candidate.snapshot.proposedExternalCatalogItemReferences",
      diagnosticText: `External Catalog Item Reference '${referenceKey}' is proposed more than once.`,
    });
  }

  const duplicateExternalProductKeys = duplicateKeys(
    snapshot.proposedExternalProductReferences.map(
      (reference) => `${reference.providerKey.trim().toLowerCase()}:${reference.externalKey.trim().toLowerCase()}`,
    ),
  );
  for (const referenceKey of duplicateExternalProductKeys) {
    diagnostics.push({
      code: "duplicate-external-product-reference",
      path: "candidate.snapshot.proposedExternalProductReferences",
      diagnosticText: `External Product Reference '${referenceKey}' is proposed more than once.`,
    });
  }

  for (const reference of snapshot.proposedExternalProductReferences) {
    const referenceKey = `${reference.providerKey.trim().toLowerCase()}:${reference.externalKey.trim().toLowerCase()}`;
    if (externalCatalogItemKeys.has(referenceKey)) {
      diagnostics.push({
        code: "conflicting-external-reference-level",
        path: "candidate.snapshot.proposedExternalProductReferences",
        diagnosticText: `External reference '${reference.providerKey}:${reference.externalKey}' cannot be both an External Catalog Item Reference and an External Product Reference.`,
      });
    }
    if (reference.selectedOptions.length === 0) {
      diagnostics.push({
        code: "external-product-reference-missing-selected-options",
        path: `candidate.snapshot.proposedExternalProductReferences.${reference.providerKey}:${reference.externalKey}.selectedOptions`,
        diagnosticText: `External Product Reference '${reference.providerKey}:${reference.externalKey}' requires selected Options so it resolves a Product.`,
      });
    }
    const selectedDimensions = reference.selectedOptions.map((option) => option.dimensionId.trim()).filter(Boolean);
    if (new Set(selectedDimensions).size !== selectedDimensions.length) {
      diagnostics.push({
        code: "external-product-reference-duplicate-dimension",
        path: `candidate.snapshot.proposedExternalProductReferences.${reference.providerKey}:${reference.externalKey}.selectedOptions`,
        diagnosticText: `External Product Reference '${reference.providerKey}:${reference.externalKey}' has more than one selected Option for the same Dimension.`,
      });
    }
  }

  for (const mapping of catalog.fields) {
    if (mapping.valueKind === "reference-record" && mapping.required && !mapping.referenceRecordId) {
      diagnostics.push({
        code: "missing-reference-record-target",
        path: `catalog.fields.${mapping.fieldPath}.referenceRecordId`,
        diagnosticText: `Catalog Merge Candidate promotion requires a Reference Record target for '${mapping.fieldPath}'.`,
      });
    }
    if (
      mapping.valueKind !== "reference-record" &&
      mapping.required &&
      factValue(snapshot.proposedCatalogItemFacts, mapping.factKey) === null
    ) {
      diagnostics.push({
        code: "missing-field-value",
        path: `candidate.snapshot.proposedCatalogItemFacts.${mapping.factKey}`,
        diagnosticText: `Catalog Merge Candidate promotion requires proposed fact '${mapping.factKey}'.`,
      });
    }
  }

  return diagnostics;
}

function sourceProvenanceForCandidate(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): CatalogMergeCandidatePromotionSourceProvenance {
  return {
    identityFingerprint: snapshot.identityFingerprint,
    syncRunIds: [...snapshot.syncRunIds],
    membership: [...snapshot.membership],
    fieldProvenance: [...snapshot.fieldProvenance],
    warnings: [...snapshot.warnings],
    conflicts: [...snapshot.conflicts],
    resolvedConflicts: [...resolvedConflicts],
  };
}

function promotableApprovalStatus(status: CatalogMergeCandidateStatus): CatalogMergeCandidatePromotionApprovalStatus {
  if (status === "ready" || status === "promoted") {
    return status;
  }
  throw new Error(`Catalog Merge Candidate '${status}' cannot produce a promotable change.`);
}

function catalogItemCommandsForCandidatePromotion(input: {
  mode: CatalogMergeCandidatePromotionMode;
  catalogItemId: CatalogItemId;
  snapshot: CatalogMergeCandidateReviewSnapshot;
  catalog: CatalogMergeCandidatePromotionCatalogMapping;
  fieldChanges: readonly CatalogMergeCandidatePromotionFieldChange[];
  assetPlan: CatalogMergeCandidatePromotionAssetPlan | null;
  pictureNote: string | null;
}): readonly CatalogItemCommand[] {
  const commands: CatalogItemCommand[] = [];
  const title = candidateTitle(input.snapshot);
  const subtitle = candidateSubtitle(input.snapshot);

  if (input.mode === "create") {
    commands.push({
      type: "CreateCatalogItem",
      itemId: input.catalogItemId,
      languageCode: input.snapshot.identity.languageCode,
      title: localizedText(title),
      subtitle: localizedText(subtitle),
      description: localizedText(input.pictureNote ?? ""),
    });
    commands.push({
      type: "AssignBlueprintToCatalogItem",
      blueprintId: input.catalog.blueprintId,
    });
  } else if (input.mode === "refresh") {
    commands.push({
      type: "ReviseCatalogItemMetadata",
      languageCode: input.snapshot.identity.languageCode,
      title: localizedText(title),
      subtitle: localizedText(subtitle),
      ...(input.pictureNote === null ? {} : { description: localizedText(input.pictureNote) }),
    });
  }

  if (input.mode !== "link-existing") {
    for (const change of input.fieldChanges) {
      commands.push({
        type: "SetCatalogItemFieldValue",
        fieldId: change.fieldId,
        value: change.value,
      });
    }
  }

  if (input.mode === "create") {
    commands.push({
      type: "AssignCatalogItemToCategory",
      categoryId: input.catalog.categoryId,
    });
  }

  if (input.assetPlan?.imageUrls) {
    commands.push({ type: "SetCatalogItemImageUrls", imageUrls: input.assetPlan.imageUrls });
  }

  if (input.assetPlan?.productAssetSets) {
    commands.push({ type: "SetCatalogItemProductAssetSets", productAssetSets: input.assetPlan.productAssetSets });
  }

  for (const reference of input.snapshot.proposedExternalCatalogItemReferences) {
    commands.push({
      type: "LinkExternalCatalogItemReference",
      providerKey: reference.providerKey,
      externalKey: reference.externalKey,
    });
  }

  for (const reference of input.snapshot.proposedExternalProductReferences) {
    commands.push({
      type: "LinkExternalProductReference",
      providerKey: reference.providerKey,
      externalKey: reference.externalKey,
      selectedOptions: reference.selectedOptions,
    });
  }

  return commands;
}

function fieldChangesForCandidate(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  mappings: readonly CatalogMergeCandidatePromotionFieldMapping[],
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): readonly CatalogMergeCandidatePromotionFieldChange[] {
  return mappings.flatMap((mapping) => {
    const value = fieldMappingValue(snapshot.proposedCatalogItemFacts, mapping);
    if (
      value === null &&
      !resolvedConflicts.some(
        (resolution) => resolution.fieldPath === mapping.fieldPath && resolution.chosenValue === null,
      )
    ) {
      return [];
    }
    return [
      {
        fieldPath: mapping.fieldPath,
        fieldId: mapping.fieldId,
        value,
        provenance: snapshot.fieldProvenance.filter((entry) => entry.fieldPath === mapping.fieldPath),
      },
    ];
  });
}

function referenceRecordLinksForCandidate(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  mappings: readonly CatalogMergeCandidatePromotionFieldMapping[],
): readonly CatalogMergeCandidatePromotionReferenceRecordLink[] {
  return mappings.flatMap((mapping) => {
    if (mapping.valueKind !== "reference-record" || !mapping.referenceRecordId) {
      return [];
    }
    return [
      {
        fieldPath: mapping.fieldPath,
        fieldId: mapping.fieldId,
        referenceRecordId: mapping.referenceRecordId,
        provenance: snapshot.fieldProvenance.filter((entry) => entry.fieldPath === mapping.fieldPath),
      },
    ];
  });
}

function productMappingsForCandidate(
  snapshot: CatalogMergeCandidateReviewSnapshot,
): readonly CatalogMergeCandidatePromotionProductMapping[] {
  return snapshot.proposedExternalProductReferences.map((reference) => ({
    providerKey: reference.providerKey,
    externalKey: reference.externalKey,
    selectedOptions: reference.selectedOptions,
    matchedProductIds: [...snapshot.matches.productIds],
    reviewEvidence: reference.reviewEvidence,
  }));
}

function fieldMappingValue(facts: JsonObject, mapping: CatalogMergeCandidatePromotionFieldMapping): JsonValue | null {
  if (mapping.valueKind === "reference-record") {
    return mapping.referenceRecordId ? { referenceId: mapping.referenceRecordId } : null;
  }

  const value = factValue(facts, mapping.factKey);
  if (value === null) {
    return null;
  }

  return mapping.valueKind === "localized-text" && typeof value === "string" ? localizedJsonText(value) : value;
}

function factValue(facts: JsonObject, factKey: string): JsonValue | null {
  const value = facts[factKey];
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : null;
  }
  return value === undefined ? null : value;
}

function modeForPromotionIntent(intent: CatalogMergeCandidatePromotionIntent): CatalogMergeCandidatePromotionMode {
  switch (intent) {
    case "create-catalog-item":
      return "create";
    case "update-catalog-item":
      return "refresh";
    case "link-existing-catalog-item":
      return "link-existing";
  }
}

function normalizeCandidate(candidate: CatalogMergeCandidatePromotionCandidate): Readonly<{
  candidateId: string;
  status: CatalogMergeCandidateStatus;
  snapshot: CatalogMergeCandidateReviewSnapshot;
}> {
  if ("snapshot" in candidate) {
    return {
      candidateId: candidate.candidateId,
      status: candidate.status,
      snapshot: candidate.snapshot,
    };
  }

  return {
    candidateId: candidate.candidate_id,
    status: candidate.status,
    snapshot: {
      identityFingerprint: candidate.identity_fingerprint,
      syncRunIds: candidate.sync_run_ids_json,
      identity: candidate.identity_json,
      membership: [],
      matches: {
        catalogItemId: candidate.matched_catalog_item_id,
        productIds: candidate.matched_product_ids_json,
      },
      proposedCatalogItemFacts: asJsonObject(candidate.proposed_catalog_item_facts_json),
      proposedExternalCatalogItemReferences: candidate.proposed_external_catalog_item_references_json,
      proposedExternalProductReferences: candidate.proposed_external_product_references_json,
      conflicts: candidate.conflicts_json,
      warnings: candidate.warnings_json,
      fieldProvenance: candidate.field_provenance_json,
      promotionIntent: candidate.promotion_intent,
    },
  };
}

function candidateTitle(snapshot: CatalogMergeCandidateReviewSnapshot): string {
  return stringFact(snapshot.proposedCatalogItemFacts.name) ?? snapshot.identity.scopeRecordId;
}

function candidateSubtitle(snapshot: CatalogMergeCandidateReviewSnapshot): string {
  const parts = [
    stringFact(snapshot.proposedCatalogItemFacts.setName) ??
      stringFact(snapshot.proposedCatalogItemFacts.expansionName),
    snapshot.identity.collectorNumber,
  ].flatMap((value) => (value?.trim() ? [value.trim()] : []));
  return parts.join(" #");
}

function normalizeAssetPlan(
  assetPlan: CatalogMergeCandidatePromotionAssetPlan | null,
): CatalogMergeCandidatePromotionAssetPlan | null {
  if (!assetPlan) {
    return null;
  }
  return {
    ...(assetPlan.imageUrls ? { imageUrls: [...assetPlan.imageUrls] } : {}),
    ...(assetPlan.productAssetSets ? { productAssetSets: [...assetPlan.productAssetSets] } : {}),
  };
}

function asJsonObject(value: JsonValue): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function stringFact(value: JsonValue | undefined): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function duplicateKeys(keys: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const key of keys.filter(Boolean)) {
    if (seen.has(key)) {
      duplicates.add(key);
      continue;
    }
    seen.add(key);
  }
  return [...duplicates].sort();
}

function localizedText(value: string): LocalizedTextMap {
  return {
    defaultLocale: "en",
    values: {
      en: value,
    },
  };
}

function localizedJsonText(value: string): JsonObject {
  return localizedText(value) as unknown as JsonObject;
}

export function catalogMergeCandidatePromotionPlanFingerprint(input: {
  candidateId: string;
  mode: CatalogMergeCandidatePromotionMode;
  catalogItemId: CatalogItemId;
  commands: readonly CatalogItemCommand[];
  fieldChanges: readonly CatalogMergeCandidatePromotionFieldChange[];
  promotableChange: PromotableCatalogItemProductChange;
  /** Resolver hash/version/outcome: any resolver-input change re-plans. */
  displayIdentity: CatalogPromotionDisplayIdentityOutcome;
  promoteAsDraft: boolean;
}): string {
  return `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        candidateId: input.candidateId,
        mode: input.mode,
        catalogItemId: input.catalogItemId,
        commands: input.commands,
        fieldChanges: input.fieldChanges,
        promotableChange: input.promotableChange,
        displayIdentity: input.displayIdentity,
        promoteAsDraft: input.promoteAsDraft,
      }),
    )
    .digest("hex")}`;
}
