import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { CatalogItemId, FieldId, ReferenceRecordId } from "../../../../ids";
import type {
  SourceObservationMagicCardPrintNormalized,
  SourceObservationMagicSealedProductNormalized,
  SourceObservationNormalized,
  SourceObservationOnePieceCardPrintNormalized,
  SourceObservationOnePieceSealedProductNormalized,
  SourceObservationPokemonCardNormalized,
} from "../../domain/domain";
import {
  normalizeSourceObservationNaturalKeys,
  normalizeSourceObservationProviderKey,
  sourceObservationLinkExternalKey,
} from "../../domain/domain";
import type {
  CatalogProviderDeterministicOnePieceCatalogItemFieldMatchRule,
  CatalogProviderDuplicatePreventionIdentityRule,
  CatalogProviderDuplicatePreventionTagRule,
  CatalogProviderIntegrationProfile,
} from "../provider-integration-profiles";
import { formerPokemonCardVariantLabel } from "../providers/tcgdex/card-variants";
import type { CatalogProviderPromotionResolvedCatalogMapping } from "./provider-promotion-command-planner";

export type CatalogProviderDuplicatePreventionDb = Readonly<{
  query: <T>(sql: string, values?: readonly unknown[]) => Promise<{ rowCount?: number | null; rows: T[] }>;
}>;

export type CatalogProviderDuplicatePreventionResult =
  | Readonly<{
      status: "matched";
      catalogItemId: CatalogItemId;
      ruleKey: string;
      evidenceSummary: CatalogProviderDuplicatePreventionEvidenceSummary;
    }>
  | Readonly<{
      status: "none";
      evidenceSummaries: readonly CatalogProviderDuplicatePreventionEvidenceSummary[];
    }>
  | Readonly<{
      status: "blocked";
      ruleKey: string;
      diagnosticText: string;
      candidateCatalogItemIds: readonly CatalogItemId[];
      evidenceSummary: CatalogProviderDuplicatePreventionEvidenceSummary;
    }>
  | Readonly<{
      status: "review-only";
      ruleKey: string;
      candidateCatalogItemIds: readonly CatalogItemId[];
      evidenceSummary: CatalogProviderDuplicatePreventionEvidenceSummary;
    }>;

export type CatalogProviderDuplicatePreventionEvidenceSummary = Readonly<{
  ruleKey: string;
  matchKind: CatalogProviderDuplicatePreventionIdentityRule["matchKind"];
  evidenceText: string;
  candidateCatalogItemIds: readonly CatalogItemId[];
}>;

/**
 * The hierarchy Reference Record a promotion already resolved for its reference field. Provider
 * hierarchies key records by provider id (TCGdex expansion sv1a) while a rule's name key cannot
 * represent every name (Japanese トリプレットビート normalizes to an empty key), so the resolved
 * record is the authority whenever it is the rule's reference type.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12662
 */
export type CatalogProviderDuplicatePreventionResolvedReference = Readonly<{
  typeKey: string;
  referenceRecordId: ReferenceRecordId;
}>;

export async function resolveCatalogProviderDuplicatePrevention(input: {
  db: CatalogProviderDuplicatePreventionDb;
  profile: CatalogProviderIntegrationProfile;
  providerKey: string;
  externalKey: string;
  normalized: SourceObservationNormalized;
  catalog: CatalogProviderPromotionResolvedCatalogMapping;
  resolvedReference?: CatalogProviderDuplicatePreventionResolvedReference;
}): Promise<CatalogProviderDuplicatePreventionResult> {
  const normalizedInput = {
    ...input,
    normalized: normalizeSourceObservationNaturalKeys(input.normalized),
  };
  const evidenceSummaries: CatalogProviderDuplicatePreventionEvidenceSummary[] = [];

  for (const rule of normalizedInput.profile.duplicatePreventionMapping.rules) {
    const ruleResult = await evaluateDuplicatePreventionRule(normalizedInput, rule);
    if (!ruleResult) {
      continue;
    }

    evidenceSummaries.push(ruleResult.evidenceSummary);

    if (ruleResult.candidatePolicy === "blocked") {
      return {
        status: "blocked",
        ruleKey: rule.ruleKey,
        diagnosticText: ruleResult.diagnosticText,
        candidateCatalogItemIds: ruleResult.candidateCatalogItemIds,
        evidenceSummary: ruleResult.evidenceSummary,
      };
    }

    if (ruleResult.candidatePolicy === "review-only") {
      return {
        status: "review-only",
        ruleKey: rule.ruleKey,
        candidateCatalogItemIds: ruleResult.candidateCatalogItemIds,
        evidenceSummary: ruleResult.evidenceSummary,
      };
    }

    if (ruleResult.candidateCatalogItemIds.length === 1) {
      // Every selected candidate, not only a field match, must survive the print guard: an earlier
      // rule (a source-observation link) can select an item whose other retained keys dispute it.
      const printGuard = onePiecePrintIdentityGuard(normalizedInput.profile);
      if (
        printGuard &&
        rule.matchKind !== "deterministic-one-piece-catalog-item-field-match" &&
        normalizedInput.normalized.kind === "one-piece-card-print"
      ) {
        const contradiction = onePiecePrintContradiction(
          normalizedInput,
          await onePiecePrintIdentityDisputes(normalizedInput.db, {
            guard: printGuard,
            providerKey: normalizedInput.providerKey,
            externalKey: normalizedInput.externalKey,
            normalized: normalizedInput.normalized,
            candidateCatalogItemIds: ruleResult.candidateCatalogItemIds,
          }),
        );
        if (contradiction) {
          return {
            status: "blocked",
            ruleKey: rule.ruleKey,
            diagnosticText: contradiction,
            candidateCatalogItemIds: ruleResult.candidateCatalogItemIds,
            evidenceSummary: { ...ruleResult.evidenceSummary, evidenceText: contradiction },
          };
        }
      }
      return {
        status: "matched",
        catalogItemId: ruleResult.candidateCatalogItemIds[0],
        ruleKey: rule.ruleKey,
        evidenceSummary: ruleResult.evidenceSummary,
      };
    }

    if (ruleResult.candidateCatalogItemIds.length > 1) {
      if (input.profile.duplicatePreventionMapping.ambiguousCandidatePolicy === "review-only") {
        return {
          status: "review-only",
          ruleKey: rule.ruleKey,
          candidateCatalogItemIds: ruleResult.candidateCatalogItemIds,
          evidenceSummary: ruleResult.evidenceSummary,
        };
      }

      return {
        status: "blocked",
        ruleKey: rule.ruleKey,
        diagnosticText: ambiguousDiagnosticText(rule),
        candidateCatalogItemIds: ruleResult.candidateCatalogItemIds,
        evidenceSummary: ruleResult.evidenceSummary,
      };
    }
  }

  return {
    status: "none",
    evidenceSummaries,
  };
}

type DuplicatePreventionRuleEvaluation =
  | Readonly<{
      candidatePolicy: "reuse" | "review-only";
      candidateCatalogItemIds: readonly CatalogItemId[];
      evidenceSummary: CatalogProviderDuplicatePreventionEvidenceSummary;
    }>
  | Readonly<{
      candidatePolicy: "blocked";
      diagnosticText: string;
      candidateCatalogItemIds: readonly CatalogItemId[];
      evidenceSummary: CatalogProviderDuplicatePreventionEvidenceSummary;
    }>;

/**
 * The diagnostic when a result must stop promotion, or null when promotion may proceed. A review
 * with concrete candidates stops like a block: treating it as "no target" would create a duplicate
 * or bind a target the evidence disputes.
 */
export function duplicatePreventionStopDiagnostic(result: CatalogProviderDuplicatePreventionResult): string | null {
  if (result.status === "blocked") {
    return result.diagnosticText;
  }
  if (result.status === "review-only" && result.candidateCatalogItemIds.length > 0) {
    return `Duplicate-prevention rule '${result.ruleKey}' needs review before promotion: candidate Catalog Items ${result.candidateCatalogItemIds.join(", ")}.`;
  }
  return null;
}

async function evaluateDuplicatePreventionRule(
  input: {
    db: CatalogProviderDuplicatePreventionDb;
    profile: CatalogProviderIntegrationProfile;
    providerKey: string;
    externalKey: string;
    normalized: SourceObservationNormalized;
    catalog: CatalogProviderPromotionResolvedCatalogMapping;
    resolvedReference?: CatalogProviderDuplicatePreventionResolvedReference | undefined;
  },
  rule: CatalogProviderDuplicatePreventionIdentityRule,
): Promise<DuplicatePreventionRuleEvaluation | null> {
  if (rule.matchKind === "exact-external-catalog-item-reference") {
    const references = uniqueExternalCatalogItemReferences(input.normalized.externalCatalogItemReferences ?? []);
    if (references.length === 0) {
      return null;
    }

    const candidateCatalogItemIds = await findCatalogItemIdsForExternalCatalogItemReferences(input.db, references);
    return reusableRuleEvaluation(
      rule,
      candidateCatalogItemIds,
      `${references.length} external Catalog Item reference(s)`,
    );
  }

  if (rule.matchKind === "exact-external-product-reference") {
    const references = uniqueExternalProductReferences(input.normalized.externalProductReferences ?? []);
    if (references.length === 0) {
      return null;
    }

    const candidateCatalogItemIds = await findCatalogItemIdsForExternalProductReferences(input.db, references);
    return reusableRuleEvaluation(rule, candidateCatalogItemIds, `${references.length} external Product reference(s)`);
  }

  if (rule.matchKind === "source-observation-link") {
    const candidateCatalogItemId = await findCatalogItemIdForExternalProductReference(input.db, {
      providerKey: normalizeSourceObservationProviderKey(input.providerKey),
      externalKey: sourceObservationLinkExternalKey(input.normalized.languageCode, input.externalKey),
    });
    return candidateCatalogItemId
      ? reusableRuleEvaluation(rule, [candidateCatalogItemId], "source observation Product reference")
      : null;
  }

  if (rule.matchKind === "deterministic-pokemon-card-field-match") {
    if (input.normalized.kind !== rule.normalizedKind) {
      return null;
    }

    const expansionReferenceId = await ruleReferenceRecordId(input, rule.referenceRecord);
    if (!expansionReferenceId) {
      return null;
    }

    const { normalized } = input;
    const fields = { catalog: input.catalog, rule, expansionReferenceId };
    const named = await findCatalogItemIdsForDeterministicPokemonCardFields(input.db, { ...fields, normalized });
    // An ordinary Item made before its print was called Unlimited is still that print.
    const formerLabel = formerPokemonCardVariantLabel(normalized.cardVariantLabel);
    const formerlyNamed =
      formerLabel === null
        ? []
        : await findCatalogItemIdsForDeterministicPokemonCardFields(input.db, {
            ...fields,
            normalized: { ...normalized, cardVariantLabel: formerLabel },
          });
    const candidateCatalogItemIds = uniqueCatalogItemIds([...named, ...formerlyNamed]);
    return reusableRuleEvaluation(rule, candidateCatalogItemIds, "deterministic Pokemon card field identity");
  }

  if (rule.matchKind === "deterministic-magic-catalog-item-field-match") {
    if (input.normalized.kind !== rule.normalizedKind) {
      return null;
    }

    const setReferenceId = await ruleReferenceRecordId(input, rule.referenceRecord);
    if (!setReferenceId) {
      return null;
    }

    const candidateCatalogItemIds = await findCatalogItemIdsForDeterministicMagicCatalogItemFields(input.db, {
      normalized: input.normalized,
      catalog: input.catalog,
      rule,
      setReferenceId,
    });
    return reusableRuleEvaluation(rule, candidateCatalogItemIds, "deterministic Magic catalog item identity");
  }

  if (rule.matchKind === "deterministic-one-piece-catalog-item-field-match") {
    if (input.normalized.kind !== rule.normalizedKind) {
      return null;
    }

    const setReferenceId = await ruleReferenceRecordId(input, rule.referenceRecord);
    if (!setReferenceId) {
      return null;
    }

    let candidateCatalogItemIds = await findCatalogItemIdsForDeterministicOnePieceCatalogItemFields(input.db, {
      normalized: input.normalized,
      catalog: input.catalog,
      rule,
      setReferenceId,
    });
    if (rule.printIdentity && input.normalized.kind === "one-piece-card-print" && candidateCatalogItemIds.length > 0) {
      const print = { providerKey: input.providerKey, externalKey: input.externalKey };
      const disputes = await onePiecePrintIdentityDisputes(input.db, {
        ...print,
        guard: rule.printIdentity,
        normalized: input.normalized,
        candidateCatalogItemIds,
      });
      // The card's other printings share every printed field, and each is its own Item.
      const otherPrintings = new Set(
        disputes.filter((entry) => entry.otherPrinting).map((entry) => entry.catalogItemId),
      );
      candidateCatalogItemIds = candidateCatalogItemIds.filter((id) => !otherPrintings.has(id));
      const contradiction = onePiecePrintContradiction(
        print,
        disputes.filter((entry) => !entry.otherPrinting),
      );
      if (contradiction) {
        // Fails closed whatever the candidate count: a contradiction is never downgraded to review.
        return {
          candidatePolicy: "blocked",
          diagnosticText: contradiction,
          candidateCatalogItemIds,
          evidenceSummary: {
            ruleKey: rule.ruleKey,
            matchKind: rule.matchKind,
            evidenceText: contradiction,
            candidateCatalogItemIds,
          },
        };
      }
    }
    return reusableRuleEvaluation(rule, candidateCatalogItemIds, "deterministic One Piece catalog item identity");
  }

  if (rule.matchKind === "partial-draft-pokemon-card-field-match") {
    if (input.normalized.kind !== rule.normalizedKind) {
      return null;
    }

    const candidateCatalogItemId = await findPartialDraftCatalogItemIdForPokemonCard(input.db, {
      profile: input.profile,
      normalized: input.normalized,
      catalog: input.catalog,
      rule,
    });
    return candidateCatalogItemId
      ? reusableRuleEvaluation(rule, [candidateCatalogItemId], "partial draft Pokemon card retry identity")
      : null;
  }

  if (rule.matchKind === "sealed-product-match") {
    const productForm = stringAtPath(input.normalized, rule.productFormPath);
    if (input.normalized.kind === rule.normalizedKind && productForm && rule.sealedValues.includes(productForm)) {
      if (input.normalized.kind === "magic-sealed-product" && rule.fieldMatches.length > 0) {
        const referenceRecord = { typeKey: "set", keyPath: "setName", targetFieldKey: "set" } as const;
        const setReferenceId = await ruleReferenceRecordId(input, referenceRecord);
        if (!setReferenceId) {
          return null;
        }
        const candidateCatalogItemIds = await findCatalogItemIdsForDeterministicMagicCatalogItemFields(input.db, {
          normalized: input.normalized,
          catalog: input.catalog,
          rule: {
            ruleKey: rule.ruleKey,
            matchKind: "deterministic-magic-catalog-item-field-match",
            normalizedKind: "magic-sealed-product",
            referenceRecord,
            fieldMatches: rule.fieldMatches,
          },
          setReferenceId,
        });
        return reusableRuleEvaluation(rule, candidateCatalogItemIds, "Magic sealed product provider set identity");
      }
      return reviewOnlyRuleEvaluation(rule, [], `sealed product form '${productForm}' requires sealed-product mapping`);
    }
    return null;
  }

  if (rule.matchKind === "barcode-gtin-match") {
    const barcodeValues = uniqueStrings(
      rule.barcodePaths.flatMap((path) => stringAtPath(input.normalized, path) ?? []),
    );
    return barcodeValues.length > 0
      ? reviewOnlyRuleEvaluation(rule, [], `barcode/GTIN evidence ${barcodeValues.join(", ")}`)
      : null;
  }

  const bridgeReferences = uniqueExternalCatalogItemReferences(
    input.normalized.externalCatalogItemReferences ?? [],
  ).filter((reference) => rule.bridgeReferenceProviderKeys.includes(reference.providerKey));
  return bridgeReferences.length > 0
    ? reviewOnlyRuleEvaluation(rule, [], `${bridgeReferences.length} bridge provider reference(s)`)
    : null;
}

function reusableRuleEvaluation(
  rule: CatalogProviderDuplicatePreventionIdentityRule,
  candidateCatalogItemIds: readonly CatalogItemId[],
  evidenceText: string,
): DuplicatePreventionRuleEvaluation {
  return {
    candidatePolicy: "reuse",
    candidateCatalogItemIds,
    evidenceSummary: {
      ruleKey: rule.ruleKey,
      matchKind: rule.matchKind,
      evidenceText,
      candidateCatalogItemIds,
    },
  };
}

function reviewOnlyRuleEvaluation(
  rule: CatalogProviderDuplicatePreventionIdentityRule,
  candidateCatalogItemIds: readonly CatalogItemId[],
  evidenceText: string,
): DuplicatePreventionRuleEvaluation {
  return {
    candidatePolicy: "review-only",
    candidateCatalogItemIds,
    evidenceSummary: {
      ruleKey: rule.ruleKey,
      matchKind: rule.matchKind,
      evidenceText,
      candidateCatalogItemIds,
    },
  };
}

async function findCatalogItemIdsForExternalCatalogItemReferences(
  db: CatalogProviderDuplicatePreventionDb,
  references: readonly { providerKey: string; externalKey: string }[],
): Promise<readonly CatalogItemId[]> {
  const values = references.flatMap((reference) => [reference.providerKey, reference.externalKey]);
  const referencePredicates = references.map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2})`).join(", ");
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT DISTINCT reference.catalog_item_id
     FROM catalog_external_catalog_item_references AS reference
     JOIN catalog_items AS item
       ON item.catalog_item_id = reference.catalog_item_id
     WHERE (reference.provider_key, reference.external_key) IN (${referencePredicates})
       AND item.status NOT IN ('archived', 'removed')
     ORDER BY reference.catalog_item_id ASC`,
    values,
  );

  return uniqueCatalogItemIds(result.rows.map((row) => row.catalog_item_id));
}

async function findCatalogItemIdsForExternalProductReferences(
  db: CatalogProviderDuplicatePreventionDb,
  references: readonly { providerKey: string; externalKey: string }[],
): Promise<readonly CatalogItemId[]> {
  const values = references.flatMap((reference) => [reference.providerKey, reference.externalKey]);
  const referencePredicates = references.map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2})`).join(", ");
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT DISTINCT reference.catalog_item_id
     FROM catalog_external_product_references AS reference
     JOIN catalog_items AS item
       ON item.catalog_item_id = reference.catalog_item_id
     WHERE (reference.provider_key, reference.external_key) IN (${referencePredicates})
       AND item.status NOT IN ('archived', 'removed')
     ORDER BY reference.catalog_item_id ASC`,
    values,
  );

  return uniqueCatalogItemIds(result.rows.map((row) => row.catalog_item_id));
}

async function findCatalogItemIdForExternalProductReference(
  db: CatalogProviderDuplicatePreventionDb,
  rawReference: { providerKey: string; externalKey: string },
): Promise<CatalogItemId | null> {
  const reference = normalizeExternalReferenceKeys(rawReference);
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT reference.catalog_item_id
     FROM catalog_external_product_references AS reference
     JOIN catalog_items AS item
       ON item.catalog_item_id = reference.catalog_item_id
     WHERE reference.provider_key = $1
       AND reference.external_key = $2
       AND item.status NOT IN ('archived', 'removed')
     LIMIT 1`,
    [reference.providerKey, reference.externalKey],
  );

  return (result.rows[0]?.catalog_item_id as CatalogItemId | undefined) ?? null;
}

async function findCatalogItemIdsForDeterministicPokemonCardFields(
  db: CatalogProviderDuplicatePreventionDb,
  input: {
    normalized: SourceObservationPokemonCardNormalized;
    catalog: CatalogProviderPromotionResolvedCatalogMapping;
    rule: Extract<
      CatalogProviderDuplicatePreventionIdentityRule,
      { matchKind: "deterministic-pokemon-card-field-match" }
    >;
    expansionReferenceId: ReferenceRecordId;
  },
): Promise<readonly CatalogItemId[]> {
  const fieldValues = fieldValuesForRule(input.normalized, input.catalog.fieldIds, input.rule.fieldMatches);
  const expansionFieldId = input.catalog.fieldIds[input.rule.referenceRecord.targetFieldKey];
  if (!fieldValues || !expansionFieldId) {
    return [];
  }

  const fieldPredicates = [
    ...fieldValues,
    { fieldId: expansionFieldId, value: { referenceId: input.expansionReferenceId } },
  ];
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT item.catalog_item_id
     FROM catalog_items AS item
     WHERE item.status NOT IN ('archived', 'removed')
       AND item.language_code = $1
       ${fieldPredicates.map((_, index) => `AND item.field_values @> $${index + 2}::jsonb`).join("\n       ")}
     ORDER BY item.updated_at DESC, item.catalog_item_id ASC`,
    [input.normalized.languageCode, ...fieldPredicates.map(fieldValueContainmentOperand)],
  );

  return uniqueCatalogItemIds(result.rows.map((row) => row.catalog_item_id));
}

async function findCatalogItemIdsForDeterministicMagicCatalogItemFields(
  db: CatalogProviderDuplicatePreventionDb,
  input: {
    normalized: SourceObservationMagicCardPrintNormalized | SourceObservationMagicSealedProductNormalized;
    catalog: CatalogProviderPromotionResolvedCatalogMapping;
    rule: Extract<
      CatalogProviderDuplicatePreventionIdentityRule,
      { matchKind: "deterministic-magic-catalog-item-field-match" }
    >;
    setReferenceId: ReferenceRecordId;
  },
): Promise<readonly CatalogItemId[]> {
  const fieldValues = fieldValuesForRule(input.normalized, input.catalog.fieldIds, input.rule.fieldMatches);
  const setFieldId = input.catalog.fieldIds[input.rule.referenceRecord.targetFieldKey];
  if (!fieldValues || !setFieldId) {
    return [];
  }

  const fieldPredicates = [...fieldValues, { fieldId: setFieldId, value: { referenceId: input.setReferenceId } }];
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT item.catalog_item_id
     FROM catalog_items AS item
     WHERE item.status NOT IN ('archived', 'removed')
       AND item.language_code = $1
       ${fieldPredicates.map((_, index) => `AND item.field_values @> $${index + 2}::jsonb`).join("\n       ")}
     ORDER BY item.updated_at DESC, item.catalog_item_id ASC`,
    [input.normalized.languageCode, ...fieldPredicates.map(fieldValueContainmentOperand)],
  );

  return uniqueCatalogItemIds(result.rows.map((row) => row.catalog_item_id));
}

async function findCatalogItemIdsForDeterministicOnePieceCatalogItemFields(
  db: CatalogProviderDuplicatePreventionDb,
  input: {
    normalized: SourceObservationOnePieceCardPrintNormalized | SourceObservationOnePieceSealedProductNormalized;
    catalog: CatalogProviderPromotionResolvedCatalogMapping;
    rule: Extract<
      CatalogProviderDuplicatePreventionIdentityRule,
      { matchKind: "deterministic-one-piece-catalog-item-field-match" }
    >;
    setReferenceId: ReferenceRecordId;
  },
): Promise<readonly CatalogItemId[]> {
  const fieldValues = fieldValuesForRule(input.normalized, input.catalog.fieldIds, input.rule.fieldMatches);
  const setFieldId = input.catalog.fieldIds[input.rule.referenceRecord.targetFieldKey];
  if (!fieldValues || !setFieldId) {
    return [];
  }

  const fieldPredicates = [...fieldValues, { fieldId: setFieldId, value: { referenceId: input.setReferenceId } }];
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT item.catalog_item_id
     FROM catalog_items AS item
     WHERE item.status NOT IN ('archived', 'removed')
       AND item.language_code = $1
       ${fieldPredicates.map((_, index) => `AND item.field_values @> $${index + 2}::jsonb`).join("\n       ")}
     ORDER BY item.updated_at DESC, item.catalog_item_id ASC`,
    [input.normalized.languageCode, ...fieldPredicates.map(fieldValueContainmentOperand)],
  );

  return uniqueCatalogItemIds(result.rows.map((row) => row.catalog_item_id));
}

/** The profile's One Piece print guard, which applies to whichever rule selects a candidate. */
function onePiecePrintIdentityGuard(
  profile: CatalogProviderIntegrationProfile,
): CatalogProviderDeterministicOnePieceCatalogItemFieldMatchRule["printIdentity"] | undefined {
  for (const rule of profile.duplicatePreventionMapping.rules) {
    if (rule.matchKind === "deterministic-one-piece-catalog-item-field-match" && rule.printIdentity) {
      return rule.printIdentity;
    }
  }
  return undefined;
}

type OnePiecePrintIdentityRow = Readonly<{
  catalog_item_id: string;
  provider_item_keys?: readonly string[] | null;
  provider_link_keys?: readonly string[] | null;
  art_variant?: JsonValue;
}>;

type OnePiecePrintDispute = Readonly<{
  catalogItemId: string;
  /** Every print key the Item holds names another printing of the observed card. */
  otherPrinting: boolean;
  reason: string;
}>;

/**
 * Every candidate that may not be this provider print, and why. A candidate confirmed by its own
 * provider reference is not disputed, and neither is one carrying no print evidence at all when the
 * card's ordinary printing is observed. See
 * CatalogProviderOnePiecePrintIdentityGuard.
 */
async function onePiecePrintIdentityDisputes(
  db: CatalogProviderDuplicatePreventionDb,
  input: {
    guard: NonNullable<CatalogProviderDeterministicOnePieceCatalogItemFieldMatchRule["printIdentity"]>;
    providerKey: string;
    externalKey: string;
    normalized: SourceObservationOnePieceCardPrintNormalized;
    candidateCatalogItemIds: readonly CatalogItemId[];
  },
): Promise<readonly OnePiecePrintDispute[]> {
  const { cardVariantKey, languageCode } = input.normalized;
  const observed = normalizeExternalReferenceKeys(input);
  const referencePrefix = input.guard.referenceKeyPrefix.trim().toLowerCase();
  const link = (key: string) => sourceObservationLinkExternalKey(languageCode, key).toLowerCase();
  const linkKey = link(input.externalKey);
  const linkPrefix = link(referencePrefix);
  // The card's plain key, which its ordinary printing holds and every other printing's key extends.
  const cardKey = cardVariantKey ? observed.externalKey.slice(0, -`:${cardVariantKey}`.length) : observed.externalKey;
  const isPrintingOf = (card: string) => (key: string) => key === card || key.startsWith(`${card}:`);
  const result = await db.query<OnePiecePrintIdentityRow>(
    `SELECT print_candidate.catalog_item_id,
       ARRAY(
         SELECT item_reference.external_key
         FROM catalog_external_catalog_item_references AS item_reference
         WHERE item_reference.catalog_item_id = print_candidate.catalog_item_id
           AND item_reference.provider_key = $2
           AND starts_with(item_reference.external_key, $3)
         ORDER BY item_reference.external_key
       ) AS provider_item_keys,
       ARRAY(
         SELECT link_reference.external_key
         FROM catalog_external_product_references AS link_reference
         WHERE link_reference.catalog_item_id = print_candidate.catalog_item_id
           AND link_reference.provider_key = $2
           AND starts_with(link_reference.external_key, $4)
         ORDER BY link_reference.external_key
       ) AS provider_link_keys,
       (
         SELECT entry -> 'value'
         FROM jsonb_array_elements(print_candidate.field_values) AS entry
         JOIN catalog_fields AS art_field
           ON art_field.field_id = entry ->> 'fieldId'
         WHERE art_field.key = $5
         LIMIT 1
       ) AS art_variant
     FROM catalog_items AS print_candidate
     WHERE print_candidate.catalog_item_id = ANY($1::text[])
     ORDER BY print_candidate.catalog_item_id ASC`,
    [
      [...input.candidateCatalogItemIds],
      observed.providerKey,
      referencePrefix,
      linkPrefix,
      input.guard.artVariantFieldKey,
    ],
  );

  return result.rows.flatMap((row): readonly OnePiecePrintDispute[] => {
    const catalogItemId = row.catalog_item_id;
    const itemKeys = row.provider_item_keys ?? [];
    const linkKeys = row.provider_link_keys ?? [];
    // Every retained print key must be the observation's own; one matching key does not outvote another.
    const conflicting = [
      ...itemKeys.filter((key) => key !== observed.externalKey),
      ...linkKeys.filter((key) => key !== linkKey),
    ];
    if (conflicting.length > 0) {
      return [
        {
          catalogItemId,
          otherPrinting:
            conflicting.length === itemKeys.length + linkKeys.length &&
            itemKeys.every(isPrintingOf(cardKey)) &&
            linkKeys.every(isPrintingOf(link(cardKey))),
          reason: `Catalog Item ${catalogItemId} holds ${observed.providerKey} print ${conflicting.join(", ")}, not ${observed.externalKey}`,
        },
      ];
    }
    const artVariant = row.art_variant ?? null;
    if (itemKeys.length > 0 || linkKeys.length > 0 || (artVariant === null && !cardVariantKey)) {
      return [];
    }
    const recorded =
      artVariant === null
        ? `does not say which printing it is and`
        : `records ${input.guard.artVariantFieldKey} ${JSON.stringify(artVariant)} but`;
    return [
      {
        catalogItemId,
        otherPrinting: false,
        reason: `Catalog Item ${catalogItemId} ${recorded} holds no ${observed.providerKey} print reference, so the printed fields cannot show it is ${observed.externalKey}; link its ${observed.providerKey} card reference to reuse it`,
      },
    ];
  });
}

/** The review diagnostic naming every disputed candidate, or null when none is. */
function onePiecePrintContradiction(
  print: Readonly<{ providerKey: string; externalKey: string }>,
  disputes: readonly OnePiecePrintDispute[],
): string | null {
  const { providerKey, externalKey } = normalizeExternalReferenceKeys(print);
  return disputes.length > 0
    ? `Review before promoting ${providerKey} ${externalKey}: ${disputes.map(({ reason }) => reason).join("; ")}.`
    : null;
}

async function findPartialDraftCatalogItemIdForPokemonCard(
  db: CatalogProviderDuplicatePreventionDb,
  input: {
    profile: CatalogProviderIntegrationProfile;
    normalized: SourceObservationPokemonCardNormalized;
    catalog: CatalogProviderPromotionResolvedCatalogMapping;
    rule: Extract<
      CatalogProviderDuplicatePreventionIdentityRule,
      { matchKind: "partial-draft-pokemon-card-field-match" }
    >;
  },
): Promise<CatalogItemId | null> {
  const reusableTags = input.rule.requiredTags.flatMap((tagRule) =>
    tagValueForRule(tagRule, input.profile, input.normalized),
  );
  const fieldValues = fieldValuesForRule(input.normalized, input.catalog.fieldIds, input.rule.fieldMatches);
  if (!fieldValues) {
    return null;
  }

  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT item.catalog_item_id
     FROM catalog_items AS item
     LEFT JOIN catalog_external_product_references AS reference
       ON reference.catalog_item_id = item.catalog_item_id
     WHERE item.status = 'draft'
       AND item.language_code = $1
       AND item.tags @> $2::jsonb
       ${fieldValues.map((_, index) => `AND item.field_values @> $${index + 3}::jsonb`).join("\n       ")}
       AND reference.catalog_item_id IS NULL
     ORDER BY item.updated_at DESC, item.catalog_item_id ASC
     LIMIT 1`,
    [input.normalized.languageCode, JSON.stringify(reusableTags), ...fieldValues.map(fieldValueContainmentOperand)],
  );

  return (result.rows[0]?.catalog_item_id as CatalogItemId | undefined) ?? null;
}

// The promotion's resolved hierarchy record when it is this rule's type, otherwise the name-keyed record.
async function ruleReferenceRecordId(
  input: Readonly<{
    db: CatalogProviderDuplicatePreventionDb;
    normalized: SourceObservationNormalized;
    resolvedReference?: CatalogProviderDuplicatePreventionResolvedReference | undefined;
  }>,
  referenceRecord: Readonly<{ typeKey: string; keyPath: string }>,
): Promise<ReferenceRecordId | null> {
  if (input.resolvedReference?.typeKey === referenceRecord.typeKey) {
    return input.resolvedReference.referenceRecordId;
  }
  const name = stringAtPath(input.normalized, referenceRecord.keyPath);
  const key = name ? normalizeReferenceKey(name) : "";
  return key ? findReferenceRecordByTypeAndKey(input.db, referenceRecord.typeKey, key) : null;
}

async function findReferenceRecordByTypeAndKey(
  db: CatalogProviderDuplicatePreventionDb,
  typeKey: string,
  key: string,
): Promise<ReferenceRecordId | null> {
  const existing = await db.query<{ reference_record_id: string }>(
    `SELECT reference_record_id
     FROM catalog_reference_records
     WHERE type_key = $1
       AND key = $2
     LIMIT 1`,
    [typeKey, key],
  );

  return (existing.rows[0]?.reference_record_id as ReferenceRecordId | undefined) ?? null;
}

type CatalogItemFieldValuePredicate = Readonly<{ fieldId: FieldId; value: JsonValue }>;

/**
 * Builds one `{ fieldId, value }` predicate per configured field match, or
 * null when any configured field is unmapped or absent from the observation:
 * a dropped predicate would widen the match instead of failing it.
 */
function fieldValuesForRule(
  normalized: SourceObservationNormalized,
  fieldIds: CatalogProviderPromotionResolvedCatalogMapping["fieldIds"],
  fieldMatches: readonly {
    fieldKey: keyof CatalogProviderPromotionResolvedCatalogMapping["fieldIds"];
    valuePath: string;
    valueTransform?: "localized-text";
  }[],
): readonly CatalogItemFieldValuePredicate[] | null {
  const fieldValues = fieldMatches.flatMap((fieldMatch) => {
    const value = valueAtPath(normalized, fieldMatch.valuePath);
    if (value === undefined || value === null) {
      return [];
    }
    const fieldId = fieldIds[fieldMatch.fieldKey];
    if (!fieldId) {
      return [];
    }
    return [
      {
        fieldId,
        value:
          fieldMatch.valueTransform === "localized-text" && typeof value === "string"
            ? localizedJsonText(value)
            : value,
      },
    ];
  });

  return fieldValues.length === fieldMatches.length ? fieldValues : null;
}

/**
 * `catalog_items.field_values` is projected as a JSONB array of
 * `{ fieldId, value }` entries, so each containment operand must be a
 * one-element array; a bare object operand is never contained in the array.
 */
function fieldValueContainmentOperand(fieldValue: CatalogItemFieldValuePredicate): string {
  return JSON.stringify([fieldValue]);
}

function tagValueForRule(
  rule: CatalogProviderDuplicatePreventionTagRule,
  profile: CatalogProviderIntegrationProfile,
  normalized: SourceObservationPokemonCardNormalized,
): readonly string[] {
  if (rule.kind === "profile-provider-key") {
    return [profile.providerKey];
  }
  if (rule.kind === "static") {
    return rule.value ? [rule.value] : [];
  }
  if (!rule.template || !rule.values) {
    return [];
  }

  return [
    Object.entries(rule.values).reduce(
      (tag, [key, path]) => tag.replaceAll(`{${key}}`, stringAtPath(normalized, path) ?? ""),
      rule.template,
    ),
  ];
}

/** Catalog Items record external reference keys trimmed and lowercased; every lookup reads that form. */
function normalizeExternalReferenceKeys(reference: { providerKey: string; externalKey: string }) {
  return {
    providerKey: reference.providerKey.trim().toLowerCase(),
    externalKey: reference.externalKey.trim().toLowerCase(),
  };
}

function uniqueExternalCatalogItemReferences(
  references: readonly NonNullable<SourceObservationNormalized["externalCatalogItemReferences"]>[number][],
) {
  const seen = new Set<string>();
  return references
    .map(normalizeExternalReferenceKeys)
    .filter((reference) => reference.providerKey.length > 0 && reference.externalKey.length > 0)
    .filter((reference) => {
      const key = `${reference.providerKey}:${reference.externalKey}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

function uniqueExternalProductReferences(
  references: readonly NonNullable<SourceObservationNormalized["externalProductReferences"]>[number][],
) {
  const seen = new Set<string>();
  return references
    .map(normalizeExternalReferenceKeys)
    .filter((reference) => reference.providerKey.length > 0 && reference.externalKey.length > 0)
    .filter((reference) => {
      const key = `${reference.providerKey}:${reference.externalKey}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

function uniqueCatalogItemIds(values: readonly string[]): readonly CatalogItemId[] {
  return uniqueStrings(values).map((value) => value as CatalogItemId);
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.trim().toLowerCase();
    if (!key || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function ambiguousDiagnosticText(rule: CatalogProviderDuplicatePreventionIdentityRule): string {
  if (rule.matchKind === "exact-external-catalog-item-reference") {
    return "Multiple Catalog Items match this Source Observation's external catalog item references.";
  }
  if (rule.matchKind === "deterministic-pokemon-card-field-match") {
    return "Multiple Catalog Items match this Source Observation's deterministic card evidence.";
  }
  if (rule.matchKind === "deterministic-magic-catalog-item-field-match") {
    return "Multiple Catalog Items match this Source Observation's deterministic Magic identity evidence.";
  }
  if (rule.matchKind === "deterministic-one-piece-catalog-item-field-match") {
    return "Multiple Catalog Items match this Source Observation's deterministic One Piece identity evidence.";
  }
  return `Multiple Catalog Items match this Source Observation's duplicate-prevention rule '${rule.ruleKey}'.`;
}

function localizedJsonText(value: string): JsonObject {
  return {
    defaultLocale: "en",
    values: {
      en: value,
    },
  };
}

function normalizeReferenceKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function stringAtPath(value: JsonValue, path: string): string | null {
  const found = valueAtPath(value, path);
  if (typeof found === "string" || typeof found === "number" || typeof found === "boolean") {
    const normalized = String(found).trim();
    return normalized ? normalized : null;
  }
  return null;
}

function valueAtPath(value: JsonValue, path: string): JsonValue | undefined {
  const segments = path.split(".").filter(Boolean);
  let current: JsonValue | undefined = value;

  for (const segment of segments) {
    if (!isJsonRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }

  return current;
}

function isJsonRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
