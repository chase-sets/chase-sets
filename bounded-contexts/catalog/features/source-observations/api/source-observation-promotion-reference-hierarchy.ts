import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { toJsonValue, type JsonValue } from "@chase-sets/primitives/json";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { ReferenceRecordId, ReferenceTypeId } from "../../../ids";
import type { LocalizedTextMap } from "../../../support/runtime-support/common";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import {
  evolveReferenceRecord,
  evolveReferenceType,
  initialReferenceRecordState,
  initialReferenceTypeState,
  isLegalReferenceRecordTransition,
  isLegalReferenceTypeTransition,
  type ReferenceRecordEvent,
  type ReferenceRecordState,
  type ReferenceTypeEvent,
} from "../../reference-data/domain/domain";
import {
  type SourceObservationLorcanaCardPrintNormalized,
  type SourceObservationLorcanaSetReferenceNormalized,
  type SourceObservationLorcanaSealedProductNormalized,
  type SourceObservationMagicCardPrintNormalized,
  type SourceObservationMagicSetReferenceNormalized,
  type SourceObservationMagicSealedProductNormalized,
  type SourceObservationOnePieceCardPrintNormalized,
  type SourceObservationOnePieceSetReferenceNormalized,
  type SourceObservationOnePieceSealedProductNormalized,
  type SourceObservationYugiohSetReferenceNormalized,
  type SourceObservationPokemonCardNormalized,
  type SourceObservationPokemonSealedProductNormalized,
  type SourceObservationYugiohCardPrintNormalized,
  type SourceObservationYugiohSealedProductNormalized,
} from "../domain/domain";
import { type CatalogProviderIntegrationProfile } from "./provider-integration-profiles";
import {
  holdsLanguageEdition,
  provisionCatalogProviderReferenceHierarchy,
  type CatalogProviderReferenceRecordProvision,
  type CatalogProviderReferenceScopeRecord,
} from "./promotion/provider-reference-hierarchy-provisioner";

export type CatalogItemPromotableSourceObservationNormalized =
  | SourceObservationPokemonCardNormalized
  | SourceObservationPokemonSealedProductNormalized
  | SourceObservationMagicCardPrintNormalized
  | SourceObservationMagicSealedProductNormalized
  | SourceObservationLorcanaCardPrintNormalized
  | SourceObservationLorcanaSealedProductNormalized
  | SourceObservationOnePieceCardPrintNormalized
  | SourceObservationOnePieceSealedProductNormalized
  | SourceObservationYugiohSealedProductNormalized;

export type ReferenceHierarchySourceObservationNormalized =
  | CatalogItemPromotableSourceObservationNormalized
  | SourceObservationYugiohCardPrintNormalized
  | SourceObservationMagicSetReferenceNormalized
  | SourceObservationLorcanaSetReferenceNormalized
  | SourceObservationOnePieceSetReferenceNormalized
  | SourceObservationYugiohSetReferenceNormalized;

export async function ensurePokemonReferenceHierarchy(input: {
  deps: CatalogRuntimeDeps;
  referenceData: ReferenceDataServices;
  profile: CatalogProviderIntegrationProfile;
  normalized: SourceObservationPokemonCardNormalized;
  context: EventStoreContext;
}): Promise<ReferenceRecordId> {
  const result = await resolvePokemonReferenceHierarchy(input);
  return result.targetReferenceRecordId;
}

/**
 * Provision the Pokemon Reference Type/Record hierarchy and return the resolved
 * target (expansion) record id plus a map of every reference type key to its
 * resolved record id. Promotion alias planning needs the per-type-key
 * map so set-equivalent / series-equivalent aliases can resolve their Reference
 * Record id before they become Catalog facts.
 */
export async function resolvePokemonReferenceHierarchy(input: {
  deps: CatalogRuntimeDeps;
  referenceData: ReferenceDataServices;
  profile: CatalogProviderIntegrationProfile;
  normalized: SourceObservationPokemonCardNormalized;
  context: EventStoreContext;
}): Promise<{
  targetReferenceRecordId: ReferenceRecordId;
  referenceRecordIdsByTypeKey: Readonly<Record<string, string>>;
}> {
  return resolvePromotionReferenceHierarchy(input);
}

/**
 * `scopeRecordId` is the scope an accepted Provider Scope Mapping placed the
 * observation in. When that scope is a Set or Expansion it is the target:
 * providers spell a Set's code and name their own way, so finding it again
 * from their values can miss it and create a duplicate.
 */
export async function resolvePromotionReferenceHierarchy(input: {
  deps: CatalogRuntimeDeps;
  referenceData: ReferenceDataServices;
  profile: CatalogProviderIntegrationProfile;
  normalized: ReferenceHierarchySourceObservationNormalized;
  scopeRecordId?: string;
  context: EventStoreContext;
}): Promise<{
  targetReferenceRecordId: ReferenceRecordId;
  referenceRecordIdsByTypeKey: Readonly<Record<string, string>>;
}> {
  const scopeRecord = await readScopeRecord(input.deps, input.scopeRecordId);
  if (input.normalized.kind === "yugioh-sealed-product") {
    return resolveYugiohSealedProductSetReference({
      deps: input.deps,
      normalized: input.normalized,
      scopeRecord,
    });
  }

  const result = await provisionCatalogProviderReferenceHierarchy({
    profile: input.profile,
    payload: promotionReferenceHierarchyPayload(input.normalized),
    scopeRecord,
    provisioner: {
      ensureReferenceType: (def) => ensureReferenceType(input, def),
      ensureReferenceRecord: (def) => ensureReferenceRecord(input, def),
    },
  });

  const referenceRecordIdsByTypeKey: Record<string, string> = {};
  for (const recordRule of input.profile.referenceHierarchyMapping.referenceRecords) {
    const referenceRecordId = result.referenceRecordIdsByRuleKey.get(recordRule.ruleKey);
    if (referenceRecordId) {
      // Last rule per type key wins; expansion/series each have a single rule.
      referenceRecordIdsByTypeKey[recordRule.typeKey.trim().toLowerCase()] = referenceRecordId;
    }
  }

  return {
    targetReferenceRecordId: result.targetReferenceRecordId,
    referenceRecordIdsByTypeKey,
  };
}

/**
 * READ-ONLY reference hierarchy resolution for promotion preview. Resolves the
 * same deterministic target/type-key ids the executing path would provision,
 * but never creates or publishes a Reference Type or Reference Record. A record
 * the executing path would create is reported by its deterministic id; the
 * display identity resolver then sees it as absent, which is the truthful
 * preview of the current Catalog data. A reuse candidate the executing path
 * would refuse is refused here by the same authoritative-history proof.
 */
export async function resolvePromotionReferenceHierarchyReadOnly(input: {
  deps: CatalogRuntimeDeps;
  profile: CatalogProviderIntegrationProfile;
  normalized: ReferenceHierarchySourceObservationNormalized;
  scopeRecordId?: string;
}): Promise<{
  targetReferenceRecordId: ReferenceRecordId;
  referenceRecordIdsByTypeKey: Readonly<Record<string, string>>;
}> {
  const scopeRecord = await readScopeRecord(input.deps, input.scopeRecordId);
  if (input.normalized.kind === "yugioh-sealed-product") {
    return resolveYugiohSealedProductSetReference({
      deps: input.deps,
      normalized: input.normalized,
      scopeRecord,
    });
  }

  const result = await provisionCatalogProviderReferenceHierarchy({
    profile: input.profile,
    payload: promotionReferenceHierarchyPayload(input.normalized),
    scopeRecord,
    provisioner: {
      ensureReferenceType: async () => undefined,
      ensureReferenceRecord: async (def) =>
        (await readProvisionableReferenceRecord(input.deps, def, await findExistingReferenceRecord(input.deps, def)))
          .referenceRecordId,
    },
  });

  const referenceRecordIdsByTypeKey: Record<string, string> = {};
  for (const recordRule of input.profile.referenceHierarchyMapping.referenceRecords) {
    const referenceRecordId = result.referenceRecordIdsByRuleKey.get(recordRule.ruleKey);
    if (referenceRecordId) {
      referenceRecordIdsByTypeKey[recordRule.typeKey.trim().toLowerCase()] = referenceRecordId;
    }
  }

  return {
    targetReferenceRecordId: result.targetReferenceRecordId,
    referenceRecordIdsByTypeKey,
  };
}

export async function resolveYugiohSealedProductSetReference(input: {
  deps: CatalogRuntimeDeps;
  normalized: SourceObservationYugiohSealedProductNormalized;
  scopeRecord?: CatalogProviderReferenceScopeRecord | null;
}): Promise<{
  targetReferenceRecordId: ReferenceRecordId;
  referenceRecordIdsByTypeKey: Readonly<Record<string, string>>;
}> {
  const setIds = Array.from(
    new Set(
      (input.normalized.boxOfSetEvidence ?? [])
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  );

  if (setIds.length > 1) {
    throw new Error(
      `YGOJSON sealed product promotion is blocked because boxOf evidence resolves ambiguously to ${setIds.length} Yu-Gi-Oh! sets.`,
    );
  }
  if (input.scopeRecord?.typeKey === "set") {
    const { referenceRecordId } = input.scopeRecord;
    return { targetReferenceRecordId: referenceRecordId, referenceRecordIdsByTypeKey: { set: referenceRecordId } };
  }
  if (setIds.length === 0) {
    throw new Error(
      "YGOJSON sealed product promotion is blocked because no Yu-Gi-Oh! Set Reference Record id was observed in boxOf evidence.",
    );
  }

  const setId = setIds[0] as string;
  const matches = await input.deps.db.query<{ reference_record_id: string }>(
    `SELECT reference_record_id
     FROM catalog_reference_records
     WHERE type_key = $1
       AND attributes ->> $2 = $3
     ORDER BY reference_record_id ASC`,
    ["set", "ygojson-set-id", setId],
  );

  if (matches.rows.length === 0) {
    throw new Error(
      `YGOJSON sealed product promotion is blocked because Yu-Gi-Oh! Set Reference Record '${setId}' is missing.`,
    );
  }
  if (matches.rows.length > 1) {
    throw new Error(
      `YGOJSON sealed product promotion is blocked because Yu-Gi-Oh! Set Reference Record '${setId}' is ambiguous (${matches.rows.length} matches).`,
    );
  }

  const targetReferenceRecordId = matches.rows[0]?.reference_record_id as ReferenceRecordId;
  return {
    targetReferenceRecordId,
    referenceRecordIdsByTypeKey: { set: targetReferenceRecordId },
  };
}

export async function resolveReferenceDataPromotionHierarchy(input: {
  deps: CatalogRuntimeDeps;
  referenceData: ReferenceDataServices;
  profile: CatalogProviderIntegrationProfile;
  normalized:
    | SourceObservationMagicSetReferenceNormalized
    | SourceObservationLorcanaSetReferenceNormalized
    | SourceObservationOnePieceSetReferenceNormalized
    | SourceObservationYugiohSetReferenceNormalized;
  context: EventStoreContext;
}): Promise<{
  targetReferenceRecordId: ReferenceRecordId;
  referenceRecordIdsByTypeKey: Readonly<Record<string, string>>;
}> {
  return resolvePromotionReferenceHierarchy(input);
}

function promotionReferenceHierarchyPayload(normalized: ReferenceHierarchySourceObservationNormalized): JsonValue {
  if (normalized.kind === "magic-set-reference") {
    return toJsonValue({
      ...normalized,
      set: {
        code: normalized.setCode,
        name: normalized.setName,
      },
      set_name: normalized.setName,
    });
  }

  if (normalized.kind === "one-piece-set-reference") {
    return toJsonValue({
      ...normalized,
      expansion: {
        id: normalized.setId,
        code: normalized.setCode,
        name: normalized.setName,
        release_date: normalized.releaseDate,
      },
      set: {
        code: normalized.setCode,
        name: normalized.setName,
      },
      set_name: normalized.setName,
    });
  }

  if (normalized.kind === "lorcana-set-reference") {
    return toJsonValue({
      ...normalized,
      set: {
        id: normalized.setId,
        code: normalized.setCode,
        name: normalized.setName,
        release_date: normalized.releaseDate,
      },
      set_name: normalized.setName,
    });
  }

  if (normalized.kind === "magic-card-print" || normalized.kind === "magic-sealed-product") {
    return toJsonValue({
      ...normalized,
      set: normalized.setCode,
      set_name: normalized.setName,
    });
  }

  if (normalized.kind === "lorcana-card-print") {
    const set = {
      id: normalized.setId,
      code: normalized.setCode,
      name: normalized.setName,
      release_date: normalized.releaseDate,
    };
    return toJsonValue({
      ...normalized,
      set,
      // Scrydex hierarchy rules use the provider's card.expansion paths.
      card: { expansion: set },
      set_name: normalized.setName,
    });
  }

  if (normalized.kind === "lorcana-sealed-product") {
    return toJsonValue({
      ...normalized,
      sealedProduct: {
        set: normalized.setName
          ? {
              id: normalized.setId,
              code: normalized.setCode,
              name: normalized.setName,
              release_date: normalized.releaseDate,
            }
          : null,
      },
      set_name: normalized.setName,
    });
  }

  if (normalized.kind === "one-piece-card-print") {
    return toJsonValue({
      ...normalized,
      card: {
        expansion: {
          id: normalized.setId,
          code: normalized.setCode,
          name: normalized.setName,
          release_date: normalized.releaseDate,
        },
      },
    });
  }

  if (normalized.kind === "one-piece-sealed-product") {
    return toJsonValue({
      ...normalized,
      sealedProduct: {
        expansion: normalized.setId
          ? {
              id: normalized.setId,
              code: normalized.setCode,
              name: normalized.setName,
              release_date: normalized.releaseDate,
            }
          : null,
      },
    });
  }

  if (normalized.kind === "yugioh-card-print") {
    // YGOPRODeck's Set rule reads the raw selectedPrint. A card's set_code is its print number
    // (for example SDY-006), not the Set's code, so only the set name is carried; the Set's
    // ygoprodeck-set-code comes from the set-level observation.
    return toJsonValue({
      ...normalized,
      selectedPrint: { set_name: normalized.setName },
    });
  }

  if (normalized.kind === "yugioh-set-reference") {
    return toJsonValue({
      ...normalized,
      set: {
        id: normalized.ygojsonId ?? normalized.setCode,
        code: normalized.setCode,
        set_code: normalized.setCode,
        set_name: normalized.setName,
        name: { en: normalized.setName },
      },
      selectedPrint: {
        set_code: normalized.setCode,
        set_name: normalized.setName,
      },
      set_name: normalized.setName,
      productLineName: normalized.productLineName,
    });
  }

  return toJsonValue(normalized);
}

async function ensureReferenceType(
  input: {
    deps: CatalogRuntimeDeps;
    referenceData: ReferenceDataServices;
    context: EventStoreContext;
  },
  def: {
    referenceTypeId: ReferenceTypeId;
    key: string;
    name: string;
    description: string;
    attributeKeys: readonly string[];
  },
): Promise<void> {
  const streamId = `catalog.reference-type-${def.referenceTypeId}`;
  const history = await readCompleteStream(input.deps.eventStore, { streamId });
  const codec = createPassthroughDomainEventCodec<ReferenceTypeEvent>();
  let state = initialReferenceTypeState;
  for (const stored of history) {
    const event = codec.decode(stored);
    if (!isLegalReferenceTypeTransition(state, event, def.referenceTypeId)) {
      throw new Error(`promotion-reference-history-invalid:${streamId}`);
    }
    state = evolveReferenceType(state, event);
  }
  if (history.length > 0 && (state.key !== def.key || !isProvisionableStatus(state.status))) {
    throw new Error(`promotion-reference-history-invalid:${streamId}`);
  }
  if (state.status === "active") return;
  // Every write is fenced to the history this validation saw. A revision that
  // lands between the read and the publish refuses with the event store's
  // concurrency conflict instead of publishing a type that was never validated.
  let expectedVersion = history[history.length - 1]?.streamVersion ?? 0;
  if (history.length === 0) {
    const created = await input.referenceData.referenceTypeCommandHandler({
      streamId,
      command: {
        type: "CreateReferenceType",
        referenceTypeId: def.referenceTypeId,
        key: def.key,
        name: localizedText(def.name),
        description: localizedText(def.description),
        attributeKeys: def.attributeKeys,
      },
      context: input.context,
      expectedVersion,
    });
    expectedVersion = created.version;
  }
  await input.referenceData.referenceTypeCommandHandler({
    streamId,
    command: { type: "PublishReferenceType" },
    context: input.context,
    expectedVersion,
  });
}

async function ensureReferenceRecord(
  input: {
    deps: CatalogRuntimeDeps;
    referenceData: ReferenceDataServices;
    context: EventStoreContext;
  },
  def: CatalogProviderReferenceRecordProvision,
): Promise<ReferenceRecordId> {
  const { referenceRecordId, streamId, state, version } = await readProvisionableReferenceRecord(
    input.deps,
    def,
    await findExistingReferenceRecord(input.deps, def),
  );
  if (state.status === "active") return referenceRecordId;
  // Every write is fenced to the history this validation saw. A revision that
  // lands between the read and the publish refuses with the event store's
  // concurrency conflict instead of publishing a record that was never validated.
  let expectedVersion = version;
  if (version === 0) {
    const created = await input.referenceData.referenceRecordCommandHandler({
      streamId,
      command: {
        type: "CreateReferenceRecord",
        referenceRecordId: def.referenceRecordId,
        typeKey: def.typeKey,
        key: def.key,
        name: localizedText(def.name),
        description: localizedText(def.description),
        attributes: def.attributes ?? {},
        relationships: def.relationships ?? [],
      },
      context: input.context,
      expectedVersion,
    });
    expectedVersion = created.version;
  }
  await input.referenceData.referenceRecordCommandHandler({
    streamId,
    command: { type: "PublishReferenceRecord" },
    context: input.context,
    expectedVersion,
  });
  return referenceRecordId;
}

/**
 * A reuse candidate discovered through the projected read model, together with
 * the selector that discovered it. The projection only discovers; the selector
 * is re-proven against the candidate's complete authoritative history before
 * provisioning accepts the candidate.
 */
type ReferenceRecordReuseCandidate = Readonly<{
  referenceRecordId: ReferenceRecordId;
  selector:
    | Readonly<{ kind: "type-key" }>
    | Readonly<{ kind: "provider-attribute"; attributeKey: string; attributeValue: string }>;
}>;

/**
 * Fold the complete authoritative history of the record provisioning would
 * reuse or create, validating every transition, and prove the folded record is
 * the one the rule asked for: the requested type, a draft or active lifecycle,
 * and the selector that discovered it (requested key, or the exact requested
 * provider attribute) still holding. A lagging projection can therefore never
 * redirect provisioning to a record that was renamed or re-keyed away, and a
 * stream the evolver would fold but the decider could never have produced is
 * refused instead of folded. A record that does not hold the requested
 * language edition is refused too: its key or id cannot be given to a second
 * record, and reusing it would mix language editions. The returned version is
 * the fence for any write.
 */
async function readProvisionableReferenceRecord(
  deps: CatalogRuntimeDeps,
  def: Pick<CatalogProviderReferenceRecordProvision, "referenceRecordId" | "typeKey" | "key" | "languageEdition">,
  candidate: ReferenceRecordReuseCandidate | null,
): Promise<{
  referenceRecordId: ReferenceRecordId;
  streamId: string;
  state: ReferenceRecordState;
  version: number;
}> {
  const referenceRecordId = candidate?.referenceRecordId ?? def.referenceRecordId;
  const { streamId, state, version } = await foldReferenceRecord(deps, referenceRecordId);
  const selector = candidate?.selector ?? { kind: "type-key" };
  const represented =
    version > 0 &&
    state.typeKey === def.typeKey &&
    isProvisionableStatus(state.status) &&
    (referenceRecordId !== def.referenceRecordId || state.key === def.key) &&
    (selector.kind === "type-key"
      ? state.key === def.key
      : scalarAttributeText(state.attributes[selector.attributeKey]) === selector.attributeValue);
  if (version > 0 ? !represented : candidate !== null) {
    throw new Error(`promotion-reference-history-invalid:${streamId}`);
  }
  if (version > 0 && !holdsLanguageEdition(state.attributes, def.languageEdition)) {
    throw new Error(`promotion-reference-language-edition-conflict:${streamId}`);
  }
  return { referenceRecordId, streamId, state, version };
}

/** Fold a record's complete history, refusing a stream the decider could never have produced; version 0 is no history. */
async function foldReferenceRecord(
  deps: CatalogRuntimeDeps,
  referenceRecordId: ReferenceRecordId,
): Promise<{ streamId: string; state: ReferenceRecordState; version: number }> {
  const streamId = `catalog.reference-record-${referenceRecordId}`;
  const history = await readCompleteStream(deps.eventStore, { streamId });
  const codec = createPassthroughDomainEventCodec<ReferenceRecordEvent>();
  let state = initialReferenceRecordState;
  for (const stored of history) {
    const event = codec.decode(stored);
    if (!isLegalReferenceRecordTransition(state, event, referenceRecordId)) {
      throw new Error(`promotion-reference-history-invalid:${streamId}`);
    }
    state = evolveReferenceRecord(state, event);
  }
  return { streamId, state, version: history[history.length - 1]?.streamVersion ?? 0 };
}

/** The scope's own record while it is active; a retired scope decides nothing. */
async function readScopeRecord(
  deps: CatalogRuntimeDeps,
  scopeRecordId: string | undefined,
): Promise<CatalogProviderReferenceScopeRecord | null> {
  if (!scopeRecordId) return null;
  const referenceRecordId = scopeRecordId as ReferenceRecordId;
  const { state } = await foldReferenceRecord(deps, referenceRecordId);
  return state.status === "active" && state.typeKey
    ? { referenceRecordId, typeKey: state.typeKey, attributes: state.attributes }
    : null;
}

function isProvisionableStatus(status: ReferenceRecordState["status"]): boolean {
  return status === "draft" || status === "active";
}

/** The text a provider attribute discovery query (`attributes ->> key`) compares; non-scalars never match. */
function scalarAttributeText(value: JsonValue | undefined): string | null {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : null;
}

const provisionableStatusSql = "\n       AND status IN ('draft', 'active')";

/**
 * Discovers a reuse candidate by type/key, then by provider attribute, offering
 * a provisionable (draft or active) record first. A retired duplicate's key
 * therefore gives way to the active record carrying the same provider id. With
 * no provisionable candidate, a retired one is still offered so its proof
 * refuses it, rather than provisioning a new record beside it.
 */
async function findExistingReferenceRecord(
  deps: CatalogRuntimeDeps,
  def: Pick<CatalogProviderReferenceRecordProvision, "typeKey" | "key" | "attributes" | "languageEdition">,
): Promise<ReferenceRecordReuseCandidate | null> {
  return (
    (await findReferenceRecordCandidate(deps, def, provisionableStatusSql)) ??
    findReferenceRecordCandidate(deps, def, "")
  );
}

async function findReferenceRecordCandidate(
  deps: CatalogRuntimeDeps,
  def: {
    typeKey: string;
    key: string;
    attributes?: Readonly<Record<string, JsonValue>>;
  },
  statusSql: string,
): Promise<ReferenceRecordReuseCandidate | null> {
  const existing = await deps.db.query<{ reference_record_id: string }>(
    `SELECT reference_record_id
     FROM catalog_reference_records
     WHERE type_key = $1 AND key = $2${statusSql}
     LIMIT 1`,
    [def.typeKey, def.key],
  );

  const referenceRecordId = existing.rows[0]?.reference_record_id;
  if (referenceRecordId) {
    return { referenceRecordId: referenceRecordId as ReferenceRecordId, selector: { kind: "type-key" } };
  }

  return findReferenceRecordByProviderAttribute(deps, def, statusSql);
}

async function findReferenceRecordByProviderAttribute(
  deps: CatalogRuntimeDeps,
  def: Pick<CatalogProviderReferenceRecordProvision, "typeKey" | "attributes" | "languageEdition">,
  statusSql: string,
): Promise<ReferenceRecordReuseCandidate | null> {
  const providerAttribute = Object.entries(def.attributes ?? {}).find(
    ([key, value]) => isProviderReferenceAttributeKey(key) && typeof value === "string" && value.trim().length > 0,
  );
  if (!providerAttribute) {
    return null;
  }
  const [attributeKey, attributeValue] = providerAttribute;
  if (typeof attributeValue !== "string" || attributeValue.trim().length === 0) {
    return null;
  }

  const existing = await deps.db.query<{
    reference_record_id: string;
    attributes: Readonly<Record<string, JsonValue>> | null;
  }>(
    `SELECT reference_record_id, attributes
     FROM catalog_reference_records
     WHERE type_key = $1
       AND attributes ->> $2 = $3${statusSql}
     ORDER BY reference_record_id`,
    [def.typeKey, attributeKey, attributeValue],
  );

  // Every language edition of a provider product shares its provider id, so
  // only the record holding the requested language edition is a candidate.
  const eligible = existing.rows.filter((row) => holdsLanguageEdition(row.attributes ?? {}, def.languageEdition));
  // Two records claiming one provider code cannot be told apart by it; a direct key match already won.
  if (eligible.length > 1) {
    throw new PromotionReferenceProviderAttributeAmbiguityError(
      def.typeKey,
      attributeKey,
      attributeValue,
      eligible.map((row) => row.reference_record_id as ReferenceRecordId),
    );
  }
  const referenceRecordId = eligible[0]?.reference_record_id;
  return referenceRecordId
    ? {
        referenceRecordId: referenceRecordId as ReferenceRecordId,
        selector: { kind: "provider-attribute", attributeKey, attributeValue },
      }
    : null;
}

/**
 * A provider code that more than one eligible Reference Record of the same type carries. Provisioning
 * refuses it instead of picking one by ID order; a reviewer resolves which record owns the code.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12666
 */
export class PromotionReferenceProviderAttributeAmbiguityError extends Error {
  public readonly code = "promotion-reference-provider-attribute-ambiguous";
  public readonly typeKey: string;
  public readonly attributeKey: string;
  public readonly attributeValue: string;
  public readonly referenceRecordIds: readonly ReferenceRecordId[];

  public constructor(
    typeKey: string,
    attributeKey: string,
    attributeValue: string,
    referenceRecordIds: readonly ReferenceRecordId[],
  ) {
    super(
      `promotion-reference-provider-attribute-ambiguous:${typeKey}:${attributeKey}=${attributeValue}:${referenceRecordIds.join(",")}`,
    );
    this.name = "PromotionReferenceProviderAttributeAmbiguityError";
    this.typeKey = typeKey;
    this.attributeKey = attributeKey;
    this.attributeValue = attributeValue;
    this.referenceRecordIds = referenceRecordIds;
  }
}

/**
 * Provider attributes that identify one record of their type, so a provider
 * record can be reused under a seeded record's canonical key. LorcanaJSON and
 * Lorcast set codes are on the seeded Lorcana sets for exactly this reuse.
 */
function isProviderReferenceAttributeKey(key: string): boolean {
  return (
    key.startsWith("tcgdex-") ||
    key.startsWith("tcgplayer-") ||
    key.startsWith("scryfall-") ||
    key.startsWith("mtgjson-") ||
    key.startsWith("scrydex-one-piece-") ||
    key.startsWith("lorcanajson-") ||
    key.startsWith("lorcast-")
  );
}

function localizedText(value: string): LocalizedTextMap {
  return {
    defaultLocale: "en" as const,
    values: {
      en: value,
    },
  };
}
