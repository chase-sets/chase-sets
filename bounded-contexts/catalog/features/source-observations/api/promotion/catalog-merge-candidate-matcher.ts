import { createHash } from "node:crypto";
import { t } from "../../ui/localization/translator";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type {
  CatalogMergeCandidateConflict,
  CatalogMergeCandidateExternalCatalogItemReference,
  CatalogMergeCandidateExternalProductReference,
  CatalogMergeCandidateFieldProvenance,
  CatalogMergeCandidateIdentity,
  CatalogMergeCandidateObservationMember,
  CatalogMergeCandidateReviewSnapshot,
  CatalogMergeCandidateSelectedOptionReference,
  CatalogMergeCandidateWarning,
} from "../../domain/catalog-merge-candidate";
import type {
  SourceObservationExternalCatalogItemReference,
  SourceObservationExternalProductReference,
  SourceObservationNormalized,
} from "../../domain/domain";
import type { SourceObservationListRow } from "../../read-model/queries";
import type { ProviderScopeMappingRow } from "../../../provider-scope-mapping/read-model/queries";
import { releaseDateSource } from "../providers/release-date-source";
import { unknownFinishVariantKey } from "../providers/tcgdex/card-corrections";

export type CatalogMergeCandidateMatchResult = Readonly<{
  candidateId: string;
  snapshot: CatalogMergeCandidateReviewSnapshot;
}>;

export type CatalogMergeCandidateMatchExclusion = Readonly<{
  observationId: string;
  providerKey: string;
  unitKey: string | null;
  code: "unmapped-provider-scope" | "ambiguous-provider-scope" | "invalid-merge-identity" | "finish-held-by-review";
  reason: string;
  matchingScopeRecordIds: readonly string[];
}>;

export type CatalogMergeCandidateMatchBatch = Readonly<{
  candidates: readonly CatalogMergeCandidateMatchResult[];
  exclusions: readonly CatalogMergeCandidateMatchExclusion[];
}>;

/** The finish a reviewed candidate was decided under, for a member whose provider now states another one. */
export type HeldFinish = Readonly<{
  candidateId: string;
  variantKey: string | null;
  /** Every member of that candidate, so its own are told from another print of the held finish. */
  memberIds: ReadonlySet<string>;
}>;

type CandidateFieldKey =
  | "name"
  | "setName"
  | "expansionName"
  | "collectorNumber"
  | "rarity"
  | "releaseDate"
  | "releaseYear"
  | "productLineName"
  | "productForm"
  | "barcode";

type CandidateFieldSpec = Readonly<{
  factKey: CandidateFieldKey;
  fieldPath: string;
}>;

export type MergeCandidateFieldValue = Readonly<{
  value: JsonValue;
  fromFallback: boolean;
}>;

type CatalogMergeCandidateConflictInput = Readonly<{
  code: string;
  message: string;
  fieldPath: string | null;
  observationIds: readonly string[];
  existingValue: JsonValue;
  proposedValue: JsonValue;
}>;

const CANDIDATE_FIELD_SPECS: readonly CandidateFieldSpec[] = [
  {
    factKey: "name",
    fieldPath: "catalogItem.name",
  },
  {
    factKey: "setName",
    fieldPath: "catalogItem.setName",
  },
  {
    factKey: "expansionName",
    fieldPath: "catalogItem.expansionName",
  },
  {
    factKey: "collectorNumber",
    fieldPath: "catalogItem.collectorNumber",
  },
  {
    factKey: "rarity",
    fieldPath: "catalogItem.rarity",
  },
  {
    factKey: "releaseDate",
    fieldPath: "catalogItem.releaseDate",
  },
  {
    factKey: "releaseYear",
    fieldPath: "catalogItem.releaseYear",
  },
  {
    factKey: "productLineName",
    fieldPath: "catalogItem.productLineName",
  },
  {
    factKey: "productForm",
    fieldPath: "catalogItem.productForm",
  },
  {
    factKey: "barcode",
    fieldPath: "catalogItem.barcode",
  },
];

export function extractMergeCandidateFieldValue(
  factKey: string,
  row: Pick<SourceObservationListRow, "normalized">,
  identity: CatalogMergeCandidateIdentity,
): MergeCandidateFieldValue | null {
  const value = (() => {
    switch (factKey) {
      case "name":
        return stringFact(row.normalized.name);
      case "setName":
        return stringFact(row.normalized.setName) ?? stringFact(row.normalized.expansionName);
      case "expansionName":
        return stringFact(row.normalized.expansionName);
      case "collectorNumber":
        return stringFact(row.normalized.cardNumber)
          ? { value: stringFact(row.normalized.cardNumber)!, fromFallback: false }
          : identity.collectorNumber
            ? { value: identity.collectorNumber, fromFallback: true }
            : null;
      case "rarity":
        return stringFact(valueAt(row.normalized, "rarity"));
      case "releaseDate":
        return stringFact(valueAt(row.normalized, "releaseDate"));
      case "releaseYear":
        return numberFact(valueAt(row.normalized, "releaseYear"));
      case "productLineName":
        return stringFact(valueAt(row.normalized, "productLineName"));
      case "productForm":
        return (
          stringFact(valueAt(row.normalized, "sealedProductForm")) ??
          stringFact(valueAt(row.normalized, "productForm")) ??
          stringFact(row.normalized.kind)
        );
      case "barcode":
        return stringFact(valueAt(row.normalized, "barcode"));
      default:
        return null;
    }
  })();
  if (value === null || value === undefined || value === "") {
    if (factKey === "productForm" && identity.productForm) {
      return { value: identity.productForm, fromFallback: true };
    }
    if (factKey === "barcode" && identity.barcode) {
      return { value: identity.barcode, fromFallback: true };
    }
    return null;
  }
  if (typeof value === "object" && "value" in value && "fromFallback" in value) {
    return value;
  }
  return { value: value as JsonValue, fromFallback: false };
}

export function mergeCandidateFieldValuesEqual(left: JsonValue, right: JsonValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The entries whose values must agree. A set's release date or year gives way to a different one
 * that is the card's own; every other value competes.
 */
export function competingMergeCandidateFieldEntries<
  T extends Readonly<{
    providerKey: string;
    row: Pick<SourceObservationListRow, "normalized">;
    value: JsonValue;
  }>,
>(factKey: string, entries: readonly T[]): readonly T[] {
  if (factKey !== "releaseDate" && factKey !== "releaseYear") return entries;
  const sourceOf = (entry: T) => releaseDateSource(entry.providerKey, entry.row.normalized.kind);
  const own = entries.filter((entry) => sourceOf(entry) === "own");
  if (own.length === 0) return entries;
  return entries.filter(
    (entry) => sourceOf(entry) !== "set" || own.some(({ value }) => mergeCandidateFieldValuesEqual(value, entry.value)),
  );
}

export function buildCatalogMergeCandidatesFromObservations(
  observations: readonly SourceObservationListRow[],
  input: {
    addedAt: string;
    acceptedScopeMappings: readonly ProviderScopeMappingRow[];
    providerUnitKeyByObservationId: Readonly<Record<string, string>>;
    heldFinishByObservationId?: ReadonlyMap<string, HeldFinish>;
  },
): CatalogMergeCandidateMatchBatch {
  const heldFinishes = input.heldFinishByObservationId ?? new Map<string, HeldFinish>();
  const resolved = withoutHeldFinishes(
    observations.map((observation) =>
      toMatchableObservation(
        observation,
        input.providerUnitKeyByObservationId[observation.observation_id] ?? null,
        input.acceptedScopeMappings,
        heldFinishes.get(observation.observation_id),
      ),
    ),
    heldFinishes,
  );
  const eligible = resolved
    .flatMap((result) => ("match" in result ? [result.match] : []))
    .sort((left, right) => left.row.observation_id.localeCompare(right.row.observation_id));
  const exclusions = resolved
    .flatMap((result) => ("exclusion" in result ? [result.exclusion] : []))
    .sort((left, right) => left.observationId.localeCompare(right.observationId));
  if (eligible.length === 0) {
    return { candidates: [], exclusions };
  }

  return {
    candidates: connectedGroups(setAsideSharedReferences(eligible))
      .map((group) => candidateFromGroup(group, input.addedAt))
      .sort((left, right) => left.candidateId.localeCompare(right.candidateId)),
    exclusions,
  };
}

type MatchResolution = Readonly<
  { match: MatchableObservation; unitKey: string | null } | { exclusion: CatalogMergeCandidateMatchExclusion }
>;

/**
 * A provider can move a card's own record to another finish and record the old one anew. The reviewed
 * candidate keeps the old finish with the record it was decided on, so the new record waits.
 */
function withoutHeldFinishes(
  resolved: readonly MatchResolution[],
  heldFinishes: ReadonlyMap<string, HeldFinish>,
): readonly MatchResolution[] {
  const holders = resolved.flatMap((result) => {
    const held = "match" in result ? heldFinishes.get(result.match.row.observation_id) : undefined;
    return "match" in result && held ? [{ match: result.match, held }] : [];
  });
  if (holders.length === 0) return resolved;
  return resolved.map((result) => {
    if (!("match" in result)) return result;
    const { row, identity, identityFingerprint } = result.match;
    const waits = holders.some(
      ({ match, held }) =>
        match.identityFingerprint === identityFingerprint &&
        match.row.provider_key === row.provider_key &&
        !held.memberIds.has(row.observation_id),
    );
    return waits
      ? {
          exclusion: {
            observationId: row.observation_id,
            providerKey: row.provider_key,
            unitKey: result.unitKey,
            code: "finish-held-by-review",
            reason: "A reviewed Catalog Merge Candidate holds this finish with a record that now states another one.",
            matchingScopeRecordIds: [identity.scopeRecordId],
          },
        }
      : result;
  });
}

type MatchableObservation = Readonly<{
  row: SourceObservationListRow;
  identity: CatalogMergeCandidateIdentity;
  identityFingerprint: string;
  externalCatalogItemReferences: readonly CatalogMergeCandidateExternalCatalogItemReference[];
  /** Ids a provider gives to different cards. They only warn; matching and proposals leave them out. */
  sharedCatalogItemReferences: readonly CatalogMergeCandidateExternalCatalogItemReference[];
  externalProductReferences: readonly CatalogMergeCandidateExternalProductReference[];
}>;

function setAsideSharedReferences(observations: readonly MatchableObservation[]): readonly MatchableObservation[] {
  const carriersByReference = new Map<string, Map<string, SourceObservationNormalized[]>>();
  for (const { row, externalCatalogItemReferences } of observations) {
    const providerKey = row.provider_key.trim().toLowerCase();
    for (const reference of externalCatalogItemReferences) {
      const byProvider = carriersByReference.get(catalogItemReferenceKey(reference)) ?? new Map();
      byProvider.set(providerKey, [...(byProvider.get(providerKey) ?? []), row.normalized]);
      carriersByReference.set(catalogItemReferenceKey(reference), byProvider);
    }
  }
  const isShared = (reference: CatalogMergeCandidateExternalCatalogItemReference) =>
    [...carriersByReference.get(catalogItemReferenceKey(reference))!.values()].some(describesDifferentCards);
  return observations.map((observation) => ({
    ...observation,
    externalCatalogItemReferences: observation.externalCatalogItemReferences.filter(
      (reference) => !isShared(reference),
    ),
    sharedCatalogItemReferences: observation.externalCatalogItemReferences.filter(isShared),
  }));
}

function toMatchableObservation(
  row: SourceObservationListRow,
  unitKey: string | null,
  acceptedScopeMappings: readonly ProviderScopeMappingRow[],
  held: HeldFinish | undefined,
): MatchResolution {
  const scopeResolution = resolveScopeRecord(row, unitKey, acceptedScopeMappings);
  if (!("scopeRecordId" in scopeResolution)) {
    return { exclusion: scopeResolution };
  }

  const stated = candidateIdentityFor(row.normalized, scopeResolution.scopeRecordId);
  const identity = stated && held ? { ...stated, variantKey: held.variantKey } : stated;
  if (!identity) {
    return {
      exclusion: {
        observationId: row.observation_id,
        providerKey: row.provider_key,
        unitKey,
        code: "invalid-merge-identity",
        reason: "Source Observation is missing the language required for Catalog Merge Candidate identity.",
        matchingScopeRecordIds: [scopeResolution.scopeRecordId],
      },
    };
  }

  return {
    match: {
      row,
      identity,
      identityFingerprint: catalogMergeCandidateFingerprint(
        identity,
        distinguishingSealedProductName(row.normalized, identity),
      ),
      externalCatalogItemReferences: normalizeExternalCatalogItemReferences(
        row.normalized.externalCatalogItemReferences,
      ),
      sharedCatalogItemReferences: [],
      externalProductReferences: normalizeExternalProductReferences([
        ...(row.normalized.externalProductReferences ?? []),
        ...((row.normalized.kind === "provider-product" ? row.normalized.skuReferences : []) ?? []),
      ]),
    },
    unitKey,
  };
}

function candidateFromGroup(group: readonly MatchableObservation[], addedAt: string): CatalogMergeCandidateMatchResult {
  const representative = group[0];
  if (!representative) {
    throw new Error("Catalog Merge Candidate matching requires at least one observation.");
  }
  const identity = representative.identity;
  const syncRunIds = sortedUnique(group.flatMap((entry) => entry.row.sync_run_id ?? []));
  const membership = group.map(
    (entry): CatalogMergeCandidateObservationMember => ({
      observationId: entry.row.observation_id,
      syncRunId: entry.row.sync_run_id,
      providerKey: entry.row.provider_key,
      externalKey: entry.row.external_key,
      sourceRecordHash: entry.row.source_record_hash,
      sourceProfileKey: entry.row.source_profile_key,
      sourceProfileVersion: entry.row.source_profile_version,
      sourceMappingFingerprint: entry.row.source_mapping_fingerprint,
      observedAt: entry.row.observed_at,
      addedAt,
    }),
  );
  const fieldProjection = projectCandidateFields(group, identity);
  const externalCatalogItemReferences = uniqueBy(
    group.flatMap((entry) => entry.externalCatalogItemReferences),
    (reference) => `${reference.providerKey}:${reference.externalKey}`,
  );
  const externalProductReferences = uniqueBy(
    group.flatMap((entry) => entry.externalProductReferences),
    (reference) => `${reference.providerKey}:${reference.externalKey}`,
  );
  const identityConflicts = conflictingIdentities(group);
  const referenceConflicts = repeatedExternalCatalogReferences(group);
  const matchedCatalogItemIds = sortedUnique(group.flatMap((entry) => entry.row.promoted_catalog_item_id ?? []));
  const matchConflicts =
    matchedCatalogItemIds.length <= 1
      ? []
      : [
          conflict({
            code: "multiple-existing-catalog-items",
            message: t(
              "catalog.features.sourceObservations.api.catalogMergeCandidateMatcher.conflict.multipleExistingCatalogItems",
            ),
            fieldPath: "matches.catalogItemId",
            observationIds: group.map((entry) => entry.row.observation_id),
            existingValue: matchedCatalogItemIds,
            proposedValue: matchedCatalogItemIds[0] ?? null,
          }),
        ];

  const snapshot: CatalogMergeCandidateReviewSnapshot = {
    identityFingerprint: representative.identityFingerprint,
    syncRunIds,
    identity,
    membership,
    matches: {
      catalogItemId: matchedCatalogItemIds.length === 1 ? (matchedCatalogItemIds[0] ?? null) : null,
      productIds: [],
    },
    proposedCatalogItemFacts: fieldProjection.facts,
    proposedExternalCatalogItemReferences: externalCatalogItemReferences,
    proposedExternalProductReferences: externalProductReferences,
    conflicts: [
      ...identityConflicts,
      ...unknownFinishes(group),
      ...fieldProjection.conflicts,
      ...referenceConflicts,
      ...matchConflicts,
    ],
    warnings: [...fieldProjection.warnings, ...sharedReferenceWarnings(group)],
    fieldProvenance: fieldProjection.provenance,
    promotionIntent: matchedCatalogItemIds.length === 1 ? "update-catalog-item" : "create-catalog-item",
  };

  return {
    candidateId: catalogMergeCandidateIdForFingerprint(representative.identityFingerprint),
    snapshot,
  };
}

function connectedGroups(observations: readonly MatchableObservation[]): readonly MatchableObservation[][] {
  const parent = new Map<string, string>();
  const byObservationId = new Map(observations.map((observation) => [observation.row.observation_id, observation]));
  for (const observation of observations) {
    parent.set(observation.row.observation_id, observation.row.observation_id);
  }

  connectByKey(observations, parent, (observation) => [`identity:${observation.identityFingerprint}`]);
  connectByKey(observations, parent, (observation) =>
    observation.externalCatalogItemReferences.map((reference) => `external:${catalogItemReferenceKey(reference)}`),
  );

  const groups = new Map<string, MatchableObservation[]>();
  for (const observation of observations) {
    const root = find(parent, observation.row.observation_id);
    groups.set(root, [...(groups.get(root) ?? []), observation]);
  }

  return [...groups.values()].map((group) =>
    group.sort((left, right) => left.row.observation_id.localeCompare(right.row.observation_id)),
  );
}

function connectByKey(
  observations: readonly MatchableObservation[],
  parent: Map<string, string>,
  keysFor: (observation: MatchableObservation) => readonly string[],
): void {
  const firstByKey = new Map<string, string>();
  for (const observation of observations) {
    for (const key of keysFor(observation)) {
      const existing = firstByKey.get(key);
      if (existing) {
        union(parent, existing, observation.row.observation_id);
      } else {
        firstByKey.set(key, observation.row.observation_id);
      }
    }
  }
}

function projectCandidateFields(
  group: readonly MatchableObservation[],
  identity: CatalogMergeCandidateIdentity,
): Readonly<{
  facts: JsonObject;
  conflicts: readonly CatalogMergeCandidateConflict[];
  warnings: readonly CatalogMergeCandidateWarning[];
  provenance: readonly CatalogMergeCandidateFieldProvenance[];
}> {
  const facts: Record<string, JsonValue> = {};
  const conflicts: CatalogMergeCandidateConflict[] = [];
  const warnings: CatalogMergeCandidateWarning[] = [];
  const provenance: CatalogMergeCandidateFieldProvenance[] = [];

  for (const spec of CANDIDATE_FIELD_SPECS) {
    const entries = group.flatMap((entry) => {
      const extracted = extractMergeCandidateFieldValue(spec.factKey, entry.row, identity);
      return !extracted ? [] : [{ entry, row: entry.row, providerKey: entry.row.provider_key, value: extracted.value }];
    });
    const competing = competingMergeCandidateFieldEntries(spec.factKey, entries);
    const first = competing[0];
    if (!first) {
      continue;
    }
    facts[spec.factKey] = first.value;
    provenance.push(provenanceEntry(spec.fieldPath, first.value, first.entry, entries.length === 1 ? "exact" : "high"));
    const distinctValues = uniqueJsonValues(competing.map((entry) => entry.value));
    if (distinctValues.length > 1) {
      conflicts.push(
        conflict({
          code: `${spec.factKey}-mismatch`,
          message: t("catalog.features.sourceObservations.api.catalogMergeCandidateMatcher.conflict.fieldMismatch", {
            field: spec.factKey,
          }),
          fieldPath: spec.fieldPath,
          observationIds: competing.map((entry) => entry.entry.row.observation_id),
          existingValue: distinctValues.slice(1),
          proposedValue: first.value,
        }),
      );
    }
    const alternatives = entries.filter(
      (entry) => entry !== first && (distinctValues.length > 1 || !competing.includes(entry)),
    );
    for (const entry of alternatives) {
      provenance.push(provenanceEntry(spec.fieldPath, entry.value, entry.entry, "candidate"));
    }
  }

  const imageEntries = group.flatMap((entry) => {
    const urls = Array.isArray(entry.row.normalized.imageUrls) ? entry.row.normalized.imageUrls : [];
    return urls.length === 0 ? [] : [{ entry, value: urls }];
  });
  if (uniqueJsonValues(imageEntries.map((entry) => entry.value)).length > 1) {
    warnings.push({
      code: "image-source-differs",
      message: t("catalog.features.sourceObservations.api.catalogMergeCandidateMatcher.warning.imageSourceDiffers"),
      fieldPath: "catalogItem.imageUrls",
      observationIds: imageEntries.map((entry) => entry.entry.row.observation_id),
    });
  }

  return { facts, conflicts, warnings, provenance };
}

function resolveScopeRecord(
  row: SourceObservationListRow,
  unitKey: string | null,
  acceptedScopeMappings: readonly ProviderScopeMappingRow[],
): Readonly<{ scopeRecordId: string }> | CatalogMergeCandidateMatchExclusion {
  if (!unitKey) {
    return {
      observationId: row.observation_id,
      providerKey: row.provider_key,
      unitKey: null,
      code: "unmapped-provider-scope",
      reason: "Source Observation's provider profile version does not resolve to an ingestion unit.",
      matchingScopeRecordIds: [],
    };
  }

  const matchingScopeRecordIds = sortedUnique(
    acceptedScopeMappings
      .filter(
        (mapping) =>
          mapping.provider_key.toLowerCase() === row.provider_key.toLowerCase() &&
          canonicalText(mapping.unit_key) === canonicalText(unitKey) &&
          (mapping.review_status === "accepted" || mapping.review_status === "auto-accepted") &&
          providerScopeMappingNamesSetOf(mapping, row),
      )
      .map((mapping) => mapping.scope_record_id),
  );

  if (matchingScopeRecordIds.length === 1) {
    return { scopeRecordId: matchingScopeRecordIds[0]! };
  }

  return {
    observationId: row.observation_id,
    providerKey: row.provider_key,
    unitKey,
    code: matchingScopeRecordIds.length === 0 ? "unmapped-provider-scope" : "ambiguous-provider-scope",
    reason:
      matchingScopeRecordIds.length === 0
        ? "No accepted Provider Scope Mapping matches this Source Observation's provider scope coordinates."
        : "More than one canonical scope record matches this Source Observation's provider scope coordinates.",
    matchingScopeRecordIds,
  };
}

/**
 * Set discovery keeps the option a provider lists a set by in `set_name`. These
 * providers list sets by code or id, not by name, so a mapping without a
 * `set_id` holds that code or id there.
 */
export const providerSetOptionCoordinates: Readonly<Record<string, "setCode" | "setId">> = {
  lorcanajson: "setCode",
  lorcast: "setCode",
  mtgjson: "setCode",
  scrydex: "setId",
  scryfall: "setCode",
  ygojson: "setId",
};

/**
 * Whether a mapping names the observation's set. A series or product line has many sets, so it can
 * rule a mapping out but never places an observation by itself.
 */
function providerScopeMappingNamesSetOf(mapping: ProviderScopeMappingRow, row: SourceObservationListRow): boolean {
  const normalized = row.normalized;
  const setIdCoordinates =
    row.provider_key.toLowerCase() === "scryfall"
      ? textValues(valueAt(normalized, "setCode"))
      : textValues(valueAt(normalized, "setId"), valueAt(normalized, "expansionId"), onlyBoxedSetId(normalized));
  const setOption = stringFact(mapping.set_id)
    ? undefined
    : providerSetOptionCoordinates[row.provider_key.toLowerCase()];
  const setOptionCoordinates =
    setOption === "setCode" ? textValues(valueAt(normalized, "setCode")) : setOption ? setIdCoordinates : [];
  const coordinateChecks: readonly Readonly<{
    expected: string | null;
    observed: readonly string[];
    namesSet?: true;
  }>[] = [
    {
      namesSet: true,
      expected: mapping.set_id,
      observed: setIdCoordinates,
    },
    {
      namesSet: true,
      expected: mapping.set_name,
      observed: textValues(
        normalized.setName,
        normalized.expansionName,
        normalized.mergeIdentity?.setName,
        ...setOptionCoordinates,
      ),
    },
    {
      expected: mapping.series_id,
      observed: textValues(valueAt(normalized, "seriesId")),
    },
    {
      expected: mapping.product_line_id,
      observed: textValues(valueAt(normalized, "productLineId")),
    },
  ];
  const comparable = coordinateChecks.filter((check) => stringFact(check.expected) && check.observed.length > 0);
  if (!comparable.some((check) => check.namesSet)) {
    return false;
  }
  if (
    comparable.some(
      (check) => !check.observed.some((observed) => canonicalText(observed) === canonicalText(check.expected)),
    )
  ) {
    return false;
  }

  const mappingLanguageCode = languageCodeFromMapping(mapping.language_coordinates);
  return !mappingLanguageCode || canonicalText(mappingLanguageCode) === canonicalText(row.language_code);
}

/** A boxed product names its set only by the sets it boxes; more than one is no single set. */
function onlyBoxedSetId(normalized: SourceObservationNormalized): string | null {
  const boxed = valueAt(normalized, "boxOfSetEvidence");
  const setIds = Array.isArray(boxed) ? textValues(...boxed) : [];
  return setIds.length === 1 ? setIds[0]! : null;
}

function languageCodeFromMapping(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return stringFact((value as Record<string, unknown>).languageCode);
}

function textValues(...values: readonly unknown[]): readonly string[] {
  return sortedUnique(values.flatMap((value) => stringFact(value) ?? []));
}

export function candidateIdentityFor(
  normalized: SourceObservationNormalized,
  scopeRecordId: string,
): CatalogMergeCandidateIdentity | null {
  const declared = normalized.mergeIdentity;
  const languageCode = stringFact(declared?.languageCode) ?? stringFact(normalized.languageCode);
  if (!languageCode) {
    return null;
  }

  return {
    scopeRecordId,
    collectorNumber: stringFact(declared?.collectorNumber) ?? stringFact(normalized.cardNumber),
    languageCode: languageCode.toLowerCase(),
    productForm:
      stringFact(declared?.productForm) ??
      stringFact(valueAt(normalized, "sealedProductForm")) ??
      stringFact(valueAt(normalized, "productForm")) ??
      stringFact(normalized.kind),
    variantKey: stringFact(valueAt(normalized, "cardVariantKey")),
    barcode: stringFact(declared?.barcode) ?? stringFact(valueAt(normalized, "barcode")),
  };
}

function conflictingIdentities(group: readonly MatchableObservation[]): readonly CatalogMergeCandidateConflict[] {
  const distinctFingerprints = sortedUnique(group.map((entry) => entry.identityFingerprint));
  if (distinctFingerprints.length <= 1) {
    return [];
  }

  return [
    conflict({
      code: "merge-identity-mismatch",
      message: t("catalog.features.sourceObservations.api.catalogMergeCandidateMatcher.conflict.mergeIdentityMismatch"),
      fieldPath: "identity",
      observationIds: group.map((entry) => entry.row.observation_id),
      existingValue: distinctFingerprints,
      proposedValue: group[0]?.identityFingerprint ?? null,
    }),
  ];
}

/** A buyer pays for a finish, so a card whose finish nobody knows waits for one. */
function unknownFinishes(group: readonly MatchableObservation[]): readonly CatalogMergeCandidateConflict[] {
  const unknown = group.filter(({ row }) => valueAt(row.normalized, "cardVariantKey") === unknownFinishVariantKey);
  if (unknown.length === 0) return [];
  return [
    conflict({
      code: "unknown-finish",
      message: t("catalog.features.sourceObservations.api.catalogMergeCandidateMatcher.conflict.unknownFinish"),
      fieldPath: "catalogItem.cardVariant",
      observationIds: unknown.map((entry) => entry.row.observation_id),
      existingValue: null,
      proposedValue: null,
    }),
  ];
}

function repeatedExternalCatalogReferences(
  group: readonly MatchableObservation[],
): readonly CatalogMergeCandidateConflict[] {
  const byReference = new Map<string, MatchableObservation[]>();
  for (const entry of group) {
    for (const reference of entry.externalCatalogItemReferences) {
      const key = catalogItemReferenceKey(reference);
      byReference.set(key, [...(byReference.get(key) ?? []), entry]);
    }
  }

  return [...byReference.entries()].flatMap(([key, entries]) => {
    const identities = sortedUnique(entries.map((entry) => entry.identityFingerprint));
    if (identities.length <= 1) {
      return [];
    }
    return [
      conflict({
        code: "repeated-external-catalog-item-reference",
        message: t(
          "catalog.features.sourceObservations.api.catalogMergeCandidateMatcher.conflict.repeatedExternalCatalogItemReference",
        ),
        fieldPath: "externalCatalogItemReferences",
        observationIds: entries.map((entry) => entry.row.observation_id),
        existingValue: key,
        proposedValue: identities,
      }),
    ];
  });
}

function sharedReferenceWarnings(group: readonly MatchableObservation[]): readonly CatalogMergeCandidateWarning[] {
  const references = uniqueBy(
    group.flatMap((entry) => entry.sharedCatalogItemReferences),
    catalogItemReferenceKey,
  );
  return references.map((reference) => ({
    code: "shared-external-catalog-item-reference",
    message: t(
      "catalog.features.sourceObservations.api.catalogMergeCandidateMatcher.warning.sharedExternalCatalogItemReference",
      { providerKey: reference.providerKey, externalKey: reference.externalKey },
    ),
    fieldPath: "externalCatalogItemReferences",
    observationIds: group
      .filter((entry) =>
        entry.sharedCatalogItemReferences.some(
          (shared) => catalogItemReferenceKey(shared) === catalogItemReferenceKey(reference),
        ),
      )
      .map((entry) => entry.row.observation_id),
  }));
}

function catalogItemReferenceKey(reference: CatalogMergeCandidateExternalCatalogItemReference): string {
  return `${reference.providerKey}:${reference.externalKey.toLowerCase()}`;
}

function normalizeExternalCatalogItemReferences(
  references: readonly SourceObservationExternalCatalogItemReference[] | undefined,
): CatalogMergeCandidateExternalCatalogItemReference[] {
  return uniqueBy(
    (references ?? []).flatMap((reference) => {
      const providerKey = stringFact(reference.providerKey)?.toLowerCase();
      const externalKey = stringFact(reference.externalKey);
      return providerKey && externalKey ? [{ providerKey, externalKey }] : [];
    }),
    (reference) => `${reference.providerKey}:${reference.externalKey.toLowerCase()}`,
  );
}

function normalizeExternalProductReferences(
  references: readonly SourceObservationExternalProductReference[],
): CatalogMergeCandidateExternalProductReference[] {
  return uniqueBy(
    references.flatMap((reference) => {
      const providerKey = stringFact(reference.providerKey)?.toLowerCase();
      const externalKey = stringFact(reference.externalKey);
      if (!providerKey || !externalKey) {
        return [];
      }
      return [
        {
          providerKey,
          externalKey,
          selectedOptions: normalizeSelectedOptions(reference.selectedOptions ?? []),
          reviewEvidence: reference.reviewEvidence ?? null,
        },
      ];
    }),
    (reference) => `${reference.providerKey}:${reference.externalKey.toLowerCase()}`,
  );
}

function normalizeSelectedOptions(
  selectedOptions: readonly { dimensionId: string; optionId: string }[],
): CatalogMergeCandidateSelectedOptionReference[] {
  return uniqueBy(
    selectedOptions.flatMap((option) => {
      const dimensionId = stringFact(option.dimensionId);
      const optionId = stringFact(option.optionId);
      return dimensionId && optionId ? [{ dimensionId, optionId }] : [];
    }),
    (option) => `${option.dimensionId}:${option.optionId}`,
  );
}

function provenanceEntry(
  fieldPath: string,
  value: JsonValue,
  entry: MatchableObservation,
  confidence: CatalogMergeCandidateFieldProvenance["confidence"],
): CatalogMergeCandidateFieldProvenance {
  return {
    fieldPath,
    value,
    observationId: entry.row.observation_id,
    providerKey: entry.row.provider_key,
    sourceProfileKey: entry.row.source_profile_key,
    sourceProfileVersion: entry.row.source_profile_version,
    confidence,
    evidence: {
      sourceField: fieldPath.replace(/^catalogItem\./, ""),
      sourceMappingFingerprint: entry.row.source_mapping_fingerprint,
    },
  };
}

function conflict(input: CatalogMergeCandidateConflictInput): CatalogMergeCandidateConflict {
  return {
    ...input,
    severity: "blocking",
    observationIds: sortedUnique(input.observationIds),
  };
}

/**
 * Most sealed products have neither a collector number nor a published barcode, so the rest of the
 * identity is the same for every one of them in a set. Only then does the printed name tell a booster
 * pack from a starter deck; numbered and barcoded products keep matching across provider spellings.
 */
function distinguishingSealedProductName(
  normalized: SourceObservationNormalized,
  identity: CatalogMergeCandidateIdentity,
): string | null {
  if (!stringFact(valueAt(normalized, "sealedProductForm")) || identity.collectorNumber || identity.barcode) {
    return null;
  }
  return stringFact(normalized.mergeIdentity?.printedProductName) ?? stringFact(normalized.name);
}

/** Without a product name this is the fingerprint every identity had before sealed products were told apart by name. */
export function catalogMergeCandidateFingerprint(
  identity: CatalogMergeCandidateIdentity,
  productName: string | null,
): string {
  return `sha256:${hashJson({
    scopeRecordId: identity.scopeRecordId,
    collectorNumber: canonicalText(identity.collectorNumber),
    languageCode: canonicalText(identity.languageCode),
    productForm: canonicalText(identity.productForm),
    variantKey: canonicalText(identity.variantKey),
    barcode: canonicalText(identity.barcode),
    ...(productName ? { productName: canonicalText(productName) } : {}),
  })}`;
}

/**
 * Whether two revisions of one observation still identify the same product. The set is left out, so
 * a set its provider only renamed still matches, and so does a record moved to another set unchanged.
 */
export function identifiesSameProduct(
  approved: SourceObservationNormalized | null,
  current: SourceObservationNormalized | null,
): boolean {
  const fingerprint = (normalized: SourceObservationNormalized | null) => {
    const identity = normalized && candidateIdentityFor(normalized, "");
    return identity
      ? catalogMergeCandidateFingerprint(identity, distinguishingSealedProductName(normalized, identity))
      : null;
  };
  const approvedFingerprint = fingerprint(approved);
  return approvedFingerprint !== null && approvedFingerprint === fingerprint(current);
}

/**
 * Whether two revisions of one TCGdex card differ in the finish they state and nothing else that tells
 * products apart. TCGdex fills in an ordinary finish for a card it knows no version of, and learns the
 * printed one later; its observation of the card stays the same.
 */
export function restatesFinish(
  approved: CatalogMergeCandidateIdentity | null,
  current: SourceObservationNormalized | null,
): boolean {
  const identity = current?.kind === "pokemon-card" ? candidateIdentityFor(current, "") : null;
  if (!identity || !approved || canonicalText(identity.variantKey) === canonicalText(approved.variantKey)) return false;
  const withoutFinish = (value: CatalogMergeCandidateIdentity) =>
    catalogMergeCandidateFingerprint({ ...value, scopeRecordId: "", variantKey: null }, null);
  return withoutFinish(identity) === withoutFinish(approved);
}

/**
 * Whether one provider's records describe more than one card. Only a collector number, language or
 * variant that two records both state can tell them apart; a set or name can be a respelling.
 */
export function describesDifferentCards(records: readonly SourceObservationNormalized[]): boolean {
  const identities = records.flatMap((normalized) => candidateIdentityFor(normalized, "") ?? []);
  return (["collectorNumber", "languageCode", "variantKey"] as const).some(
    (fact) => new Set(identities.flatMap((identity) => canonicalText(identity[fact]) ?? [])).size > 1,
  );
}

/** The stream ID a matcher-generated candidate takes for its identity fingerprint. */
export function catalogMergeCandidateIdForFingerprint(identityFingerprint: string): string {
  return `cand_${identityFingerprint.replace(/^sha256:/, "").slice(0, 24)}`;
}

function hashJson(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function valueAt(value: JsonObject, key: string): JsonValue | undefined {
  return value[key];
}

function stringFact(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberFact(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function canonicalText(value: string | null): string | null {
  return value?.trim().toLowerCase() || null;
}

function uniqueBy<T>(values: readonly T[], keyFor: (value: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    const key = keyFor(value);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(value);
  }
  return result;
}

function uniqueJsonValues(values: readonly JsonValue[]): readonly JsonValue[] {
  const distinct: JsonValue[] = [];
  for (const value of values) {
    if (!distinct.some((existing) => mergeCandidateFieldValuesEqual(existing, value))) {
      distinct.push(value);
    }
  }
  return distinct;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((left, right) =>
    left.localeCompare(right),
  );
}

function find(parent: Map<string, string>, value: string): string {
  const current = parent.get(value) ?? value;
  if (current === value) {
    return current;
  }
  const root = find(parent, current);
  parent.set(value, root);
  return root;
}

function union(parent: Map<string, string>, left: string, right: string): void {
  const leftRoot = find(parent, left);
  const rightRoot = find(parent, right);
  if (leftRoot !== rightRoot) {
    parent.set(rightRoot, leftRoot);
  }
}
