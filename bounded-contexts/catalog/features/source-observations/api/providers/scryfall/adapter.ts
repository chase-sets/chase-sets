import {
  catalogFixtureTransports,
  catalogProductionTransport,
  isCatalogFixtureTransport,
} from "../catalog-fixture-transports";
import { magicCardFinishes, type MagicCardFinish } from "../magic-finishes";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { t } from "../../../ui/localization/translator";
import { runCatalogIntegrationDryRun } from "../../governance/catalog-integration-engine";
import type { CatalogIntegrationDryRunResult } from "../../governance/catalog-integration-engine";
import { createCatalogProviderCredentialReadiness } from "../../governance/catalog-integration-credential-readiness";
import { defineCatalogIntegrationUnitKey } from "../../governance/integration-unit";
import type {
  ProviderAdapter,
  ProviderImportPlan,
  ProviderOptionItem,
  ProviderOptionQueryInput,
  ProviderOptionQueryResult,
  ProviderPayloadEnvelope,
} from "../../provider-adapters/provider-adapter";
import {
  championshipDeck,
  championshipDeckOfCard,
  championshipDecksOf,
  setCodeRefusal,
  wholeChampionshipRefusal,
} from "./championship-decks";

export const SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY = defineCatalogIntegrationUnitKey({
  providerKey: "scryfall",
  productDomain: "mtg",
  productForm: "single-card",
  ingestionPurpose: "reference-data",
});

export const SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY = defineCatalogIntegrationUnitKey({
  providerKey: "scryfall",
  productDomain: "mtg",
  productForm: "single-card",
  ingestionPurpose: "image-evidence",
});

export const SCRYFALL_PRODUCTION_PROFILE_VERSION = "2026.06.19";
export const SCRYFALL_VALIDATION_PROFILE_VERSION = "scryfall-validation-2026.06.08";

const transientTransportCodes = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const diagnosticTransportCodes = new Set([
  ...transientTransportCodes,
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ENOTFOUND",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UND_ERR_BODY_TIMEOUT",
]);
const retryDelayMs = 100;

type ScryfallFinish = MagicCardFinish &
  Readonly<{
    /** The TCGplayer printing that tells this finish apart when another finish shares its product. */
    tcgplayerPrinting?: "foil";
  }>;

export type ScryfallProviderPayload =
  | Readonly<{
      kind: "single-card";
      /** Carries the finish's own TCGplayer product id, when it has one. */
      card: ScryfallCard;
      /** The foil finish this print is; absent for the nonfoil. */
      finish?: ScryfallFinish;
    }>
  | Readonly<{
      kind: "image-evidence";
      finish?: ScryfallFinish;
      card: ScryfallCard;
      imageUris: Readonly<Record<string, string>>;
    }>;

export type ScryfallProviderAdapterOptions = Readonly<{
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  now?: () => Date;
  userAgent?: string;
  profileVersion?: string;
}>;

type ScryfallListResponse<T> = Readonly<{
  object?: "list";
  has_more?: boolean;
  next_page?: string;
  data?: readonly T[];
}>;

type ScryfallBulkData = Readonly<{
  type?: string;
  name?: string;
  updated_at?: string;
  download_uri?: string;
  content_type?: string;
  content_encoding?: string;
}>;

type ScryfallSet = Readonly<{
  id?: string;
  code?: string;
  name?: string;
  set_type?: string;
  released_at?: string;
  card_count?: number;
  digital?: boolean;
}>;

type ScryfallCard = Readonly<{
  id?: string;
  oracle_id?: string;
  /** Always English. */
  name?: string;
  printed_name?: string;
  /** Ours: the printed name when it is not text a collector can read. */
  unreadable_printed_name?: string;
  lang?: string;
  released_at?: string;
  uri?: string;
  scryfall_uri?: string;
  layout?: string;
  image_status?: string;
  image_uris?: Readonly<Record<string, string>>;
  card_faces?: readonly Readonly<{ image_uris?: Readonly<Record<string, string>> }>[];
  mana_cost?: string;
  type_line?: string;
  oracle_text?: string;
  set?: string;
  set_id?: string;
  set_name?: string;
  collector_number?: string;
  rarity?: string;
  artist?: string;
  finishes?: readonly string[];
  tcgplayer_id?: string | number;
  tcgplayer_etched_id?: string | number;
  prices?: Readonly<Record<string, string | null>>;
}>;

export function createScryfallProviderAdapter(
  options: ScryfallProviderAdapterOptions = {},
): ProviderAdapter<ScryfallProviderPayload> {
  return createScryfallAdapter({ ...options, fetch: options.fetch && catalogProductionTransport(options.fetch) });
}

function createScryfallAdapter(options: ScryfallProviderAdapterOptions = {}): ProviderAdapter<ScryfallProviderPayload> {
  return {
    providerKey: "scryfall",
    capabilities: {
      supportsOptionQueries: true,
      supportsImportPlanning: true,
      supportsPayloadFetch: true,
    },
    async listIntegrationUnits() {
      const profileVersion = options.profileVersion ?? SCRYFALL_PRODUCTION_PROFILE_VERSION;
      return [
        {
          unitKey: SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
          providerKey: "scryfall",
          productDomain: "mtg",
          productForm: "single-card",
          ingestionPurpose: "reference-data",
          displayName: "Scryfall MTG single-card reference data",
          profileVersion,
        },
        {
          unitKey: SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY,
          providerKey: "scryfall",
          productDomain: "mtg",
          productForm: "single-card",
          ingestionPurpose: "image-evidence",
          displayName: "Scryfall MTG image evidence",
          profileVersion,
        },
      ];
    },
    async listOptions(input) {
      return listScryfallOptions(input, options);
    },
    async planImport(scope) {
      assertScryfallUnit(scope.unitKey);
      const cardId = stringValue(scope.values.cardId ?? scope.values.id);
      const exactName = stringValue(scope.values.exactName ?? scope.values.cardName ?? scope.values.name);
      // Discovery keeps Scryfall's set-name option value, a set code, as the mapping's set name.
      const setCode = stringValue(
        scope.values.setCode ??
          scope.values.setId ??
          scope.values.code ??
          (cardId || exactName ? undefined : scope.values.setName),
      );

      if (setCode) {
        refuseFor(setCodeRefusal(setCode));
        return {
          unitKey: scope.unitKey,
          planKey: `scryfall:${scope.unitKey === SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY ? "image" : "card"}:set:${setCode.toLowerCase()}`,
          scope: {
            unitKey: scope.unitKey,
            scopeKey: "set",
            values: { ...scope.values, setCode },
          },
          transportSteps: ["Search Scryfall prints by set", "Attach Scryfall card provenance"],
        };
      }

      if (!cardId && !exactName) {
        throw new Error("Scryfall import planning requires setCode, cardId, or exactName.");
      }

      return {
        unitKey: scope.unitKey,
        planKey: `scryfall:${scope.unitKey === SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY ? "image" : "card"}:${
          cardId ?? exactName
        }`,
        scope: {
          unitKey: scope.unitKey,
          scopeKey: scope.unitKey === SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY ? "image-evidence" : "single-card",
          values: { ...scope.values, ...(cardId ? { cardId } : {}), ...(exactName ? { exactName } : {}) },
        },
        estimatedPayloads: 1,
        transportSteps: ["Query Scryfall card endpoint", "Attach Scryfall card provenance"],
      };
    },
    async *fetchPayloads(plan, fetchOptions) {
      assertScryfallUnit(plan.unitKey);
      const fetchedAt = (options.now ?? (() => new Date()))().toISOString();
      const cards =
        plan.scope.scopeKey === "set"
          ? await fetchScryfallSetCards(
              requireString(plan.scope.values.setCode, "Scryfall set import requires setCode."),
              options,
            )
          : [requireDeckCard(await fetchScryfallCard(plan.scope.values, options))];

      for (const [index, rawCard] of cards.entries()) {
        const card = sanitizeScryfallCard(rawCard);
        const cardId = requireString(card.id, "Scryfall card payload is missing id.");
        for (const print of scryfallFinishPrints(card)) {
          const printKey = `${cardId}${print.finish ? `:${print.finish.key}` : ""}`;
          yield scryfallEnvelope({
            unitKey: plan.unitKey,
            ...(plan.unitKey === SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY
              ? {
                  externalKey: `image:${printKey}`,
                  payload: { kind: "image-evidence", ...print, imageUris: card.image_uris ?? {} },
                }
              : { externalKey: `card:${printKey}`, payload: { kind: "single-card", ...print } }),
            sourceUrl: card.uri ?? scryfallCardUrl(cardId, options),
            sourceUpdatedAt: card.released_at,
            fetchedAt,
          });
        }
        await fetchOptions?.onProgress?.({
          phase: "fetching",
          completed: index + 1,
          total: cards.length,
          currentLabel: card.name ?? cardId,
        });
      }
    },
    async getCredentialReadiness() {
      return [
        createCatalogProviderCredentialReadiness({
          providerKey: "scryfall",
          unitKey: SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
          requirement: "not-required",
          sourceKind: "none",
          state: "not-required",
          message: t("catalog.features.sourceObservations.api.providerAdapters.scryfall.credential.not.required"),
          evidence: { credentialRequirement: "not-required", publicApi: true },
        }),
        createCatalogProviderCredentialReadiness({
          providerKey: "scryfall",
          unitKey: SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY,
          requirement: "not-required",
          sourceKind: "none",
          state: "not-required",
          message: t("catalog.features.sourceObservations.api.providerAdapters.scryfall.credential.not.required"),
          evidence: { credentialRequirement: "not-required", publicApi: true },
        }),
      ];
    },
    async getTransportDiagnostics() {
      return [
        {
          code: "scryfall-public-api-transport-configured",
          severity: "info",
          message: t(
            "catalog.features.sourceObservations.api.providerAdapters.scryfall.public.api.transport.configured",
          ),
          unitKey: SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
        },
        {
          code: "scryfall-public-api-transport-configured",
          severity: "info",
          message: t(
            "catalog.features.sourceObservations.api.providerAdapters.scryfall.public.api.transport.configured",
          ),
          unitKey: SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY,
        },
      ];
    },
  };
}

export function createScryfallValidationProviderAdapter(): ProviderAdapter<ScryfallProviderPayload> {
  return createScryfallAdapter({
    fetch: catalogFixtureTransports.scryfall,
    now: () => new Date("2026-06-08T00:00:00.000Z"),
    profileVersion: SCRYFALL_VALIDATION_PROFILE_VERSION,
  });
}

export async function runScryfallSourceObservationValidationDryRun(
  adapter: ProviderAdapter<ScryfallProviderPayload> = createScryfallValidationProviderAdapter(),
): Promise<CatalogIntegrationDryRunResult> {
  const plan = await adapter.planImport({
    unitKey: SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
    scopeKey: "single-card",
    values: { cardId: "0000579f-7b35-4ed3-b44c-db2a538066fe" },
  });
  const payloads: ProviderPayloadEnvelope<ScryfallProviderPayload>[] = [];

  for await (const payload of adapter.fetchPayloads(plan)) {
    payloads.push(payload);
  }

  return runCatalogIntegrationDryRun({
    unitKey: SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
    profileVersion: SCRYFALL_VALIDATION_PROFILE_VERSION,
    payloads,
    normalize: (envelope) => {
      if (envelope.payload.kind !== "single-card") {
        throw new Error("Scryfall single-card dry run received a non-card payload.");
      }

      return {
        unitKey: envelope.unitKey,
        providerKey: envelope.providerKey,
        externalKey: envelope.externalKey,
        profileVersion: SCRYFALL_VALIDATION_PROFILE_VERSION,
        normalizedFacts: {
          name: stringValue(envelope.payload.card.name) ?? "",
          cardNumber: stringValue(envelope.payload.card.collector_number) ?? "",
          setCode: stringValue(envelope.payload.card.set) ?? "",
          setName: stringValue(envelope.payload.card.set_name) ?? "",
          rarity: stringValue(envelope.payload.card.rarity) ?? "",
          layout: stringValue(envelope.payload.card.layout) ?? "",
          oracleId: stringValue(envelope.payload.card.oracle_id) ?? "",
          imageStatus: stringValue(envelope.payload.card.image_status) ?? "",
        },
        sourceUrl: envelope.provenance.sourceUrl,
        sourceUpdatedAt: envelope.provenance.sourceUpdatedAt,
        sourceHash: envelope.provenance.contentHash,
      };
    },
  });
}

export async function runScryfallImageEvidenceValidationDryRun(
  adapter: ProviderAdapter<ScryfallProviderPayload> = createScryfallValidationProviderAdapter(),
): Promise<CatalogIntegrationDryRunResult> {
  const plan = await adapter.planImport({
    unitKey: SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY,
    scopeKey: "image-evidence",
    values: { cardId: "0000579f-7b35-4ed3-b44c-db2a538066fe" },
  });
  const payloads: ProviderPayloadEnvelope<ScryfallProviderPayload>[] = [];

  for await (const payload of adapter.fetchPayloads(plan)) {
    payloads.push(payload);
  }

  return runCatalogIntegrationDryRun({
    unitKey: SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY,
    profileVersion: SCRYFALL_VALIDATION_PROFILE_VERSION,
    payloads,
    normalize: (envelope) => {
      if (envelope.payload.kind !== "image-evidence") {
        throw new Error("Scryfall image-evidence dry run received a non-image payload.");
      }

      return {
        unitKey: envelope.unitKey,
        providerKey: envelope.providerKey,
        externalKey: envelope.externalKey,
        profileVersion: SCRYFALL_VALIDATION_PROFILE_VERSION,
        normalizedFacts: {
          name: stringValue(envelope.payload.card.name) ?? "",
          cardNumber: stringValue(envelope.payload.card.collector_number) ?? "",
          setCode: stringValue(envelope.payload.card.set) ?? "",
          imageStatus: stringValue(envelope.payload.card.image_status) ?? "",
          imageCount: String(Object.keys(envelope.payload.imageUris).length),
        },
        sourceUrl: envelope.provenance.sourceUrl,
        sourceUpdatedAt: envelope.provenance.sourceUpdatedAt,
        sourceHash: envelope.provenance.contentHash,
      };
    },
  });
}

async function listScryfallOptions(
  input: ProviderOptionQueryInput,
  options: ScryfallProviderAdapterOptions,
): Promise<ProviderOptionQueryResult> {
  assertScryfallUnit(input.unitKey);
  const optionKind = input.optionKind.trim().toLowerCase();

  if (optionKind === "cards" || optionKind === "card") {
    const setCode = stringValue(input.parentValues?.setCode ?? input.parentValues?.parentValue);
    const asked = stringValue(input.parentValues?.query ?? input.parentValues?.q);
    if (!asked && setCode) {
      refuseFor(setCodeRefusal(setCode));
      if (championshipDeck(setCode)) {
        return { items: (await fetchScryfallSetCards(setCode, options)).map(cardOptionItem) };
      }
    }
    const query = asked ?? (setCode ? `set:${setCode}` : null);
    if (!query) {
      throw new Error("Scryfall card option queries require a query or setCode parent value.");
    }
    const response = await fetchScryfallSearch(query, options);
    return {
      items: (response.data ?? []).flatMap((card) => championshipCard(card) ?? []).map(cardOptionItem),
      nextCursor: response.next_page,
    };
  }

  if (optionKind === "sets" || optionKind === "set") {
    const response = await fetchScryfallSets(options);
    return {
      items: (response.data ?? []).flatMap((set) => {
        const decks = championshipDecksOf(set.code);
        return decks.length > 0
          ? decks.map(({ code, name }) => setOptionItem({ ...set, id: code, code, name, card_count: undefined }))
          : [setOptionItem(set)];
      }),
    };
  }

  if (optionKind === "bulk-data" || optionKind === "bulk") {
    const response = await fetchScryfallBulkData(options);
    return {
      items: (response.data ?? []).map((item) => ({
        value: stringValue(item.type) ?? "",
        label: stringValue(item.name) ?? stringValue(item.type) ?? "",
        metadata: optionalMetadata({
          updatedAt: item.updated_at ?? null,
          downloadUri: item.download_uri ?? null,
          contentType: item.content_type ?? null,
          contentEncoding: item.content_encoding ?? null,
        }),
      })),
    };
  }

  return { items: [] };
}

async function fetchScryfallCard(
  values: Readonly<Record<string, string>>,
  options: ScryfallProviderAdapterOptions,
): Promise<ScryfallCard> {
  const cardId = stringValue(values.cardId ?? values.id);
  if (cardId) {
    return fetchJson(scryfallCardUrl(cardId, options), "/cards/:id", options);
  }

  const exactName = requireString(
    values.exactName ?? values.cardName ?? values.name,
    "Scryfall card fetch requires cardId or exactName.",
  );
  const response = await fetchScryfallSearch(`!"${exactName}"`, options);
  const card = response.data?.[0];
  if (!card) {
    throw new Error(`Scryfall search did not return a card for '${exactName}'.`);
  }
  return card;
}

async function fetchScryfallSearch(
  query: string,
  options: ScryfallProviderAdapterOptions,
): Promise<ScryfallListResponse<ScryfallCard>> {
  return fetchJson(
    `${scryfallUrl("cards/search", options)}?q=${encodeURIComponent(query)}&unique=prints`,
    "/cards/search",
    options,
  );
}

async function fetchAllScryfallSearch(
  query: string,
  options: ScryfallProviderAdapterOptions,
): Promise<readonly ScryfallCard[]> {
  const cards: ScryfallCard[] = [];
  let nextUrl: string | null = `${scryfallUrl("cards/search", options)}?q=${encodeURIComponent(query)}&unique=prints`;
  let page = 1;

  while (nextUrl) {
    const response: ScryfallListResponse<ScryfallCard> = await fetchJson(
      nextUrl,
      `/cards/search page ${page}`,
      options,
    );
    cards.push(...(response.data ?? []));
    nextUrl = response.has_more && response.next_page ? response.next_page : null;
    page += 1;
  }

  return cards;
}

/** Every card of a set, or of a World Championship deck, whose cards are some of a set's. */
async function fetchScryfallSetCards(
  setCode: string,
  options: ScryfallProviderAdapterOptions,
): Promise<readonly ScryfallCard[]> {
  const deck = championshipDeck(setCode);
  const cards = await fetchAllScryfallSearch(`set:${deck?.scryfallSet ?? setCode}`, options);
  if (!deck) {
    // Whatever Scryfall answers, no year of decks goes into another set.
    for (const { set } of cards)
      if (championshipDecksOf(set).length > 0) refuseFor(wholeChampionshipRefusal(set ?? ""));
    return cards;
  }
  return cards.flatMap((card) => championshipCard(card) ?? []).filter((card) => card.set === deck.code);
}

async function fetchScryfallBulkData(
  options: ScryfallProviderAdapterOptions,
): Promise<ScryfallListResponse<ScryfallBulkData>> {
  return fetchJson(scryfallUrl("bulk-data", options), "/bulk-data", options);
}

async function fetchScryfallSets(options: ScryfallProviderAdapterOptions): Promise<ScryfallListResponse<ScryfallSet>> {
  return fetchJson(scryfallUrl("sets", options), "/sets", options);
}

class ScryfallTransportError extends Error {
  readonly code: string | undefined;

  constructor(location: string, error: unknown) {
    const code = diagnosticTransportCode(error);
    super(`Scryfall ${location} failed${code ? ` (${code})` : ""}.`);
    this.code = code;
  }
}

function diagnosticTransportCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  return typeof code === "string" && diagnosticTransportCodes.has(code) ? code : undefined;
}

async function fetchJson<T>(url: string, location: string, options: ScryfallProviderAdapterOptions): Promise<T> {
  const fetch = options.fetch ?? globalThis.fetch;
  // Mark failures from fetch itself, not from HTTP response handling.
  const transport: typeof fetch = isCatalogFixtureTransport(fetch)
    ? fetch
    : async (...args) => {
        try {
          return await fetch(...args);
        } catch (error) {
          throw new ScryfallTransportError(location, error);
        }
      };
  const send = () =>
    transport(url, {
      headers: {
        "User-Agent":
          options.userAgent ??
          "ChaseSetsCatalogValidation/1.0 (engineering-validation; https://github.com/chase-sets/chase-sets)",
        Accept: "application/json;q=0.9,*/*;q=0.8",
      },
    });
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    if (!(error instanceof ScryfallTransportError) || !error.code || !transientTransportCodes.has(error.code)) {
      throw error;
    }
    await delay(retryDelayMs);
    response = await send();
  }
  if (!response.ok) {
    throw new Error(`Scryfall ${location} failed (HTTP ${response.status}).`);
  }
  try {
    return (await response.json()) as T;
  } catch (error) {
    const code = diagnosticTransportCode(error);
    throw new Error(`Scryfall ${location} returned invalid JSON (HTTP ${response.status}${code ? `, ${code}` : ""}).`);
  }
}

function scryfallCardUrl(cardId: string, options: ScryfallProviderAdapterOptions): string {
  return scryfallUrl(`cards/${cardId}`, options);
}

function scryfallUrl(path: string, options: ScryfallProviderAdapterOptions): string {
  return `${(options.baseUrl ?? "https://api.scryfall.com").replace(/\/$/, "")}/${path}`;
}

function setOptionItem(set: ScryfallSet): ProviderOptionItem {
  return {
    value: requireString(set.code, "Scryfall set option is missing code."),
    label: stringValue(set.name) ?? stringValue(set.code) ?? "",
    metadata: optionalMetadata({
      setId: set.id ?? null,
      setCode: set.code ?? null,
      setType: set.set_type ?? null,
      releasedAt: set.released_at ?? null,
      cardCount: set.card_count === undefined ? null : String(set.card_count),
      digital: set.digital === undefined ? null : String(set.digital),
    }),
  };
}

function cardOptionItem(card: ScryfallCard): ProviderOptionItem {
  return {
    value: requireString(card.id, "Scryfall card option is missing id."),
    label: [card.name, card.set?.toUpperCase(), card.collector_number]
      .filter((value) => stringValue(value))
      .join(" - "),
    metadata: optionalMetadata({
      oracleId: card.oracle_id ?? null,
      setCode: card.set ?? null,
      setName: card.set_name ?? null,
      collectorNumber: card.collector_number ?? null,
      rarity: card.rarity ?? null,
      imageStatus: card.image_status ?? null,
    }),
  };
}

function scryfallEnvelope(input: {
  unitKey: string;
  externalKey: string;
  payload: ScryfallProviderPayload;
  sourceUrl: string;
  sourceUpdatedAt?: string;
  fetchedAt: string;
}): ProviderPayloadEnvelope<ScryfallProviderPayload> {
  return {
    unitKey: input.unitKey,
    providerKey: "scryfall",
    externalKey: input.externalKey,
    payload: input.payload,
    provenance: {
      sourceUrl: input.sourceUrl,
      sourceUpdatedAt: input.sourceUpdatedAt,
      fetchedAt: input.fetchedAt,
      contentHash: `sha256:${createHash("sha256").update(JSON.stringify(input.payload)).digest("hex")}`,
    },
  };
}

/** A card of a World Championship deck as one of that deck's set; null for what is no card of a deck. Others stay as they are. */
function championshipCard(card: ScryfallCard): ScryfallCard | null {
  if (championshipDecksOf(card.set).length === 0) return card;
  const deck = championshipDeckOfCard(card.set, card.collector_number);
  return deck ? { ...card, set: deck.code, set_id: deck.code, set_name: deck.name } : null;
}

function refuseFor(refusal: string | undefined): void {
  if (refusal) throw new Error(refusal);
}

function requireDeckCard(card: ScryfallCard): ScryfallCard {
  const deckCard = championshipCard(card);
  if (!deckCard) {
    throw new Error(
      "This is a player's bio, a deck list, a blank card or an advert from a World Championship deck, so it is not imported.",
    );
  }
  return deckCard;
}

/** The languages Magic sells sets in, by Scryfall's codes: the ones a collector reads and searches a name in. */
const readableNameLanguages = new Set(["en", "es", "fr", "de", "it", "pt", "ja", "ko", "ru", "zhs", "zht"]);

/**
 * Without prices, with a two-sided card's front as its picture, and with a printed name nobody can read set aside.
 * Scryfall gives a card with two printed sides its pictures on each side only. It gives Phyrexian names as the keys of its
 * font ("|DEACc."), The One Ring's in Tengwar as nothing visible, and a few promos in ancient Greek. Those cards go
 * by their English name.
 */
function sanitizeScryfallCard(card: ScryfallCard): ScryfallCard {
  const { prices: _prices, ...pricelessCard } = card;
  const pictures = card.image_uris ?? card.card_faces?.[0]?.image_uris;
  const catalogSafeCard = pictures ? { ...pricelessCard, image_uris: pictures } : pricelessCard;
  const { printed_name: printedName, ...englishNamedCard } = catalogSafeCard;
  if (printedName === undefined || !card.lang || readableNameLanguages.has(card.lang)) return catalogSafeCard;
  return { ...englishNamedCard, unreadable_printed_name: printedName };
}

/**
 * The card once per finish. Nonfoil and foil share a TCGplayer product, so only the first of them
 * keeps it plain. TCGplayer sells most etched cards as their own product.
 */
function scryfallFinishPrints(
  card: ScryfallCard,
): readonly Readonly<{ card: ScryfallCard; finish?: ScryfallFinish }>[] {
  const finishes = magicCardFinishes(card.finishes);
  return finishes.map((finish, index) => {
    if (!finish) return { card };
    const { tcgplayer_id: productId, tcgplayer_etched_id: etchedProductId, ...print } = card;
    const ownProductId =
      finish.key === "etched" ? (etchedProductId ?? (finishes.length === 1 ? productId : undefined)) : productId;
    return {
      card: ownProductId === undefined ? print : { ...print, tcgplayer_id: ownProductId },
      finish: finish.key === "foil" && index > 0 ? { ...finish, tcgplayerPrinting: "foil" } : finish,
    };
  });
}

function assertScryfallUnit(unitKey: string): void {
  if (
    unitKey !== SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY &&
    unitKey !== SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY
  ) {
    throw new Error(`Scryfall adapter does not support Catalog integration unit '${unitKey}'.`);
  }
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
