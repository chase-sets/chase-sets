import { createHash } from "node:crypto";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import { isCatalogDate } from "../../../../support/runtime-support/catalog-dates";
import { magicBasicLandRarity } from "./magic-basic-land-rarity";
import {
  catalogNaturalKeyNormalizationContract,
  normalizeSourceObservationExternalKey,
  normalizeSourceObservationNaturalKeyJson,
  normalizeSourceObservationNaturalKeys,
  SourceObservationNaturalKeyError,
  type SourceObservationNormalized,
} from "../../domain/domain";
import type {
  CatalogProviderExecutableMappingContract,
  CatalogProviderMappingValueExpression,
  CatalogProviderSourceObservationContract,
} from "../providers/provider-integration-mapping-contract";
import {
  evaluateCatalogProviderMappingExpression,
  type CatalogProviderMappingInterpreterDiagnostic,
  type CatalogProviderMappingInterpreterOptions,
} from "../providers/provider-mapping-interpreter";

export type CatalogProviderSourceObservationMappingContract = CatalogProviderExecutableMappingContract &
  Readonly<{
    sourceObservation: CatalogProviderSourceObservationContract;
  }>;

export type CatalogProviderSourceObservationInput = Readonly<{
  observationId: string;
  providerKey: string;
  externalKey: string;
  sourceUrl: string;
  languageCode: string;
  sourceRecordHash: string;
  sourceUpdatedAt: string | null;
  observedAt: string;
  sourceProfileKey: string;
  sourceProfileVersion: string;
  sourceMappingFingerprint: string;
  normalized: SourceObservationNormalized;
  sourcePayload: JsonValue;
}>;

export type CatalogProviderSourceObservationNormalizationResult = Readonly<{
  observation: CatalogProviderSourceObservationInput | null;
  diagnostics: readonly CatalogProviderMappingInterpreterDiagnostic[];
}>;

export function normalizeCatalogProviderSourceObservation(input: {
  contract: CatalogProviderSourceObservationMappingContract;
  payload: JsonValue;
  observedAt: string;
  interpreterOptions?: CatalogProviderMappingInterpreterOptions;
}): CatalogProviderSourceObservationNormalizationResult {
  const diagnostics: CatalogProviderMappingInterpreterDiagnostic[] = [];
  const evaluate = (path: string, expression: CatalogProviderMappingValueExpression): JsonValue | null | undefined => {
    const result = evaluateCatalogProviderMappingExpression(
      expression,
      input.payload,
      input.interpreterOptions ?? {},
      path,
    );
    diagnostics.push(...result.diagnostics);
    return result.omitted ? undefined : (result.evidence?.value ?? null);
  };

  const observationId = asRequiredString(
    evaluate("sourceObservation.observationId", input.contract.sourceObservation.observationId),
    "sourceObservation.observationId",
    diagnostics,
  );
  const externalKey = asRequiredString(
    evaluate("sourceObservation.externalKey", input.contract.sourceObservation.externalKey),
    "sourceObservation.externalKey",
    diagnostics,
  );
  const sourceUrl = asRequiredString(
    evaluate("sourceObservation.sourceUrl", input.contract.sourceObservation.sourceUrl),
    "sourceObservation.sourceUrl",
    diagnostics,
  );
  const sourceUpdatedAt = asOptionalDate(
    asOptionalString(
      evaluate("sourceObservation.sourceUpdatedAt", input.contract.sourceObservation.sourceUpdatedAt),
      "sourceObservation.sourceUpdatedAt",
      diagnostics,
    ),
    "sourceObservation.sourceUpdatedAt",
    diagnostics,
  );
  const sourcePayload = evaluate("sourceObservation.sourcePayload", input.contract.sourceObservation.sourcePayload);
  const languageCode = asRequiredString(
    evaluate("normalizedObservation.languageCode", input.contract.normalizedObservation.languageCode),
    "normalizedObservation.languageCode",
    diagnostics,
  );

  const normalizedFields: Record<string, JsonValue> = {};
  for (const [fieldKey, expression] of Object.entries(input.contract.normalizedObservation.fields)) {
    const value = evaluate(`normalizedObservation.fields.${fieldKey}`, expression);
    if (value !== undefined) {
      normalizedFields[fieldKey] = value;
    }
  }

  const hashMaterial = input.contract.normalizedObservation.hashMaterial
    .map((expression, index) => evaluate(`normalizedObservation.hashMaterial.${index}`, expression))
    .filter((value): value is JsonValue => value !== undefined);

  if (!observationId || !externalKey || !sourceUrl || !languageCode || sourcePayload === undefined) {
    return { observation: null, diagnostics };
  }

  const mappedNormalized = {
    kind: input.contract.normalizedObservation.outputKind,
    languageCode,
    ...normalizedFields,
  } as SourceObservationNormalized;
  let normalized: SourceObservationNormalized;
  try {
    normalized = normalizeSourceObservationNaturalKeys(mappedNormalized);
  } catch (error) {
    if (!(error instanceof SourceObservationNaturalKeyError)) throw error;
    const path = error.fieldPath === "languageCode" ? error.fieldPath : `fields.${error.fieldPath}`;
    diagnostics.push({
      code: "transform-type-mismatch",
      path: `normalizedObservation.${path}`,
      redaction: "none",
      diagnosticText: error.message,
    });
    return { observation: null, diagnostics };
  }
  const validationDiagnostics: CatalogProviderMappingInterpreterDiagnostic[] = [];
  validateNormalizedObservationContract(normalized, validationDiagnostics);
  diagnostics.push(...validationDiagnostics);
  if (validationDiagnostics.length > 0) {
    return { observation: null, diagnostics };
  }

  const publisherRarity = magicBasicLandRarity(normalized, input.payload);
  if (publisherRarity) {
    normalized = { ...normalized, rarity: publisherRarity } as SourceObservationNormalized;
    // Neither provider hashes rarity, so without this an existing item would never look changed.
    hashMaterial.push({ rarity: publisherRarity });
  }
  const unreadableName = unreadableScryfallName(input.payload);
  // The hash holds only the English name, so a card first recorded by such a name would never look changed.
  if (unreadableName !== null) hashMaterial.push({ unreadableName });

  return {
    observation: {
      observationId,
      providerKey: input.contract.providerKey,
      externalKey: normalizeSourceObservationExternalKey(externalKey),
      sourceUrl,
      languageCode: normalized.languageCode,
      sourceRecordHash: hashJson(
        hashMaterial.length === 1
          ? normalizeSourceObservationNaturalKeyJson(hashMaterial[0])
          : normalizeSourceObservationNaturalKeyJson(hashMaterial),
      ),
      sourceUpdatedAt,
      observedAt: input.observedAt,
      sourceProfileKey: input.contract.profileKey,
      sourceProfileVersion: input.contract.profileVersion,
      sourceMappingFingerprint: catalogProviderSourceMappingFingerprint(input.contract),
      normalized,
      sourcePayload,
    },
    diagnostics,
  };
}

/** The printed name the Scryfall adapter set aside because it is not text a collector can read. */
export function unreadableScryfallName(payload: JsonValue): string | null {
  const card = (payload as { card?: { unreadable_printed_name?: JsonValue } } | null)?.card;
  return typeof card?.unreadable_printed_name === "string" ? card.unreadable_printed_name : null;
}

function validateNormalizedObservationContract(
  normalized: SourceObservationNormalized,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
): void {
  switch (normalized.kind) {
    case "pokemon-card":
    case "provider-product":
      return;
    case "pokemon-sealed-product":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedString(normalized, "sealedProductForm", diagnostics);
      requireNormalizedNumber(normalized, "packCount", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "pokemon", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "magic-card-print":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "cardNumber", diagnostics);
      requireNormalizedString(normalized, "setCode", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "magic", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "magic-set-reference":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "setCode", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "magic", diagnostics);
      return;
    case "magic-sealed-product":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "setCode", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedString(normalized, "sealedProductForm", diagnostics);
      requireNormalizedNumber(normalized, "packCount", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "magic", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "yugioh-card-print":
      requireNormalizedString(normalized, "name", diagnostics);
      // The print code is the card's collector number and merge key; a blank one would merge a whole set.
      requireNormalizedString(normalized, "cardNumber", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "yugioh", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "yugioh-set-reference":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "yugioh", diagnostics);
      return;
    case "yugioh-sealed-product":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "sealedProductForm", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "yugioh", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "yugioh-pack-reference":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "packName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "yugioh", diagnostics);
      return;
    case "one-piece-card-print":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "cardNumber", diagnostics);
      requireNormalizedString(normalized, "setId", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "one-piece", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "one-piece-set-reference":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "setId", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "one-piece", diagnostics);
      return;
    case "one-piece-sealed-product":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "sealedProductForm", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "one-piece", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "lorcana-card-print":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "cardNumber", diagnostics);
      requireNormalizedString(normalized, "setId", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "lorcana", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
    case "lorcana-set-reference":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "setId", diagnostics);
      requireNormalizedString(normalized, "setName", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "lorcana", diagnostics);
      return;
    case "lorcana-sealed-product":
      requireNormalizedString(normalized, "name", diagnostics);
      requireNormalizedString(normalized, "sealedProductForm", diagnostics);
      requireNormalizedLiteral(normalized, "tcg", "lorcana", diagnostics);
      requireNormalizedArray(normalized, "imageUrls", diagnostics, { allowEmpty: true });
      return;
  }
}

function requireNormalizedString(
  normalized: JsonObject,
  fieldKey: string,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
): void {
  const value = normalized[fieldKey];
  if (typeof value === "string" && value.trim().length > 0) {
    return;
  }
  diagnostics.push(requiredFieldDiagnostic(fieldKey, "must resolve to a non-empty string"));
}

function requireNormalizedNumber(
  normalized: JsonObject,
  fieldKey: string,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
): void {
  if (typeof normalized[fieldKey] === "number" && Number.isFinite(normalized[fieldKey])) {
    return;
  }
  diagnostics.push(requiredFieldDiagnostic(fieldKey, "must resolve to a finite number"));
}

function requireNormalizedLiteral(
  normalized: JsonObject,
  fieldKey: string,
  expected: string,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
): void {
  if (normalized[fieldKey] === expected) {
    return;
  }
  diagnostics.push(requiredFieldDiagnostic(fieldKey, `must resolve to '${expected}'`));
}

function requireNormalizedArray(
  normalized: JsonObject,
  fieldKey: string,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
  options: Readonly<{ allowEmpty: boolean }>,
): void {
  const value = normalized[fieldKey];
  if (Array.isArray(value) && (options.allowEmpty || value.length > 0)) {
    return;
  }
  diagnostics.push(requiredFieldDiagnostic(fieldKey, "must resolve to an array"));
}

function requiredFieldDiagnostic(fieldKey: string, expectation: string): CatalogProviderMappingInterpreterDiagnostic {
  return {
    code: "transform-type-mismatch",
    path: `normalizedObservation.fields.${fieldKey}`,
    redaction: "none",
    diagnosticText: `Normalized observation field '${fieldKey}' ${expectation}.`,
  };
}

/** A provider payload the mapping contract refuses to record, with the typed diagnostics that refused it. */
export class CatalogProviderSourceObservationNormalizationError extends Error {
  public readonly providerKey: string;
  public readonly diagnostics: readonly CatalogProviderMappingInterpreterDiagnostic[];

  public constructor(providerKey: string, diagnostics: readonly CatalogProviderMappingInterpreterDiagnostic[]) {
    super(formatCatalogProviderNormalizationDiagnostics(providerKey, diagnostics));
    this.name = "CatalogProviderSourceObservationNormalizationError";
    this.providerKey = providerKey;
    this.diagnostics = diagnostics;
  }
}

export function requireCatalogProviderSourceObservation(input: {
  contract: CatalogProviderSourceObservationMappingContract;
  payload: JsonValue;
  observedAt: string;
  interpreterOptions?: CatalogProviderMappingInterpreterOptions;
}): CatalogProviderSourceObservationInput {
  const result = normalizeCatalogProviderSourceObservation(input);
  if (!result.observation) {
    throw new CatalogProviderSourceObservationNormalizationError(input.contract.providerKey, result.diagnostics);
  }

  return result.observation;
}

export function formatCatalogProviderNormalizationDiagnostics(
  providerKey: string,
  diagnostics: readonly CatalogProviderMappingInterpreterDiagnostic[],
): string {
  const summary = diagnostics.length > 0 ? diagnostics.map((diagnostic) => diagnostic.path).join(", ") : "unknown";
  const details = diagnostics
    .filter((diagnostic) => diagnostic.redaction === "none")
    .map((diagnostic) => diagnostic.diagnosticText);
  const suffix = details.length > 0 ? `: ${details.join(" ")}` : ".";
  return `Catalog provider '${providerKey}' source observation normalization failed at ${summary}${suffix}`;
}

function asRequiredString(
  value: JsonValue | null | undefined,
  path: string,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
): string | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  diagnostics.push({
    code: "transform-type-mismatch",
    path,
    redaction: "none",
    diagnosticText: "Provider mapping value must resolve to a non-empty string.",
  });
  return null;
}

function asOptionalString(
  value: JsonValue | null | undefined,
  path: string,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value === "string") {
    return value.trim() || null;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  diagnostics.push({
    code: "transform-type-mismatch",
    path,
    redaction: "none",
    diagnosticText: "Provider mapping value must resolve to a string or null.",
  });
  return null;
}

/** Leaves out a date that does not exist. The observation is still worth recording without it. */
function asOptionalDate(
  value: string | null,
  path: string,
  diagnostics: CatalogProviderMappingInterpreterDiagnostic[],
): string | null {
  if (value === null || isCatalogDate(value)) {
    return value;
  }

  diagnostics.push({
    code: "transform-type-mismatch",
    path,
    redaction: "none",
    diagnosticText: "Provider mapping value must resolve to a date that exists or null.",
  });
  return null;
}

function hashJson(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function catalogProviderSourceMappingFingerprint(
  contract: CatalogProviderSourceObservationMappingContract,
): string {
  return hashJson({
    providerKey: contract.providerKey,
    profileKey: contract.profileKey,
    profileVersion: contract.profileVersion,
    sourceObservation: contract.sourceObservation,
    normalizedObservation: contract.normalizedObservation,
    naturalKeyNormalization: catalogNaturalKeyNormalizationContract,
    externalReferences: contract.externalReferences,
    duplicatePrevention: contract.duplicatePrevention,
  });
}
