import {
  TCGPLAYER_LORCANA_SINGLE_CARD_PROFILE_VERSION,
  TCGPLAYER_LORCANA_SEALED_PRODUCT_PROFILE_VERSION,
  TCGPLAYER_MTG_SEALED_PRODUCT_PROFILE_VERSION,
  TCGPLAYER_MTG_SINGLE_CARD_PROFILE_VERSION,
  TCGPLAYER_ONE_PIECE_SINGLE_CARD_PROFILE_VERSION,
  TCGPLAYER_ONE_PIECE_SEALED_PRODUCT_PROFILE_VERSION,
  TCGPLAYER_POKEMON_SINGLE_CARD_PROFILE_VERSION,
  TCGPLAYER_POKEMON_SEALED_PRODUCT_PROFILE_VERSION,
  TCGPLAYER_YUGIOH_SINGLE_CARD_PROFILE_VERSION,
} from "./executable-mapping-contract";
import { createCatalogProviderCredentialReadiness } from "../../governance/catalog-integration-credential-readiness";
import {
  runCatalogIntegrationDryRun,
  type CatalogIntegrationDryRunResult,
  type CatalogIntegrationObservationFact,
} from "../../governance/catalog-integration-engine";
import { defineCatalogIntegrationUnitKey } from "../../governance/integration-unit";
import type { CatalogProviderIntegrationProfileVersionRecord } from "../profile-types";
import { assembleCatalogProviderIngestionUnitProfileSections } from "../provider-profile-sections";
import type {
  CatalogIntegrationUnitDescriptor,
  ProviderAdapter,
  ProviderImportPlan,
  ProviderImportScope,
  ProviderPayloadEnvelope,
} from "../../provider-adapters/provider-adapter";
import { toJsonValue, type JsonObject } from "@chase-sets/primitives/json";
import type { TcgplayerSealedProductDetail } from "../../../../operator-session/domain/extension/sealed-products/contract";
import type { CatalogProviderExternalReferenceRule, CatalogProviderSelectedOptionMapping } from "../profile-types";
import { extractCatalogProviderExternalReferences } from "../../promotion/provider-external-reference-extractor";
import {
  resolveCatalogProviderSelectedOptions,
  type CatalogProviderProductReferenceSchema,
} from "../provider-selected-option-resolver";

const unit = (productDomain: string, productForm: string) =>
  defineCatalogIntegrationUnitKey({
    providerKey: "tcgplayer",
    productDomain,
    productForm,
    ingestionPurpose: "source-observation-import",
  });

export const TCGPLAYER_POKEMON_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("pokemon", "single-card");
export const TCGPLAYER_MTG_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("mtg", "single-card");
export const TCGPLAYER_YUGIOH_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("yugioh", "single-card");
export const TCGPLAYER_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("one-piece", "single-card");
export const TCGPLAYER_ONE_PIECE_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit(
  "one-piece",
  "sealed-product",
);
export const TCGPLAYER_LORCANA_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("lorcana", "single-card");
export const TCGPLAYER_LORCANA_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("lorcana", "sealed-product");
export const TCGPLAYER_MTG_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("mtg", "sealed-product");
export const TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = unit("pokemon", "sealed-product");

type TcgplayerAutomationProductSku = Readonly<{
  sku: number;
  condition: string;
  variant: string;
  language: string;
}>;

type TcgplayerAutomationProductDetail = Readonly<{
  productTypeName: string;
  rarityName: string;
  sealed: boolean;
  productName: string;
  setId: number;
  setCode: string;
  productId: number;
  setName: string;
  productLineId: number;
  productStatusId: number;
  productLineName: string;
  customAttributes: Readonly<{
    number?: string;
    releaseDate?: string;
    cardType?: readonly string[];
  }>;
  barcode?: string;
  formattedAttributes?: Readonly<{ Artist?: string }>;
  skus: readonly TcgplayerAutomationProductSku[];
  marketPrice?: number | null;
  lowestPrice?: number | null;
  lowestPriceWithShipping?: number | null;
  medianPrice?: number | null;
  listings?: number | null;
}>;

export type TcgplayerProviderPayload = Readonly<{
  kind: "product-detail";
  detail: TcgplayerAutomationProductDetail;
}>;
export type TcgplayerProviderAdapterOptions = Readonly<{
  loadProfileVersions: () => Promise<readonly CatalogProviderIntegrationProfileVersionRecord[]>;
}>;

const RETIRED_TCGPLAYER_HANDOFF_MESSAGE = "TCGplayer server transport is retired; use the browser handoff.";
const RETIRED_TCGPLAYER_DIAGNOSTIC_MESSAGE = "TCGplayer server transport is retired.";

const retired = () => new Error(RETIRED_TCGPLAYER_HANDOFF_MESSAGE);

export function createTcgplayerProviderAdapter(
  options: TcgplayerProviderAdapterOptions,
): ProviderAdapter<TcgplayerProviderPayload> {
  return {
    providerKey: "tcgplayer",
    capabilities: { supportsOptionQueries: false, supportsImportPlanning: false, supportsPayloadFetch: false },
    async listIntegrationUnits(): Promise<readonly CatalogIntegrationUnitDescriptor[]> {
      const versions = await options.loadProfileVersions();
      return versions.map((version) => ({
        ...assembleCatalogProviderIngestionUnitProfileSections(version).ingestionUnitIdentity.value,
        profileVersion: version.profileVersion,
      }));
    },
    async listOptions() {
      throw retired();
    },
    async planImport(_scope: ProviderImportScope): Promise<ProviderImportPlan> {
      throw retired();
    },
    async *fetchPayloads(_plan: ProviderImportPlan): AsyncIterable<ProviderPayloadEnvelope<TcgplayerProviderPayload>> {
      throw retired();
    },
    async getCredentialReadiness() {
      return [
        createCatalogProviderCredentialReadiness({
          providerKey: "tcgplayer",
          requirement: "not-required",
          sourceKind: "none",
          state: "unknown",
          diagnosticCode: "provider-retired",
          message: RETIRED_TCGPLAYER_HANDOFF_MESSAGE,
          evidence: { transport: "browser-extension-only" },
        }),
      ];
    },
    async getTransportDiagnostics() {
      return [{ code: "provider-retired", severity: "error" as const, message: RETIRED_TCGPLAYER_DIAGNOSTIC_MESSAGE }];
    },
  };
}

function detailEnvelope(
  plan: ProviderImportPlan,
  detail: TcgplayerAutomationProductDetail,
  fetchedAt: string,
): ProviderPayloadEnvelope<TcgplayerProviderPayload> {
  return {
    unitKey: plan.unitKey,
    providerKey: "tcgplayer",
    externalKey: `product:${detail.productId}`,
    payload: {
      kind: "product-detail",
      detail,
    },
    provenance: {
      sourceUrl: `https://mp-search-api.tcgplayer.com/v2/product/${detail.productId}/details`,
      sourceUpdatedAt: detail.customAttributes.releaseDate,
      fetchedAt,
    },
  };
}

export async function runTcgplayerMtgSingleCardSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerMtgSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_MTG_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_MTG_SINGLE_CARD_PROFILE_VERSION,
    detail: tcgplayerMtgSingleCardProofDetail,
  });
}

export async function runTcgplayerMtgSealedProductSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerMtgSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_MTG_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_MTG_SEALED_PRODUCT_PROFILE_VERSION,
    detail: tcgplayerMtgSealedProductProofDetail,
  });
}

export async function runTcgplayerPokemonSingleCardSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_POKEMON_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_POKEMON_SINGLE_CARD_PROFILE_VERSION,
    detail: tcgplayerPokemonSingleCardProofDetail,
    fetchedAt: "2026-06-03T00:00:00.000Z",
  });
}

export async function runTcgplayerPokemonSealedProductSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_POKEMON_SEALED_PRODUCT_PROFILE_VERSION,
    detail: tcgplayerPokemonSealedProductProofDetail,
    fetchedAt: "2026-07-13T00:00:00.000Z",
  });
}

export async function runTcgplayerYugiohSingleCardSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_YUGIOH_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_YUGIOH_SINGLE_CARD_PROFILE_VERSION,
    detail: tcgplayerYugiohSingleCardProofDetail,
    fetchedAt: "2026-06-21T00:00:00.000Z",
  });
}

export async function runTcgplayerOnePieceSingleCardSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_ONE_PIECE_SINGLE_CARD_PROFILE_VERSION,
    detail: tcgplayerOnePieceSingleCardProofDetail,
    fetchedAt: "2026-06-22T00:00:00.000Z",
  });
}

export async function runTcgplayerOnePieceSealedProductSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_ONE_PIECE_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_ONE_PIECE_SEALED_PRODUCT_PROFILE_VERSION,
    detail: tcgplayerOnePieceSealedProductProofDetail,
    fetchedAt: "2026-06-23T00:00:00.000Z",
  });
}

export async function runTcgplayerLorcanaSingleCardSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_LORCANA_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_LORCANA_SINGLE_CARD_PROFILE_VERSION,
    detail: tcgplayerLorcanaSingleCardProofDetail,
    fetchedAt: "2026-06-23T00:00:00.000Z",
  });
}

export async function runTcgplayerLorcanaSealedProductSourceObservationImportProofDryRun(): Promise<CatalogIntegrationDryRunResult> {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    unitKey: TCGPLAYER_LORCANA_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    profileVersion: TCGPLAYER_LORCANA_SEALED_PRODUCT_PROFILE_VERSION,
    detail: tcgplayerLorcanaSealedProductProofDetail,
    fetchedAt: "2026-06-23T00:00:00.000Z",
  });
}

function runTcgplayerMtgSourceObservationImportProofDryRun(input: {
  unitKey:
    | typeof TCGPLAYER_MTG_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY
    | typeof TCGPLAYER_MTG_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY;
  profileVersion: string;
  detail: TcgplayerAutomationProductDetail;
}): CatalogIntegrationDryRunResult {
  return runTcgplayerProviderProductSourceObservationImportProofDryRun({
    ...input,
    fetchedAt: "2026-06-19T00:00:00.000Z",
  });
}

function runTcgplayerProviderProductSourceObservationImportProofDryRun(input: {
  unitKey: string;
  profileVersion: string;
  detail: TcgplayerAutomationProductDetail;
  fetchedAt: string;
}): CatalogIntegrationDryRunResult {
  const payload = detailEnvelope(
    {
      unitKey: input.unitKey,
      planKey: `tcgplayer:proof:${input.detail.productId}`,
      scope: {
        unitKey: input.unitKey,
        scopeKey: "set-name",
        values: {
          productLineName: input.detail.productLineName,
          setName: input.detail.setName,
        },
      },
      estimatedPayloads: 1,
      transportSteps: ["Use fixture-backed TCGplayer product detail proof"],
    },
    input.detail,
    input.fetchedAt,
  );

  return runCatalogIntegrationDryRun({
    unitKey: input.unitKey,
    profileVersion: input.profileVersion,
    payloads: [payload],
    normalize: (envelope) => normalizeTcgplayerMtgProofPayload(envelope, input.profileVersion),
  });
}

function compactStringRecord(values: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1])));
}

function normalizeTcgplayerMtgProofPayload(
  envelope: ProviderPayloadEnvelope<TcgplayerProviderPayload>,
  profileVersion: string,
): CatalogIntegrationObservationFact {
  if (envelope.payload.kind !== "product-detail") {
    throw new Error("TCGplayer Magic proof dry run received a non-detail payload.");
  }

  const detail = envelope.payload.detail;
  return {
    unitKey: envelope.unitKey,
    providerKey: envelope.providerKey,
    externalKey: envelope.externalKey,
    profileVersion,
    normalizedFacts: compactStringRecord({
      productId: String(detail.productId),
      name: detail.productName,
      setCode: detail.setCode,
      setName: detail.setName,
      productLineName: detail.productLineName,
      productTypeName: detail.productTypeName,
      productForm: detail.sealed ? "sealed" : "single",
      cardNumber: detail.customAttributes.number,
      releaseDate: detail.customAttributes.releaseDate,
      skuCount: String(detail.skus.length),
      firstSkuId: detail.skus[0] ? String(detail.skus[0].sku) : undefined,
      firstSkuCondition: detail.skus[0]?.condition,
      firstSkuVariant: detail.skus[0]?.variant,
      firstSkuLanguage: detail.skus[0]?.language,
    }),
    sourceUrl: envelope.provenance.sourceUrl,
    sourceUpdatedAt: envelope.provenance.sourceUpdatedAt,
  };
}

const tcgplayerMtgSingleCardProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Cards",
  rarityName: "Uncommon",
  sealed: false,
  productName: "Fury Sliver",
  setId: 1001,
  setCode: "TSP",
  productId: 14240,
  setName: "Time Spiral",
  productLineId: 1,
  productStatusId: 1,
  productLineName: "Magic",
  customAttributes: { number: "157", releaseDate: "2006-10-06", cardType: ["Creature"] },
  formattedAttributes: { Artist: "Paolo Parente" },
  skus: [{ sku: 50014240, condition: "Near Mint", variant: "Normal", language: "English" }],
  marketPrice: 1.23,
  lowestPrice: 1.01,
  lowestPriceWithShipping: 1.23,
  medianPrice: 1.5,
  listings: 25,
};

const tcgplayerMtgSealedProductProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Sealed Products",
  rarityName: "Sealed",
  sealed: true,
  productName: "Time Spiral Booster Pack",
  setId: 1001,
  setCode: "TSP",
  productId: 96601,
  setName: "Time Spiral",
  productLineId: 1,
  productStatusId: 1,
  productLineName: "Magic",
  customAttributes: { number: "PACK", releaseDate: "2006-10-06", cardType: ["Sealed"] },
  barcode: "0653569123456",
  formattedAttributes: {},
  skus: [{ sku: 50096601, condition: "Sealed", variant: "Sealed", language: "English" }],
  marketPrice: 12.34,
  lowestPrice: 10.01,
  lowestPriceWithShipping: 11.23,
  medianPrice: 12.5,
  listings: 25,
};

const tcgplayerPokemonSingleCardProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Cards",
  rarityName: "Common",
  sealed: false,
  productName: "Sprigatito",
  setId: 10001,
  setCode: "SVI",
  productId: 493958,
  setName: "Scarlet & Violet",
  productLineId: 3,
  productStatusId: 1,
  productLineName: "Pokemon",
  customAttributes: { number: "001/198", releaseDate: "2023-03-31", cardType: ["Pokemon"] },
  formattedAttributes: {},
  skus: [{ sku: 15500001, condition: "Near Mint", variant: "Normal", language: "English" }],
  marketPrice: 0.12,
  lowestPrice: 0.08,
  lowestPriceWithShipping: 1.01,
  medianPrice: 0.19,
  listings: 42,
};

const tcgplayerYugiohSingleCardProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Cards",
  rarityName: "Ultra Rare",
  sealed: false,
  productName: "Dark Magician",
  setId: 2002,
  setCode: "SDY",
  productId: 17851,
  setName: "Starter Deck: Yugi",
  productLineId: 2,
  productStatusId: 1,
  productLineName: "Yu-Gi-Oh!",
  customAttributes: { number: "SDY-006", releaseDate: "2002-03-29", cardType: ["Normal Monster"] },
  formattedAttributes: {},
  skus: [{ sku: 60017851, condition: "Near Mint", variant: "Unlimited", language: "English" }],
  marketPrice: 2.34,
  lowestPrice: 2.01,
  lowestPriceWithShipping: 2.89,
  medianPrice: 3.5,
  listings: 25,
};

export const tcgplayerOnePieceSingleCardProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Cards",
  rarityName: "Leader",
  sealed: false,
  productName: "Monkey.D.Luffy",
  setId: 6801,
  setCode: "OP-01",
  productId: 987650,
  setName: "Romance Dawn",
  productLineId: 68,
  productStatusId: 1,
  productLineName: "One Piece Card Game",
  customAttributes: { number: "OP01-003", releaseDate: "2022-12-02", cardType: ["Leader"] },
  formattedAttributes: {},
  skus: [{ sku: 900987650, condition: "Near Mint", variant: "Normal", language: "English" }],
  marketPrice: 2.34,
  lowestPrice: 2.01,
  lowestPriceWithShipping: 2.89,
  medianPrice: 3.5,
  listings: 25,
};

const tcgplayerOnePieceSealedProductProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Sealed Products",
  rarityName: "Sealed",
  sealed: true,
  productName: "Romance Dawn Booster Box",
  setId: 6801,
  setCode: "OP-01",
  productId: 987660,
  setName: "Romance Dawn",
  productLineId: 68,
  productStatusId: 1,
  productLineName: "One Piece Card Game",
  customAttributes: { number: "BOX", releaseDate: "2022-12-02", cardType: ["Sealed"] },
  barcode: "811039041234",
  formattedAttributes: {},
  skus: [{ sku: 900987660, condition: "Sealed", variant: "Sealed", language: "English" }],
};

const tcgplayerLorcanaSingleCardProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Cards",
  rarityName: "Rare",
  sealed: false,
  productName: "Elsa - Snow Queen",
  setId: 5010,
  setCode: "TFC",
  productId: 1005010,
  setName: "The First Chapter",
  productLineId: 71,
  productStatusId: 1,
  productLineName: "Disney Lorcana",
  customAttributes: { number: "3/204", releaseDate: "2023-08-18", cardType: ["Character"] },
  formattedAttributes: {},
  skus: [{ sku: 91005010, condition: "Near Mint", variant: "Normal", language: "English" }],
  marketPrice: 2.34,
  lowestPrice: 2.01,
  lowestPriceWithShipping: 2.89,
  medianPrice: 3.5,
  listings: 25,
};

const tcgplayerLorcanaSealedProductProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Sealed Products",
  rarityName: "Sealed",
  sealed: true,
  productName: "The First Chapter Booster Box",
  setId: 5010,
  setCode: "TFC",
  productId: 1005020,
  setName: "The First Chapter",
  productLineId: 71,
  productStatusId: 1,
  productLineName: "Disney Lorcana",
  customAttributes: { number: "BOX", releaseDate: "2023-08-18", cardType: ["Sealed"] },
  barcode: "4050368981234",
  formattedAttributes: {},
  skus: [{ sku: 91005020, condition: "Sealed", variant: "Sealed", language: "English" }],
};

const tcgplayerPokemonSealedProductProofDetail: TcgplayerAutomationProductDetail = {
  productTypeName: "Sealed Products",
  rarityName: "Sealed",
  sealed: true,
  productName: "Scarlet & Violet Elite Trainer Box",
  setId: 10001,
  setCode: "SVI",
  productId: 497105,
  setName: "Scarlet & Violet",
  productLineId: 3,
  productStatusId: 1,
  productLineName: "Pokemon",
  customAttributes: { number: "ETB", releaseDate: "2023-03-31", cardType: ["Sealed"] },
  barcode: "0820650851234",
  formattedAttributes: {},
  skus: [{ sku: 15501001, condition: "Sealed", variant: "Sealed", language: "English" }],
};

export type TcgplayerUnitConstraints = Readonly<{
  unitKey: string;
  productLineNames: readonly string[];
  productLineUrlNames: readonly string[];
  defaultProductLineName: string;
  productForm: "single-card" | "sealed-product";
}>;

export type TcgplayerSingleCardUnitConstraints = TcgplayerUnitConstraints &
  Readonly<{
    productDomain: "pokemon" | "magic" | "yugioh" | "one-piece" | "lorcana";
    discoveryLanguageCode: "en";
    productForm: "single-card";
  }>;

export const tcgplayerSingleCardUnitConstraints: readonly TcgplayerSingleCardUnitConstraints[] = Object.freeze([
  {
    unitKey: TCGPLAYER_MTG_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    productDomain: "magic",
    discoveryLanguageCode: "en",
    productLineNames: ["magic", "magic: the gathering", "magic the gathering", "mtg"],
    productLineUrlNames: ["magic", "magic-the-gathering", "mtg"],
    defaultProductLineName: "Magic",
    productForm: "single-card",
  },
  {
    unitKey: TCGPLAYER_POKEMON_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    productDomain: "pokemon",
    discoveryLanguageCode: "en",
    productLineNames: ["pokemon", "pokemon trading card game", "pokemon tcg"],
    productLineUrlNames: ["pokemon", "pokemon-tcg"],
    defaultProductLineName: "Pokemon",
    productForm: "single-card",
  },
  {
    unitKey: TCGPLAYER_YUGIOH_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    productDomain: "yugioh",
    discoveryLanguageCode: "en",
    productLineNames: ["yu-gi-oh!", "yugioh", "yu-gi-oh", "yu gi oh"],
    productLineUrlNames: ["yugioh", "yu-gi-oh"],
    defaultProductLineName: "Yu-Gi-Oh!",
    productForm: "single-card",
  },
  {
    unitKey: TCGPLAYER_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    productDomain: "one-piece",
    discoveryLanguageCode: "en",
    productLineNames: ["one piece card game", "one piece", "onepiece", "opcg"],
    productLineUrlNames: ["one-piece-card-game", "one-piece", "onepiece"],
    defaultProductLineName: "One Piece Card Game",
    productForm: "single-card",
  },
  {
    unitKey: TCGPLAYER_LORCANA_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
    productDomain: "lorcana",
    discoveryLanguageCode: "en",
    productLineNames: ["disney lorcana", "lorcana"],
    productLineUrlNames: ["disney-lorcana", "lorcana"],
    defaultProductLineName: "Disney Lorcana",
    productForm: "single-card",
  },
]);

export function constraintsForTcgplayerUnit(unitKey: string): TcgplayerUnitConstraints {
  const singleCard = tcgplayerSingleCardUnitConstraints.find((constraints) => constraints.unitKey === unitKey);
  if (singleCard) return singleCard;
  if (unitKey === TCGPLAYER_ONE_PIECE_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY) {
    return {
      unitKey,
      productLineNames: ["one piece card game", "one piece", "onepiece", "opcg"],
      productLineUrlNames: ["one-piece-card-game", "one-piece", "onepiece"],
      defaultProductLineName: "One Piece Card Game",
      productForm: "sealed-product",
    };
  }
  if (unitKey === TCGPLAYER_LORCANA_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY) {
    return {
      unitKey,
      productLineNames: ["disney lorcana", "lorcana"],
      productLineUrlNames: ["disney-lorcana", "lorcana"],
      defaultProductLineName: "Disney Lorcana",
      productForm: "sealed-product",
    };
  }
  if (unitKey === TCGPLAYER_MTG_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY) {
    return {
      unitKey,
      productLineNames: ["magic", "magic: the gathering", "magic the gathering", "mtg"],
      productLineUrlNames: ["magic", "magic-the-gathering", "mtg"],
      defaultProductLineName: "Magic",
      productForm: "sealed-product",
    };
  }
  if (unitKey === TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY) {
    return {
      unitKey,
      productLineNames: ["pokemon", "pokemon trading card game", "pokemon tcg"],
      productLineUrlNames: ["pokemon", "pokemon-tcg"],
      defaultProductLineName: "Pokemon",
      productForm: "sealed-product",
    };
  }
  throw new Error(`TCGplayer adapter does not support Catalog integration unit '${unitKey}'.`);
}

export const tcgplayerExtensionSealedProductUnitKeys = Object.freeze([
  TCGPLAYER_MTG_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
  TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
  TCGPLAYER_LORCANA_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
]);

export function tcgplayerSealedProductUnitKeyForLine(line: string): string | null {
  const normalized = line.toLowerCase();
  return (
    tcgplayerExtensionSealedProductUnitKeys.find((key) =>
      constraintsForTcgplayerUnit(key).productLineNames.includes(normalized),
    ) ?? null
  );
}

// Pure salvage mapper from e88692696a1fab8a65870c25ba5d64ce6b47eb80. Transport stays retired.
// Issue: https://github.com/chase-sets/chase-sets/issues/10040
export function buildTcgplayerAutomationSourceObservationPayload(input: {
  detail: TcgplayerSealedProductDetail;
  externalReferenceRules: readonly CatalogProviderExternalReferenceRule[];
  selectedOptionMapping: CatalogProviderSelectedOptionMapping;
  sourceUrl?: string;
  productReferenceSchema?: CatalogProviderProductReferenceSchema | null;
}): JsonObject {
  const detail = input.detail;
  const externalKey = `product:${detail.productId}`;
  const sourceUrl = input.sourceUrl ?? `https://mp-search-api.tcgplayer.com/v2/product/${detail.productId}/details`;
  const skuReferences = detail.skus.map((sku) => ({
    providerKey: "tcgplayer",
    externalKey: `sku:${sku.sku}`,
    reviewEvidence: skuReviewEvidence(detail, sku),
  }));
  const skus = detail.skus.map((sku) => {
    const selected = input.productReferenceSchema
      ? resolveCatalogProviderSelectedOptions({
          mapping: input.selectedOptionMapping,
          payload: toJsonValue(detail),
          record: toJsonValue(sku),
          productReferenceSchema: input.productReferenceSchema,
        })
      : null;
    return {
      ...sku,
      selectedOptions: selected?.resolved ? selected.selectedOptions : undefined,
      reviewEvidence: skuReviewEvidence(detail, sku, selected ?? undefined),
    };
  });
  const externalReferences = extractCatalogProviderExternalReferences({
    rules: input.externalReferenceRules,
    payload: { ...detail, skus },
  });
  const collectorNumber = tcgplayerCatalogCollectorNumber(detail);
  return {
    ...detail,
    customAttributes: { ...detail.customAttributes, number: collectorNumber ?? undefined },
    observationId: `tcgplayer_en_product_${detail.productId}`,
    externalKey,
    sourceUrl,
    sourceUpdatedAt: detail.customAttributes.releaseDate ?? null,
    sourcePayload: toJsonValue(detail),
    catalogHashMaterial: tcgplayerCatalogHashMaterial(detail),
    productForm: "sealed",
    sealedProductForm: tcgplayerSealedProductForm(detail),
    packCount: tcgplayerPackCount(detail),
    releaseYear: tcgplayerReleaseYear(detail),
    imageUrls: [],
    barcode: tcgplayerProductBarcode(detail),
    mergeIdentity: {
      tcg: normalizeTcgName(detail.productLineName),
      productLineName: detail.productLineName,
      setName: detail.setName,
      printedProductName: detail.productName,
      collectorNumber,
      languageCode: "en",
      productForm: "sealed",
      barcode: tcgplayerProductBarcode(detail),
    },
    externalCatalogItemReferences: externalReferences.externalCatalogItemReferences,
    externalProductReferences: externalReferences.externalProductReferences,
    skuReferences,
  };
}

function tcgplayerCatalogCollectorNumber(detail: TcgplayerSealedProductDetail): string | null {
  const number = detail.customAttributes.number?.trim();
  if (!number) return null;
  return normalizeTcgName(detail.productLineName) === "pokemon" ? number.replace(/\/\d+$/u, "").trim() : number;
}

function tcgplayerCatalogHashMaterial(detail: TcgplayerSealedProductDetail): JsonObject {
  return {
    productId: detail.productId,
    productName: detail.productName,
    productLineId: detail.productLineId,
    productLineName: detail.productLineName,
    productTypeName: detail.productTypeName,
    setId: detail.setId,
    setCode: detail.setCode,
    setName: detail.setName,
    rarityName: detail.rarityName,
    sealed: detail.sealed,
    productForm: "sealed",
    sealedProductForm: tcgplayerSealedProductForm(detail),
    packCount: tcgplayerPackCount(detail),
    barcode: tcgplayerProductBarcode(detail),
    productStatusId: detail.productStatusId,
    number: detail.customAttributes.number,
    releaseDate: detail.customAttributes.releaseDate,
    releaseYear: tcgplayerReleaseYear(detail),
    cardType: detail.customAttributes.cardType ? [...detail.customAttributes.cardType] : undefined,
    artist: detail.formattedAttributes?.Artist,
    skus: detail.skus.map((sku) => ({
      sku: sku.sku,
      condition: sku.condition,
      variant: sku.variant,
      language: sku.language,
    })),
  };
}

// The printed name alone decides: reading the product type too stored theme decks and fat packs as booster packs.
function tcgplayerSealedProductForm(detail: TcgplayerSealedProductDetail) {
  const normalized = detail.productName.trim().toLowerCase();
  if (/\bcase\b/u.test(normalized)) return "sealed-product";
  // A booster box is also sold as a booster display.
  if (/\bbooster (?:box|display)\b/u.test(normalized)) return "booster-box";
  if (/\bdisplay\b/u.test(normalized)) return "sealed-product";
  if (normalized.includes("booster pack")) return "booster-pack";
  // Magic sold its bundles as fat packs until 2016.
  if (normalized.includes("bundle") || normalized.includes("fat pack")) {
    return ["lorcana", "disney lorcana"].includes(normalizeTcgName(detail.productLineName))
      ? "sealed-product"
      : "bundle";
  }
  if (normalized.includes("deck")) return "deck";
  return "sealed-product";
}

function tcgplayerPackCount(detail: TcgplayerSealedProductDetail): number {
  const value = detail.customAttributes.packCount;
  const parsed = typeof value === "string" || typeof value === "number" ? Number(String(value).trim()) : null;
  if (parsed !== null && Number.isInteger(parsed) && parsed > 0) return parsed;
  const normalized = `${detail.productTypeName} ${detail.productName}`.trim().toLowerCase();
  const match = normalized.match(/\b(\d+)\s*(?:count|ct|pack|packs)\b/);
  if (match?.[1]) return Number(match[1]);
  return normalized.includes("booster box") ? 36 : 1;
}

// The release date belongs to the set, and some sets collect products from several years, so a year printed in the
// name wins. Magic core sets are the exception: they are named for the year after they came out.
function tcgplayerReleaseYear(detail: TcgplayerSealedProductDetail): number | null {
  const setYear = Number(detail.customAttributes.releaseDate?.trim().match(/^(\d{4})/)?.[1] ?? 0);
  if (!setYear) return null;
  const printedYears = new Set(detail.productName.match(/\b(?:199\d|20[0-4]\d)\b/gu)?.map(Number));
  const [printedYear] = printedYears;
  if (printedYears.size !== 1 || !printedYear) return setYear;
  const namedForNextYear = normalizeTcgName(detail.productLineName) === "magic" && printedYear === setYear + 1;
  return namedForNextYear ? setYear : printedYear;
}

function tcgplayerProductBarcode(detail: TcgplayerSealedProductDetail): string | null {
  return (
    [
      detail.gtin,
      detail.upc,
      detail.barcode,
      detail.customAttributes.gtin,
      detail.customAttributes.upc,
      detail.customAttributes.barcode,
    ]
      .map((value) => value?.trim())
      .find(Boolean) ?? null
  );
}

function skuReviewEvidence(
  detail: TcgplayerSealedProductDetail,
  sku: TcgplayerSealedProductDetail["skus"][number],
  selected?: ReturnType<typeof resolveCatalogProviderSelectedOptions>,
): JsonObject {
  const evidence: JsonObject = {
    condition: sku.condition,
    printing: sku.variant,
    language: sku.language,
    productForm: detail.sealed ? "unopened" : "single",
  };
  if (selected && !selected.resolved && selected.reviewEvidence.length > 0)
    evidence.selectedOptions = toJsonValue(selected.reviewEvidence);
  return evidence;
}

function normalizeTcgName(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (["pokemon", "pokemon tcg", "pokemon trading card game"].includes(normalized)) return "pokemon";
  if (["magic", "mtg", "magic: the gathering"].includes(normalized)) return "magic";
  return normalized;
}
