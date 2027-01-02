import { createHash } from "node:crypto";
import {
  correctTcgdexCard,
  isPokemonTcgDataPicture,
  tcgdexCardPicture,
  tcgdexPictureFile,
} from "./tcgdex/card-corrections";
import { tcgdexCardReferencesByVariant, tcgdexCardVariants } from "./tcgdex/card-variants";
import { isPrintPicture, printPicture, scrydexCardBack } from "./tcgdex/print-pictures";
import { BoundedHttpObjectError, readBoundedBody } from "./bounded-http-object";
import { fetchKnownPicture } from "./picture-hosts";
import { createProviderReadPatience, readProviderPatiently, type ProviderReadPatience } from "./patient-provider-read";
import { CatalogProviderOptionQueryUnavailableError } from "./provider-option-query-cache";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { SourceObservationPokemonCardNormalized } from "../../domain/domain";
import type { CatalogAssetWriter } from "../seeding/asset-storage";
import {
  encodeWebp,
  normalizeProductAssetSet,
  type CatalogImageProcessor,
} from "../seeding/product-asset-normalization";
import type { CatalogProviderIntegrationProfile, TcgdexJsonConnectorProfile } from "../provider-integration-profiles";

type JsonRecord = Record<string, unknown>;

export type TcgdexCardBrief = Readonly<{
  id: string;
  localId: string | number;
  name: string;
  image?: string;
}>;

export type TcgdexLanguageOption = Readonly<{
  languageCode: string;
}>;

export type TcgdexSeriesOption = Readonly<{
  seriesId: string;
  name: string;
  logoUrl: string | null;
}>;

export type TcgdexExpansionOption = Readonly<{
  expansionId: string;
  name: string;
  seriesId: string | null;
  seriesName: string | null;
  logoUrl: string | null;
  symbolUrl: string | null;
  cardCount: number | null;
  officialCardCount: number | null;
}>;

export type TcgdexSet = Readonly<{
  id: string;
  name: string;
  releaseDate?: string;
  cardCount?: Readonly<{
    official?: number;
    reverse?: number;
    total?: number;
  }>;
  abbreviation?: Readonly<{
    official?: string;
  }>;
  tcgOnline?: string;
  serie?: Readonly<{
    id: string;
    name: string;
  }>;
  cards: readonly TcgdexCardBrief[];
}>;

export type TcgdexSetBrief = Readonly<{
  id: string;
  name: string;
  logo?: string;
  symbol?: string;
  cardCount?: Readonly<{
    official?: number;
    total?: number;
  }>;
}>;

export type TcgdexSeries = Readonly<{
  id: string;
  name: string;
  logo?: string;
  sets: readonly TcgdexSetBrief[];
}>;

export type TcgdexCard = Readonly<{
  id: string;
  localId: string | number;
  name: string;
  image?: string;
  category: string;
  illustrator?: string;
  rarity?: string;
  updated?: string;
  /** National Pokedex / species ids. Present for Pokemon, absent for Trainer/Energy. */
  dexId?: readonly number[];
  set: Readonly<{
    id: string;
    name: string;
  }>;
  variants?: Readonly<Record<string, boolean>>;
  variants_detailed?: readonly JsonRecord[];
  pricing?: JsonRecord;
}>;

export type TcgdexObservationPayload = Readonly<{
  observedAt: string;
  payload: JsonObject;
}>;

export type TcgdexSetImportProgress = Readonly<{
  phase: "fetching" | "recording" | "completed";
  completed: number;
  total: number;
  currentName: string | null;
}>;

export function listTcgdexLanguageOptions(profile: CatalogProviderIntegrationProfile): readonly TcgdexLanguageOption[] {
  return profile.languageOptions.map((languageCode) => ({ languageCode }));
}

export async function fetchTcgdexSeriesOptions(input: {
  profile: CatalogProviderIntegrationProfile;
  languageCode: string;
  fetch?: typeof globalThis.fetch;
}): Promise<readonly TcgdexSeriesOption[]> {
  const languageCode = normalizeKey(input.languageCode || "en");
  const fetcher = input.fetch ?? globalThis.fetch;
  const connector = requireTcgdexConnector(input.profile);
  const url = tcgdexUrl(connector, connector.endpoints.seriesList, { language: languageCode });
  const series = await fetchJson<readonly Omit<TcgdexSeries, "sets">[]>(fetcher, url, "option-query", null);

  return series
    .filter(hasId)
    .map((item) => ({
      seriesId: item.id,
      name: item.name,
      logoUrl: item.logo ?? null,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export async function fetchTcgdexExpansionOptions(input: {
  profile: CatalogProviderIntegrationProfile;
  languageCode: string;
  seriesId?: string | null;
  fetch?: typeof globalThis.fetch;
  onWaiting?: () => void | Promise<void>;
}): Promise<readonly TcgdexExpansionOption[]> {
  const languageCode = normalizeKey(input.languageCode || "en");
  const seriesId = input.seriesId ? normalizeKey(input.seriesId) : null;
  const fetcher = input.fetch ?? globalThis.fetch;
  const connector = requireTcgdexConnector(input.profile);
  const patience = input.onWaiting ? createProviderReadPatience(input.onWaiting) : null;

  if (seriesId) {
    const url = tcgdexUrl(connector, connector.endpoints.seriesDetail, { language: languageCode, seriesId });
    const series = await fetchJson<TcgdexSeries>(fetcher, url, "option-query", patience);

    return series.sets.filter(hasId).map((item) => toExpansionOption(item, series));
  }

  const url = tcgdexUrl(connector, connector.endpoints.expansionList, { language: languageCode });
  const sets = await fetchJson<readonly TcgdexSetBrief[]>(fetcher, url, "option-query", patience);

  return sets.filter(hasId).map((item) => toExpansionOption(item, null));
}

/** Without an id nothing can be asked for, so such an entry is no option. */
function hasId(entry: Readonly<{ id?: unknown }>): boolean {
  return typeof entry.id === "string" && entry.id.trim() !== "";
}

/** What TCGdex says about one set, for a Scope Record created from it. */
export type TcgdexSetFacts = Readonly<{
  seriesId: string | null;
  officialSetCode: string | null;
  releaseDate: string | null;
}>;

const SET_FACTS_TIMEOUT_MS = 8_000;

export class TcgdexSetNotFound extends Error {}

/** Its set list carries neither a code nor a release date, so both come from the set itself. */
export async function fetchTcgdexSetFacts(input: {
  profile: CatalogProviderIntegrationProfile;
  languageCode: string;
  setId: string;
  fetch?: typeof globalThis.fetch;
}): Promise<TcgdexSetFacts> {
  const connector = requireTcgdexConnector(input.profile);
  const url = tcgdexUrl(connector, connector.endpoints.expansionDetail, {
    language: normalizeKey(input.languageCode || "en"),
    expansionId: input.setId.trim(),
  });
  const response = await (input.fetch ?? globalThis.fetch)(url, {
    signal: AbortSignal.timeout(SET_FACTS_TIMEOUT_MS),
  });
  if (response.status === 404) throw new TcgdexSetNotFound(input.setId);
  if (!response.ok) {
    throw new Error(`TCGdex request failed with ${response.status} for ${url}.`);
  }
  const set = (await response.json()) as Partial<TcgdexSet>;
  if (set.id?.toLowerCase() !== input.setId.trim().toLowerCase()) {
    throw new Error(`TCGdex answered with another set for ${url}.`);
  }
  const releaseDate = set.releaseDate?.trim() ?? "";
  return {
    seriesId: set.serie?.id ?? null,
    officialSetCode: expansionAbbreviation(set)?.trim() || null,
    releaseDate: /^\d{4}-\d{2}-\d{2}$/.test(releaseDate) ? releaseDate : null,
  };
}

export async function fetchTcgdexSetObservationPayloads(input: {
  profile: CatalogProviderIntegrationProfile;
  languageCode: string;
  setId: string;
  seriesId?: string | null;
  fetch?: typeof globalThis.fetch;
  observedAt?: string;
  onProgress?: (progress: TcgdexSetImportProgress) => void | Promise<void>;
  onIncomplete?: (reason: string) => void;
}): Promise<readonly TcgdexObservationPayload[]> {
  const languageCode = normalizeKey(input.languageCode || "en");
  const setId = normalizeKey(input.setId);
  const seriesId = input.seriesId ? normalizeKey(input.seriesId) : null;
  const fetcher = input.fetch ?? globalThis.fetch;
  const connector = requireTcgdexConnector(input.profile);
  const setUrl = tcgdexUrl(connector, connector.endpoints.expansionDetail, {
    language: languageCode,
    expansionId: setId,
  });
  let progress: TcgdexSetImportProgress = { phase: "fetching", completed: 0, total: 0, currentName: null };
  const report = (next: TcgdexSetImportProgress) => {
    progress = next;
    return input.onProgress?.(progress);
  };
  // Said again while it waits for TCGdex, the progress keeps the job's claim and ends the wait of a stopped one.
  const patience = createProviderReadPatience(() => report(progress));
  const set = await fetchJson<TcgdexSet>(fetcher, setUrl, "import", patience);
  const observedAt = input.observedAt ?? new Date().toISOString();
  const observations: TcgdexObservationPayload[] = [];
  const cards = set.cards ?? [];
  const withoutNumber: string[] = [];
  await report({ phase: "fetching", completed: 0, total: cards.length, currentName: null });

  for (const [index, cardBrief] of cards.entries()) {
    const cardUrl = tcgdexUrl(connector, connector.endpoints.productDetail, {
      language: languageCode,
      cardId: cardBrief.id,
    });
    const card = await fetchJson<TcgdexCard>(fetcher, cardUrl, "import", patience);
    if (hasCollectorNumber(card)) {
      observations.push(
        ...(await toObservations({
          profile: input.profile,
          card,
          set,
          languageCode,
          seriesId,
          sourceUrl: cardUrl,
          observedAt,
        })),
      );
    } else {
      withoutNumber.push(cardBrief.id);
    }
    await report({ phase: "fetching", completed: index + 1, total: cards.length, currentName: card.name });
  }

  const stated = set.cardCount?.total ?? set.cardCount?.official ?? null;
  if (stated !== null && cards.length < stated) {
    input.onIncomplete?.(`TCGdex lists ${cards.length} of the ${stated} cards of ${set.name}.`);
  } else if (cards.length === 0) {
    input.onIncomplete?.(`TCGdex lists no cards for ${set.name}.`);
  }
  if (withoutNumber.length > 0) {
    input.onIncomplete?.(
      `TCGdex gives no collector number for ${withoutNumber.length} of the cards of ${set.name}, so they were left out: ${withoutNumber.slice(0, 5).join(", ")}${withoutNumber.length > 5 ? " and more" : ""}.`,
    );
  }

  return observations;
}

function hasCollectorNumber({ localId }: Readonly<{ localId?: string | number | null }>): boolean {
  return String(localId ?? "").trim() !== "";
}

/** An id+name pair from the TCGdex English mirror endpoint, or null when absent. */
export type TcgdexEnglishMirrorEntity = Readonly<{ id: string; name: string }>;

/**
 * Fetch a single TCGdex English-mirror entity (set, series, or card) by id.
 *
 * Returns null when the English endpoint did not exist (404 or any transport
 * failure) or did not return a usable id/name. This is the network half of the
 * same-id English match: the pure alignment rule lives in
 * `matchTcgdexEnglishEndpointEntity` so source-option labels and alias intake share it. Reads
 * the explicit English locale (`en`), never the Indonesian `id` code.
 */
export async function fetchTcgdexEnglishMirrorEntity(input: {
  profile: CatalogProviderIntegrationProfile;
  entity: "set" | "series" | "card";
  id: string;
  fetch?: typeof globalThis.fetch;
}): Promise<TcgdexEnglishMirrorEntity | null> {
  const id = input.id.trim();
  if (!id) {
    return null;
  }

  const fetcher = input.fetch ?? globalThis.fetch;
  const connector = requireTcgdexConnector(input.profile);
  const url = tcgdexUrl(connector, englishMirrorEndpoint(connector, input.entity), {
    language: "en",
    ...englishMirrorParam(input.entity, id),
  });

  try {
    const response = await fetcher(url);
    if (!response.ok) {
      return null;
    }
    const entity = (await response.json()) as Readonly<{ id?: unknown; name?: unknown }>;
    const entityId = typeof entity.id === "string" ? entity.id.trim() : "";
    const entityName = typeof entity.name === "string" ? entity.name.trim() : "";
    if (!entityId || !entityName) {
      return null;
    }
    return { id: entityId, name: entityName };
  } catch {
    return null;
  }
}

function englishMirrorEndpoint(connector: TcgdexJsonConnectorProfile, entity: "set" | "series" | "card"): string {
  if (entity === "set") {
    return connector.endpoints.expansionDetail;
  }
  if (entity === "series") {
    return connector.endpoints.seriesDetail;
  }
  return connector.endpoints.productDetail;
}

function englishMirrorParam(entity: "set" | "series" | "card", id: string): Readonly<Record<string, string>> {
  if (entity === "set") {
    return { expansionId: id };
  }
  if (entity === "series") {
    return { seriesId: id };
  }
  return { cardId: id };
}

function toExpansionOption(
  set: TcgdexSetBrief,
  series: Pick<TcgdexSeries, "id" | "name"> | null,
): TcgdexExpansionOption {
  return {
    expansionId: set.id,
    name: set.name,
    seriesId: series?.id ?? null,
    seriesName: series?.name ?? null,
    logoUrl: set.logo ?? null,
    symbolUrl: set.symbol ?? null,
    cardCount: set.cardCount?.total ?? set.cardCount?.official ?? null,
    officialCardCount: set.cardCount?.official ?? null,
  };
}

async function toObservations(input: {
  profile: CatalogProviderIntegrationProfile;
  card: TcgdexCard;
  set: TcgdexSet;
  languageCode: string;
  seriesId: string | null;
  sourceUrl: string;
  observedAt: string;
}): Promise<readonly TcgdexObservationPayload[]> {
  const connector = requireTcgdexConnector(input.profile);
  const releaseYear = releaseYearFromDate(input.set.releaseDate);
  const sourcePayload = toJsonValue(sanitizeTcgdexCardPayload(input.card));
  const card = correctTcgdexCard(input.card, input.set.id, input.languageCode, input.set.cardCount?.official);
  const cardPicture = tcgdexCardPicture(input.card, input.set.id, input.languageCode);
  const variants = normalizeVariants(card.variants);
  const cardVariants = tcgdexCardVariants(input.profile, card);
  const externalCatalogItemReferencesByVariant = tcgdexCardReferencesByVariant({
    profile: input.profile,
    card,
    cardVariants,
    languageCode: input.languageCode,
  });

  return cardVariants.map((variant) => {
    const externalCatalogItemReferences = externalCatalogItemReferencesByVariant.get(variant.key) ?? [];
    const print = printPicture({
      setId: input.set.id,
      number: String(input.card.localId),
      variantKey: variant.key,
      languageCode: input.languageCode,
    });
    const imageBaseUrl = print?.url ?? cardPicture;
    const sourceImageUrls = imageBaseUrl ? [tcgdexPictureFile(imageBaseUrl, connector.highQualityAssetVariant)] : [];
    const showsThisPrint = print?.isOfThisPrint ?? variant.isPrimaryImage;
    const mappingPayload = {
      card,
      set: input.set,
      variant,
      languageCode: input.languageCode,
      observationId: buildObservationId(input.languageCode, input.card.id, variant.isPrimaryImage ? null : variant.key),
      externalKey: variant.isPrimaryImage ? input.card.id : `${input.card.id}:${variant.key}`,
      sourceUrl: input.sourceUrl,
      sourceUpdatedAt: input.card.updated ?? null,
      sourcePayload,
      sourceImageUrls,
      expansionAbbreviation: expansionAbbreviation(input.set),
      expansionCardCount: input.set.cardCount?.official ?? input.set.cardCount?.total ?? null,
      expansionParallelSetCardCount: input.set.cardCount?.reverse ?? null,
      seriesId: input.set.serie?.id ?? input.seriesId,
      seriesName: input.set.serie?.name ?? null,
      releaseDate: input.set.releaseDate ?? null,
      releaseYear,
      imageBaseUrl,
      imageDisclaimer: imageBaseUrl && !showsThisPrint ? buildImageDisclaimer(variant.displayName, imageBaseUrl) : null,
      variants,
      externalCatalogItemReferences,
      mergeIdentity: {
        tcg: "pokemon",
        productLineName: "Pokemon",
        setName: input.set.name,
        printedProductName: card.name,
        collectorNumber: String(input.card.localId),
        languageCode: input.languageCode,
        productForm: "single",
        barcode: null,
      },
    };

    return {
      observedAt: input.observedAt,
      payload: toJsonValue({
        ...mappingPayload,
        catalogHashMaterial: {
          normalized: {
            kind: "pokemon-card",
            tcg: "pokemon",
            languageCode: input.languageCode,
            name: card.name,
            cardNumber: String(input.card.localId),
            setId: input.set.id,
            setName: input.set.name,
            expansionId: input.set.id,
            expansionName: input.set.name,
            expansionAbbreviation: mappingPayload.expansionAbbreviation,
            expansionCardCount: mappingPayload.expansionCardCount,
            expansionParallelSetCardCount: mappingPayload.expansionParallelSetCardCount,
            seriesId: mappingPayload.seriesId,
            seriesName: mappingPayload.seriesName,
            rarity: card.rarity ?? null,
            illustrator: input.card.illustrator ?? null,
            releaseDate: mappingPayload.releaseDate,
            releaseYear,
            category: input.card.category,
            imageBaseUrl: mappingPayload.imageBaseUrl,
            imageUrls: sourceImageUrls,
            mergeIdentity: mappingPayload.mergeIdentity,
            productAssetSet: null,
            parallelSet: variant.parallelSet,
            cardVariantKey: variant.key,
            cardVariantLabel: variant.displayName,
            cardVariantSourceKey: variant.sourceKey,
            cardVariantIsPrimaryImage: variant.isPrimaryImage,
            imageDisclaimer: mappingPayload.imageDisclaimer,
            variants,
            externalCatalogItemReferences,
          },
          sourcePayload,
        },
      }) as JsonObject,
    };
  });
}

export async function normalizeTcgdexImageAsset(input: {
  profile: CatalogProviderIntegrationProfile;
  imageBaseUrl: string;
  storageBaseKey: string;
  observedAt: string;
  fetcher: typeof globalThis.fetch;
  assetStorage: CatalogAssetWriter;
  imageProcessor?: CatalogImageProcessor;
}): Promise<NonNullable<SourceObservationPokemonCardNormalized["productAssetSet"]>> {
  const connector = requireTcgdexConnector(input.profile);
  const assetUrl = tcgdexPictureFile(input.imageBaseUrl, connector.highQualityAssetVariant);
  const sourceBody = isPokemonTcgDataPicture(input.imageBaseUrl)
    ? await fetchPokemonTcgDataPicture(assetUrl, input.fetcher)
    : isPrintPicture(input.imageBaseUrl)
      ? await fetchPrintPicture(assetUrl, input.fetcher)
      : await fetchTcgdexPicture(assetUrl, input.fetcher, "image/webp");

  return normalizeProductAssetSet({
    sourceBody,
    shape: "pokemon-card",
    sourceContentType: "image/webp",
    sourceProviderKey: "tcgdex",
    sourceUrl: assetUrl,
    storageBaseKey: input.storageBaseKey,
    generatedAt: input.observedAt,
    assetStorage: input.assetStorage,
    imageProcessor: input.imageProcessor,
  });
}

const PICTURE_TIMEOUT_MS = 15_000;
const PICTURE_MAX_BYTES = 10 * 1024 * 1024;

/** The cause of a failure says whether TCGdex has no picture there, sent something else or could not answer just now. */
async function fetchTcgdexPicture(
  url: string,
  fetcher: typeof globalThis.fetch,
  expectedType: string,
): Promise<Uint8Array> {
  // One limit for the whole picture, its redirects and its body included.
  const signal = AbortSignal.timeout(PICTURE_TIMEOUT_MS);
  try {
    const response = await fetchKnownPicture({
      providerKey: "tcgdex",
      url,
      fetcher: (address, init) => fetcher(address, { ...init, signal }),
    });
    const { status } = response;
    if (response.ok) {
      const body = await readBoundedBody(response, PICTURE_MAX_BYTES, signal);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || expectedType;
      if (contentType === expectedType) return body;
      throw new Error(`TCGdex high quality asset must be ${expectedType} for ${url}.`, {
        cause: new BoundedHttpObjectError("response-invalid", status),
      });
    }
    await response.body?.cancel();
    const passes = status >= 500 || status === 408 || status === 429;
    throw new Error(`TCGdex asset request failed with ${status} for ${url}.`, {
      cause: new BoundedHttpObjectError(
        passes ? "transport-failed" : status === 404 ? "not-found" : "response-invalid",
        status,
      ),
    });
  } catch (failure) {
    const isLate = failure instanceof BoundedHttpObjectError && failure.code === "deadline-exceeded";
    const error: unknown = isLate ? signal.reason : failure;
    if (error instanceof BoundedHttpObjectError) throw new Error(error.message, { cause: error });
    // Fetch reports a refused or dropped connection as a TypeError, and the limit as the signal's own error.
    if (!(error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"))) throw error;
    throw new Error(error.message, { cause: new BoundedHttpObjectError("transport-failed") });
  }
}

/**
 * The picture as WebP. Its host may be gone for good, so one that can't be fetched or read counts as no picture,
 * and the card is promoted without it. The next promotion asks again.
 */
async function fetchPokemonTcgDataPicture(url: string, fetcher: typeof globalThis.fetch): Promise<Uint8Array> {
  try {
    return await readPng(await fetchTcgdexPicture(url, fetcher, "image/png"), "Pokemon TCG Data", url);
  } catch (error) {
    if (!(error instanceof Error && error.cause instanceof BoundedHttpObjectError)) throw error;
    throw new Error(error.message, { cause: new BoundedHttpObjectError("response-invalid", error.cause.httpStatus) });
  }
}

/** A print's own picture as WebP. The back of a card counts as no picture. */
async function fetchPrintPicture(url: string, fetcher: typeof globalThis.fetch): Promise<Uint8Array> {
  const body = await fetchTcgdexPicture(url, fetcher, "image/png");
  if (createHash("sha256").update(body).digest("hex") === scrydexCardBack) {
    throw new Error(`Scrydex has no picture at ${url}.`, { cause: new BoundedHttpObjectError("not-found") });
  }
  return readPng(body, "Scrydex", url);
}

async function readPng(body: Uint8Array, source: string, url: string): Promise<Uint8Array> {
  return encodeWebp(body).catch(() => {
    throw new Error(`${source} picture cannot be read for ${url}.`, {
      cause: new BoundedHttpObjectError("response-invalid"),
    });
  });
}

function sanitizeTcgdexCardPayload(card: TcgdexCard): JsonRecord {
  // Prices change daily and are no fact about the card, on the card or on one version of it.
  const { pricing: _pricing, ...payload } = card;
  const details = payload.variants_detailed?.map(({ pricing: _detailPricing, ...detail }) => detail);
  // The record hash reads the keys in order, so the list keeps its place.
  return details ? { ...payload, variants_detailed: details } : payload;
}

function normalizeVariants(variants: Readonly<Record<string, boolean>> | undefined): JsonObject {
  if (!variants) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(variants)
      .filter(([, value]) => typeof value === "boolean")
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function buildImageDisclaimer(variantLabel: string, imageBaseUrl: string): string {
  if (isPrintPicture(imageBaseUrl)) {
    return `There is no image of this print. This Catalog Item represents the ${variantLabel} variant, and the image shows the print most like it.`;
  }
  const source = isPokemonTcgDataPicture(imageBaseUrl) ? "Pokemon TCG Data" : "TCGDex";
  return `${source} provides one image for this card number. This Catalog Item represents the ${variantLabel} variant, so the image may not show the exact foil or pattern.`;
}

function buildObservationId(languageCode: string, cardId: string, variantKey: string | null): string {
  return ["tcgdex", normalizeKey(languageCode), cardId.trim().toLowerCase(), variantKey]
    .filter((part): part is string => Boolean(part))
    .join("_")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/(^_|_$)/g, "");
}

function releaseYearFromDate(value: string | undefined): number | null {
  if (!value) {
    return null;
  }

  const year = Number.parseInt(value.slice(0, 4), 10);
  return Number.isFinite(year) ? year : null;
}

function expansionAbbreviation(set: Pick<TcgdexSet, "abbreviation" | "tcgOnline">): string | null {
  return set.abbreviation?.official ?? set.tcgOnline ?? null;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(toJsonValue);
  }

  if (typeof value === "object") {
    const output: JsonObject = {};
    for (const [key, entry] of Object.entries(value as JsonRecord)) {
      output[key] = toJsonValue(entry);
    }
    return output;
  }

  return String(value);
}

/** With patience it is a read of an import, which can wait. What somebody waits for on a page is asked for once. */
async function fetchJson<T>(
  fetcher: typeof globalThis.fetch,
  url: string,
  purpose: "import" | "option-query",
  patience: ProviderReadPatience | null,
): Promise<T> {
  const read = async () => {
    const response = await fetcher(url);
    if (response.ok) return { response, body: (await response.json()) as T };
    await response.body?.cancel();
    return { response, body: null };
  };
  const { response, body } = patience ? await readProviderPatiently(read, patience) : await read();
  if (response.ok) return body as T;
  if (purpose === "option-query" && response.status >= 500 && response.status <= 599) {
    throw new CatalogProviderOptionQueryUnavailableError(
      `TCGdex option query failed with upstream HTTP ${response.status}.`,
    );
  }
  throw new Error(`TCGdex request failed with ${response.status} for ${url}.`);
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function requireTcgdexConnector(profile: CatalogProviderIntegrationProfile): TcgdexJsonConnectorProfile {
  if (profile.connector.kind !== "tcgdex-json") {
    throw new Error(`Catalog provider '${profile.providerKey}' does not use the TCGdex JSON connector.`);
  }

  return profile.connector;
}

function tcgdexUrl(
  connector: TcgdexJsonConnectorProfile,
  template: string,
  params: Readonly<Record<string, string>>,
): string {
  const path = Object.entries(params).reduce(
    (current, [key, value]) => current.replace(`{${key}}`, encodeURIComponent(value)),
    template,
  );
  return `${connector.baseUrl}${path}`;
}
