import { catalogFixtureTransports, catalogProductionTransport } from "../catalog-fixture-transports";
import { sendCatalogProviderRequest } from "../provider-send-admission";
import { tcgplayerSharedFoilProductKey } from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { createHash } from "node:crypto";

import { t } from "../../../ui/localization/translator";
import { runCatalogIntegrationDryRun } from "../../governance/catalog-integration-engine";
import type { CatalogIntegrationDryRunResult } from "../../governance/catalog-integration-engine";
import { createCatalogProviderCredentialReadiness } from "../../governance/catalog-integration-credential-readiness";
import { defineCatalogIntegrationUnitKey } from "../../governance/integration-unit";
import type {
  ProviderAdapter,
  ProviderImportScope,
  ProviderOptionItem,
  ProviderOptionQueryInput,
  ProviderOptionQueryResult,
  ProviderPayloadEnvelope,
} from "../../provider-adapters/provider-adapter";

export const LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY = defineCatalogIntegrationUnitKey({
  providerKey: "lorcanajson",
  productDomain: "lorcana",
  productForm: "single-card",
  ingestionPurpose: "reference-data",
});

export const LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY = defineCatalogIntegrationUnitKey({
  providerKey: "lorcanajson",
  productDomain: "lorcana",
  productForm: "set",
  ingestionPurpose: "reference-data",
});

export const LORCANAJSON_PRODUCTION_PROFILE_VERSION = "2026.06.23";
export const LORCANAJSON_VALIDATION_PROFILE_VERSION = "lorcanajson-validation-2026.06.23";

export type LorcanajsonProviderPayload =
  | Readonly<{
      kind: "lorcana-card-reference";
      languageCode: "en";
      observationId: string;
      externalKey: string;
      sourceUrl: string;
      sourceUpdatedAt: string | null;
      sourcePayload: LorcanajsonCompactCardSourcePayload;
      catalogHashMaterial: LorcanajsonCatalogHashMaterial;
      mergeIdentity: LorcanajsonCardMergeIdentity;
      externalCatalogItemReferences: readonly LorcanajsonExternalCatalogItemReference[];
      externalProductReferences: readonly [];
      imageUrls: readonly string[];
      cardId: string;
      name: string;
      cardNumber: string;
      cardVariantKey: string | null;
      cardVariantLabel: string | null;
      setId: string;
      setCode: string;
      setName: string;
      rarity: string | null;
      cardType: string | null;
      inkColor: string | null;
      releaseDate: string | null;
      releaseYear: string | null;
      tcgplayerProductId: string | null;
    }>
  | Readonly<{
      kind: "lorcana-set-reference";
      languageCode: "en";
      observationId: string;
      externalKey: string;
      sourceUrl: string;
      sourceUpdatedAt: string | null;
      sourcePayload: LorcanajsonCompactSetSourcePayload;
      catalogHashMaterial: LorcanajsonCatalogHashMaterial;
      externalCatalogItemReferences: readonly [];
      setId: string;
      setCode: string;
      setName: string;
      name: string;
      releaseDate: string | null;
      releaseYear: string | null;
      cardCount: number | null;
    }>;

export type LorcanajsonProviderAdapterOptions = Readonly<{
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  now?: () => Date;
  profileVersion?: string;
  fetchTimeoutMs?: number;
}>;

type LorcanajsonMetadata = Readonly<{
  formatVersion?: string;
  generatedOn?: string;
  language?: string;
}>;

type LorcanajsonAllCardsResponse = Readonly<{
  metadata?: LorcanajsonMetadata;
  sets?: Readonly<Record<string, LorcanajsonSetData>>;
  cards?: readonly LorcanajsonCardData[];
}>;

type LorcanajsonSetResponse = Readonly<{
  metadata?: LorcanajsonMetadata;
  code?: string | number;
  name?: string;
  releaseDate?: string;
  cards?: readonly LorcanajsonCardData[];
}>;

type LorcanajsonSetData = Readonly<{
  id?: string | number;
  code?: string | number;
  name?: string;
  releaseDate?: string;
  prereleaseDate?: string;
  type?: string;
  number?: number | string;
  cardCount?: number | string;
  totalCards?: number | string;
}> &
  Readonly<Record<string, unknown>>;

type LorcanajsonCardData = Readonly<{
  id?: string;
  fullName?: string;
  simpleName?: string;
  name?: string;
  number?: string | number;
  setCode?: string | number;
  promoGrouping?: string;
  rarity?: string;
  type?: string;
  typeText?: string;
  color?: string;
  /** Every foil a card is printed in, "None" meaning the nonfoil; absent when LorcanaJSON does not know. */
  foilTypes?: readonly string[];
  images?: Readonly<{
    full?: string;
    thumbnail?: string;
    /** The foil's own picture, when it differs from the nonfoil's. */
    fullFoil?: string;
  }>;
  externalLinks?: Readonly<{
    tcgPlayerId?: string | number;
  }>;
}> &
  Readonly<Record<string, unknown>>;

type LorcanajsonCompactCardSourcePayload = Readonly<{
  provider: "lorcanajson";
  formatVersion: string | null;
  generatedOn: string | null;
  set: LorcanajsonCompactSetSourcePayload;
  card: Readonly<{
    id: string;
    name: string;
    cardNumber: string;
    rarity: string | null;
    cardType: string | null;
    inkColor: string | null;
    foilTypes: readonly string[] | null;
    tcgplayerProductId: string | null;
    imageUrls: readonly string[];
  }>;
}>;

type LorcanajsonCompactSetSourcePayload = Readonly<{
  provider: "lorcanajson";
  formatVersion: string | null;
  generatedOn: string | null;
  setId: string;
  setCode: string;
  setName: string;
  releaseDate: string | null;
  cardCount: number | null;
}>;

type LorcanajsonCatalogHashMaterial = Readonly<{
  provider: "lorcanajson";
  formatVersion: string | null;
  generatedOn: string | null;
  setId: string;
  setCode: string;
  setName: string;
  cardId?: string;
  cardNumber?: string;
  name?: string;
  rarity?: string | null;
  finish?: string | null;
  tcgplayerProductId?: string | null;
  releaseDate?: string | null;
  cardCount?: number | null;
}>;

type LorcanajsonCardMergeIdentity = Readonly<{
  tcg: "lorcana";
  productLineName: "Disney Lorcana";
  setName: string;
  printedProductName: string;
  collectorNumber: string;
  languageCode: "en";
  productForm: "single-card";
}>;

type LorcanajsonExternalCatalogItemReference = Readonly<{
  providerKey: "tcgplayer";
  externalKey: string;
}>;

type LorcanajsonUnitKey =
  | typeof LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY
  | typeof LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY;

const lorcanajsonProofFetchedAt = "2026-06-23T00:00:00.000Z";
const DEFAULT_LORCANAJSON_FETCH_TIMEOUT_MS = 30_000;
const LORCANAJSON_PROMO_GROUPING_ESTIMATE_REASON =
  "allCards.json is the only LorcanaJSON file that publishes a promo grouping's cards.";

export function createLorcanajsonProviderAdapter(
  options: LorcanajsonProviderAdapterOptions = {},
): ProviderAdapter<LorcanajsonProviderPayload> {
  return createLorcanajsonAdapter({ ...options, fetch: options.fetch && catalogProductionTransport(options.fetch) });
}

function createLorcanajsonAdapter(
  options: LorcanajsonProviderAdapterOptions = {},
): ProviderAdapter<LorcanajsonProviderPayload> {
  return {
    providerKey: "lorcanajson",
    capabilities: {
      supportsOptionQueries: true,
      supportsImportPlanning: true,
      supportsPayloadFetch: true,
    },
    async listIntegrationUnits() {
      const profileVersion = options.profileVersion ?? LORCANAJSON_PRODUCTION_PROFILE_VERSION;
      return [
        {
          unitKey: LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
          providerKey: "lorcanajson",
          productDomain: "lorcana",
          productForm: "single-card",
          ingestionPurpose: "reference-data",
          displayName: "LorcanaJSON Lorcana single-card reference data",
          profileVersion,
        },
        {
          unitKey: LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY,
          providerKey: "lorcanajson",
          productDomain: "lorcana",
          productForm: "set",
          ingestionPurpose: "reference-data",
          displayName: "LorcanaJSON Lorcana set reference data",
          profileVersion,
        },
      ];
    },
    async listOptions(input) {
      return listLorcanajsonOptions(input, options);
    },
    async planImport(scope) {
      assertLorcanajsonUnit(scope.unitKey);
      const setCode = requireString(
        scope.values.setCode ??
          scope.values.code ??
          scope.values.setId ??
          scope.values.expansionId ??
          scope.values.setName,
        "LorcanaJSON import planning requires setCode.",
      );
      const setFile = isLorcanajsonSetFileCode(setCode);
      const fetchStep = setFile
        ? "Fetch LorcanaJSON set file"
        : "Fetch LorcanaJSON allCards.json for the promo grouping";

      if (scope.unitKey === LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY) {
        return {
          unitKey: scope.unitKey,
          planKey: `lorcanajson:set:${normalizeSetCode(setCode)}`,
          scope: { unitKey: scope.unitKey, scopeKey: "set", values: { ...scope.values, setCode } },
          estimatedPayloads: 1,
          transportSteps: [
            fetchStep,
            "Attach set reference provenance",
            ...(setFile ? ["Use allCards.json only for option discovery"] : []),
          ],
          usageEstimate: {
            requestStrategy: "bulk-first",
            estimateState: "estimated",
            estimatedRequestCount: 1,
            estimateReason: setFile
              ? "One selected set file contains set metadata and card list."
              : LORCANAJSON_PROMO_GROUPING_ESTIMATE_REASON,
            pageSize: null,
            selectedFields: [],
            perRecordFallbackReason: null,
            usageCheckState: "not-supported",
            creditDiagnostic: null,
            degradedDiagnostic: null,
          },
        };
      }

      const cardId = stringValue(scope.values.cardId ?? scope.values.id);
      const cardName = stringValue(scope.values.cardName ?? scope.values.name);
      const cardNumber = stringValue(scope.values.cardNumber ?? scope.values.collectorNumber ?? scope.values.number);

      if (!cardId && !cardName && !cardNumber) {
        return {
          unitKey: scope.unitKey,
          planKey: `lorcanajson:cards:set:${normalizeSetCode(setCode)}`,
          scope: { unitKey: scope.unitKey, scopeKey: "set", values: { ...scope.values, setCode } },
          transportSteps: [
            fetchStep,
            "Select all card payloads from the selected set",
            "Attach card reference provenance",
          ],
          usageEstimate: {
            requestStrategy: "bulk-first",
            estimateState: "estimated",
            estimatedRequestCount: 1,
            estimateReason: setFile
              ? "One selected set file contains every card payload for the set."
              : LORCANAJSON_PROMO_GROUPING_ESTIMATE_REASON,
            pageSize: null,
            selectedFields: [],
            perRecordFallbackReason: null,
            usageCheckState: "not-supported",
            creditDiagnostic: null,
            degradedDiagnostic: null,
          },
        };
      }

      return {
        unitKey: scope.unitKey,
        planKey: `lorcanajson:card:${normalizeSetCode(setCode)}:${
          cardId ?? `${cardName ?? "card"}:${cardNumber ?? "any"}`
        }`,
        scope: {
          unitKey: scope.unitKey,
          scopeKey: "single-card",
          values: {
            ...scope.values,
            setCode,
            ...(cardId ? { cardId } : {}),
            ...(cardName ? { cardName } : {}),
            ...(cardNumber ? { cardNumber } : {}),
          },
        },
        estimatedPayloads: 1,
        transportSteps: [fetchStep, "Select requested card payload", "Attach card reference provenance"],
        usageEstimate: {
          requestStrategy: "bulk-first",
          estimateState: "estimated",
          estimatedRequestCount: 1,
          estimateReason: setFile
            ? "A selected-card import still uses the bulk set file instead of a per-card endpoint."
            : LORCANAJSON_PROMO_GROUPING_ESTIMATE_REASON,
          pageSize: null,
          selectedFields: [],
          perRecordFallbackReason: null,
          usageCheckState: "not-supported",
          creditDiagnostic: null,
          degradedDiagnostic: null,
        },
      };
    },
    async *fetchPayloads(plan, fetchOptions) {
      assertLorcanajsonUnit(plan.unitKey);
      const fetchedAt = (options.now ?? (() => new Date()))().toISOString();
      const setCode = requireString(plan.scope.values.setCode, "LorcanaJSON payload fetch requires setCode.");
      const { metadata, set, cards, sourceUrl } = await fetchLorcanajsonImportSource(setCode, options);

      if (plan.unitKey === LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY) {
        yield lorcanajsonEnvelope({
          unitKey: plan.unitKey,
          externalKey: `set:${set.setId}`,
          payload: createLorcanajsonSetPayload({ metadata, set, sourceUrl }),
          sourceUrl,
          sourceUpdatedAt: sourceUpdatedAt(metadata, set.releaseDate),
          fetchedAt,
        });
        await fetchOptions?.onProgress?.({
          phase: "fetching",
          completed: 1,
          total: 1,
          currentLabel: set.setName,
        });
        return;
      }

      const selectedCard = plan.scope.scopeKey === "set" ? null : findLorcanajsonCard(cards, plan.scope.values);
      if (plan.scope.scopeKey !== "set" && !selectedCard) {
        throw new Error(`LorcanaJSON set '${setCode}' did not include the requested card payload.`);
      }
      const importedCards = selectedCard ? [selectedCard] : cards;
      for (const [index, card] of importedCards.entries()) {
        for (const finish of lorcanajsonCardFinishes(card.foilTypes)) {
          const payload = createLorcanajsonCardPayload({ metadata, set, card, finish, sourceUrl });
          yield lorcanajsonEnvelope({
            unitKey: plan.unitKey,
            externalKey: payload.externalKey,
            payload,
            sourceUrl,
            sourceUpdatedAt: sourceUpdatedAt(metadata, set.releaseDate),
            fetchedAt,
          });
        }
        await fetchOptions?.onProgress?.({
          phase: "fetching",
          completed: index + 1,
          total: importedCards.length,
          currentLabel: card.fullName ?? card.simpleName ?? card.name ?? null,
        });
      }
    },
    async getCredentialReadiness() {
      return lorcanajsonUnitKeys().map((unitKey) =>
        createCatalogProviderCredentialReadiness({
          providerKey: "lorcanajson",
          unitKey,
          requirement: "not-required",
          sourceKind: "none",
          state: "not-required",
          message: t("catalog.features.sourceObservations.api.providerAdapters.lorcanajson.credential.not.required"),
          evidence: { credentialRequirement: "not-required", publicJson: true },
        }),
      );
    },
    async getTransportDiagnostics() {
      return lorcanajsonUnitKeys().map((unitKey) => ({
        code: "lorcanajson-public-json-transport-configured",
        severity: "info",
        message: t(
          "catalog.features.sourceObservations.api.providerAdapters.lorcanajson.public.json.transport.configured",
        ),
        unitKey,
      }));
    },
  };
}

export function createLorcanajsonValidationProviderAdapter(): ProviderAdapter<LorcanajsonProviderPayload> {
  return createLorcanajsonAdapter({
    fetch: catalogFixtureTransports.lorcanajson,
    now: () => new Date(lorcanajsonProofFetchedAt),
    profileVersion: LORCANAJSON_VALIDATION_PROFILE_VERSION,
  });
}

export async function runLorcanajsonCardReferenceValidationDryRun(
  adapter: ProviderAdapter<LorcanajsonProviderPayload> = createLorcanajsonValidationProviderAdapter(),
): Promise<CatalogIntegrationDryRunResult> {
  const plan = await adapter.planImport({
    unitKey: LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
    scopeKey: "single-card",
    values: { setCode: "1", cardName: "Elsa - Snow Queen", cardNumber: "41" },
  });
  const payloads: ProviderPayloadEnvelope<LorcanajsonProviderPayload>[] = [];

  for await (const payload of adapter.fetchPayloads(plan)) {
    payloads.push(payload);
  }

  return runCatalogIntegrationDryRun({
    unitKey: LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
    profileVersion: LORCANAJSON_VALIDATION_PROFILE_VERSION,
    payloads,
    normalize: (envelope) => {
      if (envelope.payload.kind !== "lorcana-card-reference") {
        throw new Error("LorcanaJSON card dry run received a non-card payload.");
      }

      return {
        unitKey: envelope.unitKey,
        providerKey: envelope.providerKey,
        externalKey: envelope.externalKey,
        profileVersion: LORCANAJSON_VALIDATION_PROFILE_VERSION,
        normalizedFacts: {
          name: envelope.payload.name,
          cardNumber: envelope.payload.cardNumber,
          setCode: envelope.payload.setCode,
          setName: envelope.payload.setName,
          rarity: envelope.payload.rarity ?? "",
          cardType: envelope.payload.cardType ?? "",
          inkColor: envelope.payload.inkColor ?? "",
          tcgplayerProductId: envelope.payload.tcgplayerProductId ?? "",
        },
        sourceUrl: envelope.provenance.sourceUrl,
        sourceUpdatedAt: envelope.provenance.sourceUpdatedAt,
        sourceHash: envelope.provenance.contentHash,
      };
    },
  });
}

export async function runLorcanajsonSetReferenceValidationDryRun(
  adapter: ProviderAdapter<LorcanajsonProviderPayload> = createLorcanajsonValidationProviderAdapter(),
): Promise<CatalogIntegrationDryRunResult> {
  const plan = await adapter.planImport({
    unitKey: LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY,
    scopeKey: "set",
    values: { setCode: "1" },
  });
  const payloads: ProviderPayloadEnvelope<LorcanajsonProviderPayload>[] = [];

  for await (const payload of adapter.fetchPayloads(plan)) {
    payloads.push(payload);
  }

  return runCatalogIntegrationDryRun({
    unitKey: LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY,
    profileVersion: LORCANAJSON_VALIDATION_PROFILE_VERSION,
    payloads,
    normalize: (envelope) => {
      if (envelope.payload.kind !== "lorcana-set-reference") {
        throw new Error("LorcanaJSON set dry run received a non-set payload.");
      }

      return {
        unitKey: envelope.unitKey,
        providerKey: envelope.providerKey,
        externalKey: envelope.externalKey,
        profileVersion: LORCANAJSON_VALIDATION_PROFILE_VERSION,
        normalizedFacts: {
          name: envelope.payload.name,
          setCode: envelope.payload.setCode,
          setName: envelope.payload.setName,
          releaseDate: envelope.payload.releaseDate ?? "",
          cardCount: String(envelope.payload.cardCount ?? ""),
        },
        sourceUrl: envelope.provenance.sourceUrl,
        sourceUpdatedAt: envelope.provenance.sourceUpdatedAt,
        sourceHash: envelope.provenance.contentHash,
      };
    },
  });
}

async function listLorcanajsonOptions(
  input: ProviderOptionQueryInput,
  options: LorcanajsonProviderAdapterOptions,
): Promise<ProviderOptionQueryResult> {
  assertLorcanajsonUnit(input.unitKey);
  const optionKind = input.optionKind.trim().toLowerCase();

  if (optionKind === "sets" || optionKind === "set") {
    const response = await fetchLorcanajsonAllCards(options);
    const cardsBySetCode = countCardsBySetCode(response.cards ?? []);
    const setOptions = Object.entries(response.sets ?? {}).map(([setKey, set]) =>
      setOptionFromAllCardsEntry(setKey, set, response.metadata, cardsBySetCode),
    );
    return {
      items: [...setOptions, ...promoGroupingOptions(response, lorcanajsonSetCodes(response.sets))].sort(
        (left, right) => left.label.localeCompare(right.label),
      ),
    };
  }

  if (optionKind === "cards" || optionKind === "card") {
    const setCode = requireString(
      input.parentValues?.setCode ?? input.parentValues?.parentValue,
      "LorcanaJSON card option queries require a setCode parent value.",
    );
    const response = await fetchLorcanajsonSet(setCode, options);
    const set = normalizeSetFromSetResponse(response, setCode);
    return {
      items: (response.cards ?? []).map((card) => {
        const payload = createLorcanajsonCardPayload({
          metadata: response.metadata,
          set,
          card,
          finish: lorcanajsonCardFinishes(card.foilTypes)[0]!,
          sourceUrl: lorcanajsonSetUrl(setCode, options),
        });
        return {
          value: payload.cardId,
          label: t("catalog.features.sourceObservations.api.providerAdapters.card.option.label", {
            name: payload.name,
            cardNumber: payload.cardNumber,
          }),
          parentValue: payload.setCode,
          metadata: optionalMetadata({
            cardId: payload.cardId,
            setCode: payload.setCode,
            setName: payload.setName,
            cardNumber: payload.cardNumber,
            rarity: payload.rarity,
            cardType: payload.cardType,
            inkColor: payload.inkColor,
            tcgplayerProductId: payload.tcgplayerProductId,
            imageUrl: payload.imageUrls[0] ?? null,
          }),
        };
      }),
    };
  }

  return { items: [] };
}

async function fetchLorcanajsonAllCards(
  options: LorcanajsonProviderAdapterOptions,
): Promise<LorcanajsonAllCardsResponse> {
  return fetchJson(lorcanajsonUrl("allCards.json", options), options);
}

async function fetchLorcanajsonSet(
  setCode: string,
  options: LorcanajsonProviderAdapterOptions,
): Promise<LorcanajsonSetResponse> {
  return fetchJson(lorcanajsonSetUrl(setCode, options), options);
}

type LorcanajsonImportSource = Readonly<{
  metadata: LorcanajsonMetadata | undefined;
  set: NormalizedLorcanajsonSet;
  cards: readonly LorcanajsonCardData[];
  sourceUrl: string;
}>;

// A set imports from its set file without the promo cards printed in it; a promo
// grouping has no set file, so it imports from allCards.json under its own code.
async function fetchLorcanajsonImportSource(
  setCode: string,
  options: LorcanajsonProviderAdapterOptions,
): Promise<LorcanajsonImportSource> {
  if (isLorcanajsonSetFileCode(setCode)) {
    const response = await fetchLorcanajsonSet(setCode, options);
    return {
      metadata: response.metadata,
      set: normalizeSetFromSetResponse(response, setCode),
      cards: (response.cards ?? []).filter((card) => !promoGroupingCode(card)),
      sourceUrl: lorcanajsonSetUrl(setCode, options),
    };
  }

  const promoGrouping = normalizeSetCode(setCode);
  const response = await fetchLorcanajsonAllCards(options);
  assertLorcanajsonPromoGroupingCode(promoGrouping, lorcanajsonSetCodes(response.sets));
  const cards = (response.cards ?? []).filter((card) => promoGroupingCode(card) === promoGrouping);
  if (cards.length === 0) {
    throw new Error(`LorcanaJSON allCards.json did not include promo grouping '${promoGrouping}'.`);
  }
  return {
    metadata: response.metadata,
    set: {
      setId: promoGrouping,
      setCode: promoGrouping,
      setName: promoGrouping,
      releaseDate: null,
      cardCount: cards.length,
    },
    cards,
    sourceUrl: lorcanajsonUrl("allCards.json", options),
  };
}

async function fetchJson<T>(url: string, options: LorcanajsonProviderAdapterOptions): Promise<T> {
  const timeoutMs = options.fetchTimeoutMs ?? DEFAULT_LORCANAJSON_FETCH_TIMEOUT_MS;
  const abortController = timeoutMs > 0 ? new AbortController() : null;
  const timeout =
    abortController && timeoutMs > 0
      ? setTimeout(() => {
          abortController.abort();
        }, timeoutMs)
      : null;

  try {
    const response = await sendCatalogProviderRequest(
      "lorcanajson",
      options.fetch ?? globalThis.fetch,
      url,
      abortController ? { signal: abortController.signal } : undefined,
    );
    if (!response.ok) {
      throw new Error(`LorcanaJSON request failed with HTTP ${response.status}.`);
    }
    return (await response.json()) as T;
  } catch (error) {
    if (abortController?.signal.aborted) {
      throw new Error("LorcanaJSON request timed out before the provider returned a response.");
    }
    throw error;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

type LorcanajsonCardFinish = Readonly<{ key: "foil" | null; variant: "Nonfoil" | "Foil" | null }>;

/**
 * The finishes a card is recorded in, each its own Catalog Item. Only the foil of a card also printed
 * nonfoil gets a key: every other card keeps the record it had before finishes were told apart, and
 * is only named for its finish. Several foil types on one card count as one foil.
 */
function lorcanajsonCardFinishes(foilTypes: readonly string[] | undefined): readonly LorcanajsonCardFinish[] {
  const nonfoil = foilTypes?.includes("None");
  const foil = foilTypes?.some((type) => type !== "None");
  if (nonfoil && foil) {
    return [
      { key: null, variant: "Nonfoil" },
      { key: "foil", variant: "Foil" },
    ];
  }
  return [{ key: null, variant: nonfoil ? "Nonfoil" : foil ? "Foil" : null }];
}

function createLorcanajsonCardPayload(input: {
  metadata: LorcanajsonMetadata | undefined;
  set: NormalizedLorcanajsonSet;
  card: LorcanajsonCardData;
  finish: LorcanajsonCardFinish;
  sourceUrl: string;
}): Extract<LorcanajsonProviderPayload, { kind: "lorcana-card-reference" }> {
  const cardId = requireString(input.card.id, "LorcanaJSON card payload did not include id.");
  const name = requireString(
    input.card.fullName ?? input.card.simpleName ?? input.card.name,
    "LorcanaJSON card payload did not include a name.",
  );
  const cardNumber = requireString(input.card.number, "LorcanaJSON card payload did not include a number.");
  const imageUrls = imageUrlsFromCard(input.card, input.finish);
  const tcgplayerProductId = stringValue(input.card.externalLinks?.tcgPlayerId);
  const releaseYear = yearFromDate(input.set.releaseDate);
  const externalCatalogItemReferences = tcgplayerProductId
    ? [
        {
          providerKey: "tcgplayer" as const,
          // TCGplayer lists a card's nonfoil and foil under one product.
          externalKey: input.finish.key
            ? tcgplayerSharedFoilProductKey(tcgplayerProductId)
            : `product:${tcgplayerProductId}`,
        },
      ]
    : [];
  const sourcePayload: LorcanajsonCompactCardSourcePayload = {
    provider: "lorcanajson",
    formatVersion: input.metadata?.formatVersion ?? null,
    generatedOn: input.metadata?.generatedOn ?? null,
    set: compactSetSourcePayload(input.metadata, input.set),
    card: {
      id: cardId,
      name,
      cardNumber,
      rarity: stringValue(input.card.rarity),
      cardType: stringValue(input.card.typeText ?? input.card.type),
      inkColor: stringValue(input.card.color),
      foilTypes: input.card.foilTypes ?? null,
      tcgplayerProductId,
      imageUrls,
    },
  };
  const catalogHashMaterial = {
    provider: "lorcanajson" as const,
    formatVersion: input.metadata?.formatVersion ?? null,
    generatedOn: input.metadata?.generatedOn ?? null,
    setId: input.set.setId,
    setCode: input.set.setCode,
    setName: input.set.setName,
    cardId,
    cardNumber,
    name,
    rarity: stringValue(input.card.rarity),
    // Also the nonfoil's, so importing a card again records the finish an earlier import did not.
    finish: input.finish.variant,
    tcgplayerProductId,
  };

  return {
    kind: "lorcana-card-reference",
    languageCode: "en",
    observationId: `lorcanajson_card_en_${cardId}${input.finish.key ? `_${input.finish.key}` : ""}`,
    externalKey: `card:${cardId}${input.finish.key ? `:${input.finish.key}` : ""}`,
    sourceUrl: input.sourceUrl,
    sourceUpdatedAt: sourceUpdatedAt(input.metadata, input.set.releaseDate),
    sourcePayload,
    catalogHashMaterial,
    mergeIdentity: {
      tcg: "lorcana",
      productLineName: "Disney Lorcana",
      setName: input.set.setName,
      printedProductName: name,
      collectorNumber: cardNumber,
      languageCode: "en",
      productForm: "single-card",
    },
    externalCatalogItemReferences,
    externalProductReferences: [],
    imageUrls,
    cardId,
    name,
    cardNumber,
    cardVariantKey: input.finish.key,
    cardVariantLabel: input.finish.variant,
    setId: input.set.setId,
    setCode: input.set.setCode,
    setName: input.set.setName,
    rarity: stringValue(input.card.rarity),
    cardType: stringValue(input.card.typeText ?? input.card.type),
    inkColor: stringValue(input.card.color),
    releaseDate: input.set.releaseDate,
    releaseYear,
    tcgplayerProductId,
  };
}

function createLorcanajsonSetPayload(input: {
  metadata: LorcanajsonMetadata | undefined;
  set: NormalizedLorcanajsonSet;
  sourceUrl: string;
}): Extract<LorcanajsonProviderPayload, { kind: "lorcana-set-reference" }> {
  const sourcePayload = compactSetSourcePayload(input.metadata, input.set);
  const catalogHashMaterial = {
    provider: "lorcanajson" as const,
    formatVersion: input.metadata?.formatVersion ?? null,
    generatedOn: input.metadata?.generatedOn ?? null,
    setId: input.set.setId,
    setCode: input.set.setCode,
    setName: input.set.setName,
    releaseDate: input.set.releaseDate,
    cardCount: input.set.cardCount,
  };

  return {
    kind: "lorcana-set-reference",
    languageCode: "en",
    observationId: `lorcanajson_set_en_${input.set.setId}`,
    externalKey: `set:${input.set.setId}`,
    sourceUrl: input.sourceUrl,
    sourceUpdatedAt: sourceUpdatedAt(input.metadata, input.set.releaseDate),
    sourcePayload,
    catalogHashMaterial,
    externalCatalogItemReferences: [],
    setId: input.set.setId,
    setCode: input.set.setCode,
    setName: input.set.setName,
    name: input.set.setName,
    releaseDate: input.set.releaseDate,
    releaseYear: yearFromDate(input.set.releaseDate),
    cardCount: input.set.cardCount,
  };
}

type NormalizedLorcanajsonSet = Readonly<{
  setId: string;
  setCode: string;
  setName: string;
  releaseDate: string | null;
  cardCount: number | null;
}>;

function normalizeSetFromSetResponse(
  response: LorcanajsonSetResponse,
  fallbackSetCode: string,
): NormalizedLorcanajsonSet {
  const setCode = normalizeSetCode(stringValue(response.code) ?? fallbackSetCode);
  const setName = requireString(response.name, "LorcanaJSON set payload did not include a name.");
  return {
    setId: setCode,
    setCode,
    setName,
    releaseDate: stringValue(response.releaseDate),
    cardCount: response.cards?.length ?? null,
  };
}

function setOptionFromAllCardsEntry(
  setKey: string,
  set: LorcanajsonSetData,
  metadata: LorcanajsonMetadata | undefined,
  cardsBySetCode: ReadonlyMap<string, number>,
): ProviderOptionItem {
  const setCode = lorcanajsonSetCode(setKey, set);
  const cardCount = numberValue(set.cardCount ?? set.totalCards) ?? cardsBySetCode.get(setCode) ?? null;
  return {
    value: setCode,
    label: stringValue(set.name) ?? setCode,
    metadata: optionalMetadata({
      setId: stringValue(set.id ?? setCode) ?? setCode,
      setCode,
      releaseDate: stringValue(set.releaseDate),
      prereleaseDate: stringValue(set.prereleaseDate),
      type: stringValue(set.type),
      setNumber: stringValue(set.number),
      cardCount: cardCount === null ? null : String(cardCount),
      formatVersion: metadata?.formatVersion ?? null,
      generatedOn: metadata?.generatedOn ?? null,
    }),
  };
}

// LorcanaJSON names no promo grouping, so a grouping option's value and label are its code.
function promoGroupingOptions(
  response: LorcanajsonAllCardsResponse,
  setCodes: ReadonlySet<string>,
): ProviderOptionItem[] {
  const cardCounts = new Map<string, number>();
  for (const card of response.cards ?? []) {
    const promoGrouping = promoGroupingCode(card);
    if (promoGrouping) {
      cardCounts.set(promoGrouping, (cardCounts.get(promoGrouping) ?? 0) + 1);
    }
  }
  return [...cardCounts.keys()].sort().map((promoGrouping) => {
    assertLorcanajsonPromoGroupingCode(promoGrouping, setCodes);
    return {
      value: promoGrouping,
      label: promoGrouping,
      metadata: optionalMetadata({
        setId: promoGrouping,
        setCode: promoGrouping,
        promoGrouping,
        cardCount: String(cardCounts.get(promoGrouping)),
        formatVersion: response.metadata?.formatVersion ?? null,
        generatedOn: response.metadata?.generatedOn ?? null,
      }),
    };
  });
}

function assertLorcanajsonPromoGroupingCode(promoGrouping: string, setCodes: ReadonlySet<string>): void {
  if (setCodes.has(promoGrouping)) {
    throw new Error(`LorcanaJSON promo grouping '${promoGrouping}' collides with a set code.`);
  }
  if (isLorcanajsonSetFileCode(promoGrouping)) {
    throw new Error(`LorcanaJSON promo grouping '${promoGrouping}' has the form of a set code.`);
  }
}

// LorcanaJSON publishes a set file only for numbered sets and Q-numbered quest sets;
// any other coordinate is a promo grouping published only in allCards.json.
function isLorcanajsonSetFileCode(setCode: string): boolean {
  return /^Q?\d+$/.test(normalizeSetCode(setCode));
}

function lorcanajsonSetCodes(sets: LorcanajsonAllCardsResponse["sets"]): ReadonlySet<string> {
  return new Set(Object.entries(sets ?? {}).map(([setKey, set]) => lorcanajsonSetCode(setKey, set)));
}

function lorcanajsonSetCode(setKey: string, set: LorcanajsonSetData): string {
  return normalizeSetCode(stringValue(set.code ?? setKey) ?? setKey);
}

function promoGroupingCode(card: LorcanajsonCardData): string | null {
  const promoGrouping = stringValue(card.promoGrouping);
  return promoGrouping ? normalizeSetCode(promoGrouping) : null;
}

function compactSetSourcePayload(
  metadata: LorcanajsonMetadata | undefined,
  set: NormalizedLorcanajsonSet,
): LorcanajsonCompactSetSourcePayload {
  return {
    provider: "lorcanajson",
    formatVersion: metadata?.formatVersion ?? null,
    generatedOn: metadata?.generatedOn ?? null,
    setId: set.setId,
    setCode: set.setCode,
    setName: set.setName,
    releaseDate: set.releaseDate,
    cardCount: set.cardCount,
  };
}

function findLorcanajsonCard(
  cards: readonly LorcanajsonCardData[],
  values: Readonly<Record<string, string>>,
): LorcanajsonCardData | null {
  const cardId = stringValue(values.cardId ?? values.id);
  const cardName = stringValue(values.cardName ?? values.name);
  const cardNumber = stringValue(values.cardNumber ?? values.collectorNumber ?? values.number);

  return (
    cards.find((card) => cardId && stringValue(card.id) === cardId) ??
    cards.find(
      (card) =>
        cardName &&
        normalizeLabel(card.fullName ?? card.simpleName ?? card.name) === normalizeLabel(cardName) &&
        (!cardNumber || normalizeLabel(card.number) === normalizeLabel(cardNumber)),
    ) ??
    cards.find((card) => cardNumber && normalizeLabel(card.number) === normalizeLabel(cardNumber)) ??
    null
  );
}

function countCardsBySetCode(cards: readonly LorcanajsonCardData[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const card of cards) {
    const setCode = normalizeSetCode(stringValue(card.setCode) ?? "");
    if (!setCode) {
      continue;
    }
    counts.set(setCode, (counts.get(setCode) ?? 0) + 1);
  }
  return counts;
}

function lorcanajsonEnvelope(input: {
  unitKey: LorcanajsonUnitKey;
  externalKey: string;
  payload: LorcanajsonProviderPayload;
  sourceUrl: string;
  sourceUpdatedAt?: string | null;
  fetchedAt: string;
}): ProviderPayloadEnvelope<LorcanajsonProviderPayload> {
  return {
    unitKey: input.unitKey,
    providerKey: "lorcanajson",
    externalKey: input.externalKey,
    payload: input.payload,
    provenance: {
      sourceUrl: input.sourceUrl,
      sourceUpdatedAt: input.sourceUpdatedAt ?? undefined,
      fetchedAt: input.fetchedAt,
      contentHash: `sha256:${createHash("sha256").update(JSON.stringify(input.payload)).digest("hex")}`,
    },
  };
}

function lorcanajsonSetUrl(setCode: string, options: LorcanajsonProviderAdapterOptions): string {
  return lorcanajsonUrl(`sets/setdata.${normalizeSetCode(setCode)}.json`, options);
}

function lorcanajsonUrl(path: string, options: LorcanajsonProviderAdapterOptions): string {
  return `${(options.baseUrl ?? "https://lorcanajson.org/files/current/en").replace(/\/$/, "")}/${path}`;
}

function sourceUpdatedAt(metadata: LorcanajsonMetadata | undefined, releaseDate: string | null): string | null {
  return metadata?.generatedOn ?? releaseDate;
}

function imageUrlsFromCard(card: LorcanajsonCardData, finish: LorcanajsonCardFinish): readonly string[] {
  const foilPicture = finish.variant === "Foil" ? stringValue(card.images?.fullFoil) : null;
  if (foilPicture) {
    return [foilPicture];
  }
  return [card.images?.full, card.images?.thumbnail].flatMap((value) => {
    const normalized = stringValue(value);
    return normalized ? [normalized] : [];
  });
}

function yearFromDate(date: string | null): string | null {
  return date && /^\d{4}/.test(date) ? date.slice(0, 4) : null;
}

function assertLorcanajsonUnit(unitKey: string): asserts unitKey is LorcanajsonUnitKey {
  if (
    unitKey !== LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY &&
    unitKey !== LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY
  ) {
    throw new Error(`LorcanaJSON adapter does not support Catalog integration unit '${unitKey}'.`);
  }
}

function lorcanajsonUnitKeys(): readonly [
  typeof LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
  typeof LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY,
] {
  return [LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, LORCANAJSON_LORCANA_SET_REFERENCE_DATA_UNIT_KEY];
}

function optionalMetadata(values: Readonly<Record<string, string | null>>): ProviderOptionItem["metadata"] {
  const entries = Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1]));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function requireString(value: unknown, message: string): string {
  const normalized = stringValue(value);
  if (!normalized) {
    throw new Error(message);
  }
  return normalized;
}

function stringValue(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const normalized = String(value).trim();
    return normalized.length > 0 ? normalized : null;
  }

  return null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  const normalized = stringValue(value);
  if (!normalized) {
    return null;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeSetCode(value: string): string {
  return value.trim().toUpperCase();
}

function normalizeLabel(value: unknown): string {
  return stringValue(value)?.toLowerCase() ?? "";
}
