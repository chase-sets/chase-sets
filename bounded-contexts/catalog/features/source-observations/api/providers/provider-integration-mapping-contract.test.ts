import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { TcgplayerSealedProductDetail } from "../../../operator-session/domain/extension/sealed-products/contract";
import { buildTcgplayerAutomationSourceObservationPayload } from "./tcgplayer/adapter";
import { tcgplayerLorcanaSealedProductProviderProfile } from "./tcgplayer/profiles";
import { tcgplayerLorcanaSealedProductProviderProductSourceObservationMappingContract as lorcanaSealedContract } from "./tcgplayer/executable-mapping-contract";
import { requireCatalogProviderSourceObservation } from "../promotion/provider-source-observation-normalizer";
import {
  catalogProviderRequiredFixtureFlows,
  defineCatalogProviderIngestionUnitIdentityContract,
  validateCatalogProviderExecutableMappingContract,
  type CatalogProviderAliasCandidateContract,
  type CatalogProviderExecutableMappingContract,
  type CatalogProviderIngestionPurpose,
  type CatalogProviderIngestionUnitIdentityContract,
  type CatalogProviderIngestionUnitProductForm,
  type CatalogProviderMappingEvidenceOwner,
  type CatalogProviderMappingEvidenceUse,
  type CatalogProviderMappingRuntimeFunctionKey,
  type CatalogProviderMappingValueExpression,
} from "./provider-integration-mapping-contract";

describe("TCGplayer Lorcana sealed mapping", () => {
  function build(detail: TcgplayerSealedProductDetail) {
    return buildTcgplayerAutomationSourceObservationPayload({
      detail,
      externalReferenceRules: tcgplayerLorcanaSealedProductProviderProfile.externalReferenceExtractionRules.rules,
      selectedOptionMapping: tcgplayerLorcanaSealedProductProviderProfile.selectedOptionMapping,
    });
  }

  async function fixture(flow: string): Promise<JsonObject> {
    return JSON.parse(
      await readFile(new URL(`../__fixtures__/tcgplayer-lorcana-sealed-product/${flow}.json`, import.meta.url), "utf8"),
    );
  }

  it.each(catalogProviderRequiredFixtureFlows)(
    "keeps the %s fixture equivalent to the executable mapper",
    async (flow) => {
      const payload = await fixture(flow);
      const rebuilt = build(payload.sourcePayload as TcgplayerSealedProductDetail);
      expect(JSON.parse(JSON.stringify(rebuilt))).toEqual(payload);
      const observation = requireCatalogProviderSourceObservation({
        contract: lorcanaSealedContract,
        payload,
        observedAt: "2026-11-15T00:00:00.000Z",
      });
      expect(observation.normalized).toMatchObject({
        kind: "lorcana-sealed-product",
        tcg: "lorcana",
        productLineName: "Disney Lorcana",
      });
      expect(["booster-pack", "booster-box", "starter-deck", "gift-set", "trove", "deck", "sealed-product"]).toContain(
        observation.normalized.sealedProductForm,
      );
      expect(observation.normalized.sealedProductForm).not.toBe("bundle");
      expect(validateCatalogProviderExecutableMappingContract(lorcanaSealedContract)).toEqual([]);
    },
  );

  it.each([
    ["Booster Pack", "booster-pack"],
    ["Booster Box", "booster-box"],
    ["Starter Deck", "starter-deck"],
    ["Deck", "sealed-product"],
    ["Bundle", "sealed-product"],
    ["Gift Set", "gift-set"],
    ["Illumineer's Trove", "trove"],
  ])("maps a %s detail into the Lorcana closed form set", async (productName, sealedProductForm) => {
    const detail = (await fixture("normal")).sourcePayload as TcgplayerSealedProductDetail;
    const payload = build({ ...detail, productName });
    const observation = requireCatalogProviderSourceObservation({
      contract: lorcanaSealedContract,
      payload,
      observedAt: "2026-11-15T00:00:00.000Z",
    });
    expect(observation.normalized.sealedProductForm).toBe(sealedProductForm);
  });

  it.each([
    ["Time Spiral - Booster Box", "booster-box"],
    ["Time Spiral - Booster Pack", "booster-pack"],
    ["Time Spiral - Fat Pack", "sealed-product"],
    ["Time Spiral Theme Deck - Fun With Fungus", "theme-deck"],
    ["Universes Beyond: Assassin's Creed - Bundle", "bundle"],
    ["Universes Beyond: Assassin's Creed - Bundle Case", "sealed-product"],
    ["Bloomburrow - Gift Bundle", "sealed-product"],
    ["Phyrexia: All Will Be One - Bundle: Compleat Edition", "sealed-product"],
    ["Prismatic Evolutions Booster Bundle", "bundle"],
    ["Fallout Commander Deck Bundle", "sealed-product"],
    ["Kamigawa: Neon Dynasty Commander Deck - Buckle Up", "commander-deck"],
    ["Universes Beyond: Fallout - Hail, Caesar Commander Deck", "commander-deck"],
    ["Starter Commander Deck - Token Triumph", "commander-deck"],
    ["Modern Horizons 3 Commander Deck Display", "sealed-product"],
    ["Warhammer 40,000 Commander Deck - Necron Dynasties (Collector's Edition)", "sealed-product"],
    ["Universes Beyond: Assassin's Creed - Starter Kit", "starter-kit"],
    ["Universes Beyond: Assassin's Creed - Starter Kit Case", "sealed-product"],
    ["Disney Lorcana: The First Chapter Starter Deck (Amber & Amethyst)", "starter-deck"],
    ["Disney Lorcana: The First Chapter Starter Deck Display", "sealed-product"],
    ["Disney Lorcana: The First Chapter Starter Blister Bundle", "sealed-product"],
    ["Disney Lorcana: The First Chapter Starter Deck Blister", "sealed-product"],
    ["Disney Lorcana: Two-Player Starter Deck", "sealed-product"],
    ["Disney Lorcana: The First Chapter Illumineer's Trove", "trove"],
    ["Disney Lorcana: The First Chapter Illumineer's Trove Case", "sealed-product"],
    ["Disney Lorcana: The First Chapter Gift Set", "gift-set"],
    ["Time Spiral Tournament Pack", "sealed-product"],
    ["Time Spiral Tournament Pack Display", "sealed-product"],
    ["Time Spiral - Booster Box Case", "sealed-product"],
    ["Bloomburrow - Play Booster Display", "booster-box"],
    ["Bloomburrow - Play Booster Display Case", "sealed-product"],
    ["The First Chapter Booster Pack Art Bundle [Set of 3]", "sealed-product"],
    ["The First Chapter Starter Deck [Set of 3]", "sealed-product"],
    ["Magic 2011 (M11) - 3x Booster Packs (draft set)", "sealed-product"],
    ["Dominaria - Planeswalker Deck [Teferi]", "sealed-product"],
    ["Magic 2011 (M11) - Booster Packs (draft set)", "sealed-product"],
    ["Bloomburrow - Play Booster Display (36 Booster Packs)", "booster-box"],
    ["Bloomburrow - Play Booster Pack (1x)", "booster-pack"],
    ["Bloomburrow - Play Booster Box (36 Packs)", "booster-box"],
    ["Time Spiral - Booster Box Cases", "sealed-product"],
    ["Time Spiral - Booster Boxes", "sealed-product"],
    ["Bloomburrow - Play Booster Displays", "sealed-product"],
    ["Modern Horizons 3 Commander Deck Displays", "sealed-product"],
    ["Modern Horizons 3 Commander Deck Cases", "sealed-product"],
    ["Disney Lorcana: The First Chapter Starter Deck Displays", "sealed-product"],
    ["Time Spiral - Theme Deck Box", "sealed-product"],
    ["Bloomburrow - Play Booster Pack 10-Count", "sealed-product"],
    ["Bloomburrow - 3-Count Booster Pack", "sealed-product"],
    ["Bloomburrow - Booster Pack (10 ct)", "sealed-product"],
    ["Bloomburrow - Play Booster Pack 10-Pack", "sealed-product"],
    ["Bloomburrow - Three Pack Play Booster Pack", "sealed-product"],
    ["Bloomburrow - Play Booster Pack (3 Packs)", "sealed-product"],
    ["Bloomburrow - Play Booster Pack x3", "sealed-product"],
    ["Bloomburrow - Play Booster Pack Lot of 4", "sealed-product"],
    ["Bloomburrow - Play Booster Pack Bundle", "sealed-product"],
    ["Bloomburrow - Play Booster Pack Blister", "sealed-product"],
    ["Bloomburrow - Booster Box 6-Count", "sealed-product"],
    ["Commander Deck 4-Pack", "sealed-product"],
    ["Bloomburrow - Collector Booster Display", "collector-booster-box"],
    ["Bloomburrow - Collector Booster Box", "collector-booster-box"],
    ["Bloomburrow - Collector Booster Display Case", "sealed-product"],
    ["Bloomburrow - Collector Booster Displays", "sealed-product"],
    ["Bloomburrow - Collector Booster Box 6-Count", "sealed-product"],
    ["Universes Beyond: Assassin's Creed - Collector Booster Display Master Case", "sealed-product"],
    ["Universes Beyond: Assassin's Creed - Collector Booster Omega Pack", "sealed-product"],
    // Four large packs in a far larger box.
    ["Commander Masters - Collector Booster Display", "sealed-product"],
    ["Double Masters 2022 - Collector Booster Box", "sealed-product"],
    ["Commander Masters - Collector Booster Pack", "sealed-product"],
    ["Commander Masters - Set Booster Display", "booster-box"],
    ["Double Masters - Draft Booster Pack", "booster-pack"],
    // The maker repeats a bundle's size for these, so theirs is not known.
    ["Foundations Commander Deck - Keen Engineering", "sealed-product"],
    ["Bloomburrow - Starter Kit", "sealed-product"],
    ["Starter Kit 2023", "sealed-product"],
    ["2023 Starter Kit", "sealed-product"],
    ["2022 Starter Kit", "starter-kit"],
    ["Bloomburrow Commander Deck - Animated Army", "commander-deck"],
    ["Bloomburrow - Collector Booster Pack", "booster-pack"],
    ["Foundations Jumpstart - Booster Display", "sealed-product"],
    ["Universes Beyond: Assassin's Creed - Beyond Booster Display", "sealed-product"],
    ["Universes Beyond: Fallout - Booster Pack", "booster-pack"],
    ["Core Set 2021 - Draft Booster Pack", "booster-pack"],
    ["Half Booster Box", "sealed-product"],
  ])("names the form of %s from its printed name, not its product type", async (productName, sealedProductForm) => {
    const detail = (await fixture("normal")).sourcePayload as TcgplayerSealedProductDetail;
    for (const productTypeName of ["Sealed Products", "Magic Booster Pack", "Magic Deck Pack"]) {
      expect(
        build({ ...detail, productName, productTypeName, productLineName: "Magic: The Gathering" }).sealedProductForm,
      ).toBe(sealedProductForm);
    }
  });

  it.each([
    ["Disney Lorcana: D23 Collection - 2026", "2022-09-09", 2026],
    ["Disney Lorcana: D23 Collection - 2023", "2022-09-09", 2023],
    ["Disney Lorcana: D23 Collection - 2024", "2022-09-09", 2024],
    ["D23 Expo Promo Set - 2022", "2022-09-09", 2022],
    // Magic core sets are named for the year after they came out.
    ["Magic 2010 (M10) - Booster Box", "2009-07-17", 2009, "Magic"],
    ["Pro Tour Collector Set 1996", "1997-05-01", 1996, "Magic"],
    ["Booster Box", "2023-08-18", 2023],
    ["World Championship Decks 1996 and 1998", "1997-08-01", 1997],
    ["Warhammer 40,000 Commander Deck", "2022-10-07", 2022],
    ["Card House Box 120125", "2023-08-18", 2023],
    ["D23 Collection - 2026", undefined, null],
  ])(
    "dates %s from a set released %s as %s",
    async (productName, releaseDate, releaseYear, productLineName?: string) => {
      const detail = (await fixture("normal")).sourcePayload as TcgplayerSealedProductDetail;
      const customAttributes = { ...detail.customAttributes, releaseDate };
      const payload = build({
        ...detail,
        ...(productLineName ? { productLineName } : {}),
        productName,
        customAttributes,
      });
      expect(payload.releaseYear).toBe(releaseYear);
      expect((payload.catalogHashMaterial as JsonObject).releaseYear).toBe(releaseYear);
    },
  );

  it("retains a genuinely stale source timestamp and a partial payload without a release date", async () => {
    const normal = await fixture("normal");
    const stale = await fixture("stale");
    const partial = await fixture("partial");
    expect(Date.parse(String(stale.sourceUpdatedAt))).toBeLessThan(Date.parse(String(normal.sourceUpdatedAt)));
    expect(partial.sourceUpdatedAt).toBeNull();
    expect(
      requireCatalogProviderSourceObservation({
        contract: lorcanaSealedContract,
        payload: partial,
        observedAt: "2026-11-15T00:00:00.000Z",
      }).normalized.releaseDate,
    ).toBeNull();
  });

  it.each(["Magic: The Gathering", "Pokemon"])(
    "keeps bundle classification for %s unchanged",
    async (productLineName) => {
      const detail = (await fixture("normal")).sourcePayload as TcgplayerSealedProductDetail;
      expect(build({ ...detail, productName: "Bundle", productLineName }).sealedProductForm).toBe("bundle");
    },
  );
});

describe("provider integration executable mapping contract", () => {
  it("represents the existing TCGdex Pokemon mapping without live provider calls", () => {
    const contract = tcgdexContract();

    expect(validateCatalogProviderExecutableMappingContract(contract)).toEqual([]);
    expect(contract.connector).toMatchObject({
      kind: "tcgdex-json",
      transportOwns: ["domains", "endpoint-paths", "raw-provider-parse"],
    });
    expect(contract.normalizedObservation.outputKind).toBe("pokemon-card");
    expect(contract.externalReferences).toContainEqual(
      expect.objectContaining({
        target: "catalog-item-reference",
        providerKey: "tcgplayer",
        externalKeyPrefix: "product:",
      }),
    );
    expect(contract.nonGoals).toContain("no-pricing-facts-as-catalog-truth");
  });

  it("represents TCGplayer automation Product IDs and SKU evidence without importing price or seller truth", () => {
    const contract = tcgplayerContract();

    expect(validateCatalogProviderExecutableMappingContract(contract)).toEqual([]);
    expect(contract.sourceContract).toMatchObject({
      repository: "todd-skelton/tcgplayer-automation-app",
      commit: "bf42aa8",
    });
    expect(contract.externalReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "catalog-item-reference",
          providerKey: "tcgplayer",
          externalKeyPrefix: "product:",
        }),
        expect.objectContaining({
          target: "product-reference",
          providerKey: "tcgplayer",
          externalKeyPrefix: "sku:",
        }),
      ]),
    );
    expect(contract.normalizedObservation.hashMaterial.map((expression) => expression.owner)).not.toEqual(
      expect.arrayContaining(["pricing-signal", "inventory-signal"]),
    );
  });

  it("represents Scrydex/Scryfall-style Magic card-print evidence as duplicate-prevention data", () => {
    const contract = scrydexContract();

    expect(validateCatalogProviderExecutableMappingContract(contract)).toEqual([]);
    expect(contract.providerKey).toBe("scrydex");
    expect(contract.normalizedObservation.outputKind).toBe("magic-card-print");
    expect(contract.externalReferences).toContainEqual(
      expect.objectContaining({
        target: "catalog-item-reference",
        providerKey: "tcgplayer",
        externalKeyPrefix: "product:",
      }),
    );
    expect(contract.duplicatePrevention.exactExternalCatalogItemReferencesFirst).toBe(true);
    expect(contract.promotionCommandPlan.requiresReview).toBe(true);
  });

  it("represents Magic ingestion-unit identities as contract data without provider runtime branches", () => {
    const identities = [
      ingestionUnit("mtgjson", "set", "reference-data"),
      ingestionUnit("mtgjson", "single-card", "reference-data"),
      ingestionUnit("scryfall", "single-card", "image-evidence"),
      ingestionUnit("scryfall", "single-card", "source-observation-import"),
      ingestionUnit("tcgplayer", "single-card", "source-observation-import"),
      ingestionUnit("tcgplayer", "sealed-product", "source-observation-import"),
    ];

    expect(identities.map((identity) => identity.unitKey)).toEqual([
      "mtgjson:mtg:set:reference-data",
      "mtgjson:mtg:single-card:reference-data",
      "scryfall:mtg:single-card:image-evidence",
      "scryfall:mtg:single-card:source-observation-import",
      "tcgplayer:mtg:single-card:source-observation-import",
      "tcgplayer:mtg:sealed-product:source-observation-import",
    ]);

    for (const identity of identities) {
      expect(validateCatalogProviderExecutableMappingContract(identityOnlyContract(identity))).toEqual([]);
    }
  });

  it("represents Yu-Gi-Oh ingestion-unit identities without product-line-specific importer branches", () => {
    const identities = [
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "ygoprodeck",
        productDomain: "yugioh",
        productForm: "single-card",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "ygojson",
        productDomain: "yugioh",
        productForm: "set",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "ygojson",
        productDomain: "yugioh",
        productForm: "pack",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "tcgplayer",
        productDomain: "yugioh",
        productForm: "single-card",
        ingestionPurpose: "source-observation-import",
      }),
    ];

    expect(identities.map((identity) => identity.unitKey)).toEqual([
      "ygoprodeck:yugioh:single-card:reference-data",
      "ygojson:yugioh:set:reference-data",
      "ygojson:yugioh:pack:reference-data",
      "tcgplayer:yugioh:single-card:source-observation-import",
    ]);

    for (const identity of identities) {
      expect(validateCatalogProviderExecutableMappingContract(identityOnlyContract(identity))).toEqual([]);
    }
  });

  it("represents One Piece ingestion-unit identities without product-line-specific importer branches", () => {
    const identities = [
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "scrydex",
        productDomain: "one-piece",
        productForm: "single-card",
        ingestionPurpose: "source-observation-import",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "scrydex",
        productDomain: "one-piece",
        productForm: "set",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "scrydex",
        productDomain: "one-piece",
        productForm: "sealed-product",
        ingestionPurpose: "source-observation-import",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "tcgplayer",
        productDomain: "one-piece",
        productForm: "single-card",
        ingestionPurpose: "source-observation-import",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "tcgplayer",
        productDomain: "one-piece",
        productForm: "sealed-product",
        ingestionPurpose: "source-observation-import",
      }),
    ];

    expect(identities.map((identity) => identity.unitKey)).toEqual([
      "scrydex:one-piece:single-card:source-observation-import",
      "scrydex:one-piece:set:reference-data",
      "scrydex:one-piece:sealed-product:source-observation-import",
      "tcgplayer:one-piece:single-card:source-observation-import",
      "tcgplayer:one-piece:sealed-product:source-observation-import",
    ]);

    for (const identity of identities) {
      expect(validateCatalogProviderExecutableMappingContract(identityOnlyContract(identity))).toEqual([]);
    }
  });

  it("represents Lorcana ingestion-unit identities without product-line-specific importer branches", () => {
    const identities = [
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "lorcanajson",
        productDomain: "lorcana",
        productForm: "single-card",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "lorcanajson",
        productDomain: "lorcana",
        productForm: "set",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "lorcast",
        productDomain: "lorcana",
        productForm: "single-card",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "lorcast",
        productDomain: "lorcana",
        productForm: "set",
        ingestionPurpose: "reference-data",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "scrydex",
        productDomain: "lorcana",
        productForm: "single-card",
        ingestionPurpose: "source-observation-import",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "tcgplayer",
        productDomain: "lorcana",
        productForm: "single-card",
        ingestionPurpose: "source-observation-import",
      }),
      defineCatalogProviderIngestionUnitIdentityContract({
        providerKey: "tcgplayer",
        productDomain: "lorcana",
        productForm: "sealed-product",
        ingestionPurpose: "source-observation-import",
      }),
    ];

    expect(identities.map((identity) => identity.unitKey)).toEqual([
      "lorcanajson:lorcana:single-card:reference-data",
      "lorcanajson:lorcana:set:reference-data",
      "lorcast:lorcana:single-card:reference-data",
      "lorcast:lorcana:set:reference-data",
      "scrydex:lorcana:single-card:source-observation-import",
      "tcgplayer:lorcana:single-card:source-observation-import",
      "tcgplayer:lorcana:sealed-product:source-observation-import",
    ]);

    for (const identity of identities) {
      expect(validateCatalogProviderExecutableMappingContract(identityOnlyContract(identity))).toEqual([]);
    }
  });

  it("flags missing fixture coverage and unsafe cross-context leakage", () => {
    const invalidContract: CatalogProviderExecutableMappingContract = {
      ...tcgplayerContract(),
      profileVersion: "",
      fixtures: {
        fixtureRoot: "bounded-contexts/catalog/features/source-observations/api/fixtures/tcgplayer",
        coveredFlows: ["normal"],
        liveProviderCallsAllowed: false,
      },
      normalizedObservation: {
        ...tcgplayerContract().normalizedObservation,
        hashMaterial: [
          expr("marketPrice", "pricing-signal", ["hash-material"], {
            redaction: "price",
          }),
          expr("auth.cookie", "catalog-truth", ["normalized-observation"], {
            redaction: "secret",
          }),
        ],
      },
    };

    expect(validateCatalogProviderExecutableMappingContract(invalidContract)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-profile-version", path: "profileVersion" }),
        expect.objectContaining({ code: "missing-fixture-flow", diagnosticText: expect.stringContaining("partial") }),
        expect.objectContaining({ code: "unsafe-owner-for-catalog-use" }),
        expect.objectContaining({ code: "secret-used-as-catalog-fact" }),
      ]),
    );
  });

  it("flags ingestion-unit contract identities that do not match their key or provider", () => {
    const contract: CatalogProviderExecutableMappingContract = {
      ...identityOnlyContract(ingestionUnit("mtgjson", "single-card", "reference-data")),
      providerKey: "scryfall",
      ingestionUnitIdentity: {
        ...ingestionUnit("mtgjson", "single-card", "reference-data"),
        unitKey: "mtgjson:mtg:set:reference-data",
      },
    };

    expect(validateCatalogProviderExecutableMappingContract(contract)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "ingestion-unit-provider-mismatch" }),
        expect.objectContaining({ code: "ingestion-unit-key-mismatch" }),
      ]),
    );
  });

  it("keeps existing profiles without alias candidate support valid", () => {
    const contract = tcgdexContract();

    expect(contract.aliasCandidates).toBeUndefined();
    expect(validateCatalogProviderExecutableMappingContract(contract)).toEqual([]);
  });

  it("accepts a governed official-equivalent alias candidate extraction without provider runtime branches", () => {
    const contract: CatalogProviderExecutableMappingContract = {
      ...tcgdexContract(),
      aliasCandidates: [
        // Positive extraction: an English official equivalent resolved from a
        // governed same-id localized endpoint, supported by the shared record id.
        aliasCandidate({
          aliasCandidateKey: "english-official-equivalent",
          target: { kind: "catalog-item", catalogItemFieldKey: "card-name" },
          aliasType: "official-equivalent",
          aliasText: aliasExpr("name"),
          aliasLanguage: { kind: "static", languageCode: "en" },
          sourceLanguage: { kind: "path", path: "language", required: true },
          confidencePolicy: {
            sourceCategory: "provider-same-id-localized-endpoint",
            reviewPolicy: "always-review",
          },
          evidence: aliasExpr("id"),
          missingEvidencePolicy: "diagnostic",
          unknownAliasTextPolicy: "omit",
        }),
        // Lookup / missing-evidence review path: a provider-localized name held
        // for review, surfaced as review evidence when no backing id is present.
        aliasCandidate({
          aliasCandidateKey: "provider-localized-name",
          target: { kind: "catalog-item", catalogItemFieldKey: "card-name" },
          aliasType: "provider-localized-name",
          aliasText: aliasExpr("name"),
          aliasLanguage: { kind: "path", path: "language", required: true },
          confidencePolicy: { sourceCategory: "provider-localized-name", reviewPolicy: "always-review" },
          evidence: aliasExpr("id"),
          missingEvidencePolicy: "review-evidence",
          unknownAliasTextPolicy: "omit",
        }),
        // Reference-record alias: a set-equivalent from a curated mapping that
        // is eligible for governed auto-accept.
        aliasCandidate({
          aliasCandidateKey: "japanese-set-equivalent",
          target: { kind: "reference-record", referenceTypeKey: "expansion" },
          aliasType: "set-equivalent",
          aliasText: aliasExpr("set.name"),
          aliasLanguage: { kind: "static", languageCode: "ja" },
          confidencePolicy: { sourceCategory: "curated-operator-mapping", reviewPolicy: "governed-auto-accept" },
          evidence: aliasExpr("set.id"),
          missingEvidencePolicy: "diagnostic",
          unknownAliasTextPolicy: "diagnostic",
        }),
      ],
    };

    expect(validateCatalogProviderExecutableMappingContract(contract)).toEqual([]);
  });

  it("flags missing alias text, invalid type, invalid language, invalid target, and unsupported confidence policy", () => {
    const contract: CatalogProviderExecutableMappingContract = {
      ...tcgdexContract(),
      aliasCandidates: [
        // Missing alias text (empty path).
        aliasCandidate({
          aliasCandidateKey: "missing-text",
          target: { kind: "catalog-item", catalogItemFieldKey: "card-name" },
          aliasType: "literal-translation",
          aliasText: aliasExpr(""),
          aliasLanguage: { kind: "static", languageCode: "fr" },
          confidencePolicy: { sourceCategory: "machine-translation", reviewPolicy: "always-review" },
          evidence: aliasExpr("id"),
          missingEvidencePolicy: "review-evidence",
          unknownAliasTextPolicy: "omit",
        }),
        // Invalid alias type.
        aliasCandidate({
          aliasCandidateKey: "invalid-type",
          target: { kind: "catalog-item", catalogItemFieldKey: "card-name" },
          aliasType: "not-a-real-type" as CatalogProviderAliasCandidateContract["aliasType"],
          aliasText: aliasExpr("name"),
          aliasLanguage: { kind: "static", languageCode: "fr" },
          confidencePolicy: { sourceCategory: "machine-translation", reviewPolicy: "always-review" },
          evidence: aliasExpr("id"),
          missingEvidencePolicy: "review-evidence",
          unknownAliasTextPolicy: "omit",
        }),
        // Invalid language: Indonesian `id` used as an English official equivalent.
        aliasCandidate({
          aliasCandidateKey: "indonesian-as-english",
          target: { kind: "catalog-item", catalogItemFieldKey: "card-name" },
          aliasType: "official-equivalent",
          aliasText: aliasExpr("name"),
          aliasLanguage: { kind: "static", languageCode: "id" },
          confidencePolicy: { sourceCategory: "official-english-source", reviewPolicy: "governed-auto-accept" },
          evidence: aliasExpr("id"),
          missingEvidencePolicy: "diagnostic",
          unknownAliasTextPolicy: "omit",
        }),
        // Invalid target: a set-equivalent (reference-level) pointed at a Catalog Item.
        aliasCandidate({
          aliasCandidateKey: "set-equivalent-on-item",
          target: { kind: "catalog-item", catalogItemFieldKey: "card-name" },
          aliasType: "set-equivalent",
          aliasText: aliasExpr("set.name"),
          aliasLanguage: { kind: "static", languageCode: "ja" },
          confidencePolicy: { sourceCategory: "curated-operator-mapping", reviewPolicy: "governed-auto-accept" },
          evidence: aliasExpr("set.id"),
          missingEvidencePolicy: "diagnostic",
          unknownAliasTextPolicy: "diagnostic",
        }),
        // Unsupported confidence policy: machine translation can never auto-accept.
        aliasCandidate({
          aliasCandidateKey: "machine-auto-accept",
          target: { kind: "catalog-item", catalogItemFieldKey: "card-name" },
          aliasType: "generated-translation",
          aliasText: aliasExpr("name"),
          aliasLanguage: { kind: "static", languageCode: "fr" },
          confidencePolicy: { sourceCategory: "machine-translation", reviewPolicy: "governed-auto-accept" },
          evidence: aliasExpr("id"),
          missingEvidencePolicy: "review-evidence",
          unknownAliasTextPolicy: "omit",
        }),
      ],
    };

    const diagnostics = validateCatalogProviderExecutableMappingContract(contract);

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "alias-candidate-missing-text", path: "aliasCandidates.0.aliasText" }),
        expect.objectContaining({ code: "alias-candidate-invalid-type", path: "aliasCandidates.1.aliasType" }),
        expect.objectContaining({
          code: "alias-candidate-invalid-language",
          path: "aliasCandidates.2.aliasLanguage.languageCode",
        }),
        expect.objectContaining({ code: "alias-candidate-invalid-target", path: "aliasCandidates.3.target" }),
        expect.objectContaining({
          code: "alias-candidate-unsupported-confidence-policy",
          path: "aliasCandidates.4.confidencePolicy.reviewPolicy",
        }),
      ]),
    );
  });
});

function tcgdexContract(): CatalogProviderExecutableMappingContract {
  return {
    providerKey: "tcgdex",
    profileKey: "tcgdex-pokemon-tcg",
    displayName: "TCGdex Pokemon TCG",
    profileVersion: "2026.06.02",
    lifecycle: "active",
    sourceContract: {
      owner: "Catalog",
      repository: null,
      commit: null,
      documentPath: "bounded-contexts/catalog/docs/provider-integration-profiles.md",
      fixtureSetVersion: "tcgdex-pokemon-v1",
    },
    connector: {
      kind: "tcgdex-json",
      transportOwns: ["domains", "endpoint-paths", "raw-provider-parse"],
      mappingOwns: [
        "normalized-observation",
        "hash-material",
        "merge-identity",
        "external-reference",
        "reference-hierarchy",
        "promotion-command",
      ],
    },
    fixtures: fixtureContract("tcgdex"),
    normalizedObservation: {
      outputKind: "pokemon-card",
      languageCode: expr("language", "catalog-truth", ["normalized-observation", "hash-material"]),
      fields: {
        cardName: expr("name", "catalog-truth", ["normalized-observation", "hash-material", "promotion-command"]),
        cardNumber: expr("localId", "catalog-truth", ["normalized-observation", "hash-material", "merge-identity"]),
        expansionId: expr("set.id", "external-reference", ["normalized-observation", "reference-hierarchy"]),
        variant: namedExpr("tcgdex-card-variant-expander", "catalog-truth", [
          "normalized-observation",
          "hash-material",
          "merge-identity",
        ]),
      },
      hashMaterial: [
        expr("id", "external-reference", ["hash-material"]),
        expr("name", "catalog-truth", ["hash-material"]),
        expr("localId", "catalog-truth", ["hash-material"]),
      ],
      mergeIdentity: [
        expr("set.id", "external-reference", ["merge-identity"]),
        expr("localId", "catalog-truth", ["merge-identity"]),
        expr("name", "catalog-truth", ["merge-identity"]),
      ],
    },
    externalReferences: [
      {
        target: "catalog-item-reference",
        providerKey: "tcgplayer",
        externalKeyPrefix: "product:",
        source: namedExpr("tcgdex-marketplace-reference-extractor", "external-reference", ["external-reference"]),
        ambiguityPolicy: "skip-reference",
      },
    ],
    referenceHierarchy: [
      {
        targetTypeKey: "expansion",
        providerAttributeKey: "tcgdex-set-id",
        referenceRecordKey: expr("set.id", "external-reference", ["reference-hierarchy"]),
        parent: {
          targetTypeKey: "series",
          providerAttributeKey: "tcgdex-series-id",
          referenceRecordKey: expr("set.series.id", "external-reference", ["reference-hierarchy"]),
        },
      },
    ],
    duplicatePrevention: duplicatePrevention(),
    promotionCommandPlan: pokemonPromotionPlan(),
    nonGoals: nonGoals(),
  };
}

function tcgplayerContract(): CatalogProviderExecutableMappingContract {
  return {
    providerKey: "tcgplayer",
    profileKey: "tcgplayer-automation-pokemon",
    displayName: "TCGplayer Automation Pokemon",
    profileVersion: "2026.06.02",
    lifecycle: "test",
    sourceContract: {
      owner: "Catalog",
      repository: "todd-skelton/tcgplayer-automation-app",
      commit: "bf42aa8",
      documentPath: "bounded-contexts/catalog/docs/tcgplayer-automation-client-contract.md",
      fixtureSetVersion: "tcgplayer-automation-v1",
    },
    connector: {
      kind: "tcgplayer-automation-client",
      transportOwns: ["auth", "domains", "endpoint-paths", "pagination", "throttling", "raw-provider-parse"],
      mappingOwns: [
        "normalized-observation",
        "hash-material",
        "merge-identity",
        "external-reference",
        "selected-option",
        "reference-hierarchy",
        "promotion-command",
      ],
    },
    fixtures: fixtureContract("tcgplayer"),
    normalizedObservation: {
      outputKind: "provider-product",
      languageCode: constantExpr("en", "catalog-truth", ["normalized-observation", "hash-material"]),
      fields: {
        providerProductId: expr("productId", "external-reference", ["normalized-observation", "hash-material"]),
        productName: expr("productName", "catalog-truth", ["normalized-observation", "hash-material"]),
        setName: expr("setName", "catalog-truth", ["normalized-observation", "hash-material", "merge-identity"]),
        collectorNumber: expr("customAttributes.number", "catalog-truth", ["normalized-observation", "merge-identity"]),
      },
      hashMaterial: [
        expr("productId", "external-reference", ["hash-material"]),
        expr("productName", "catalog-truth", ["hash-material"]),
        expr("setName", "catalog-truth", ["hash-material"]),
        expr("skus", "catalog-merge-evidence", ["hash-material"]),
      ],
      mergeIdentity: [
        expr("productLineName", "catalog-merge-evidence", ["merge-identity"]),
        expr("setName", "catalog-truth", ["merge-identity"]),
        expr("productName", "catalog-truth", ["merge-identity"]),
        expr("customAttributes.number", "catalog-truth", ["merge-identity"]),
      ],
    },
    externalReferences: [
      {
        target: "catalog-item-reference",
        providerKey: "tcgplayer",
        externalKeyPrefix: "product:",
        source: expr("productId", "external-reference", ["external-reference"]),
        ambiguityPolicy: "diagnostic",
      },
      {
        target: "product-reference",
        providerKey: "tcgplayer",
        externalKeyPrefix: "sku:",
        source: expr("skus.sku", "external-reference", ["external-reference"]),
        selectedOptions: {
          missingOrUnknownOptionPolicy: "leave-unmapped-review-evidence",
          dimensions: [
            optionDimension("condition", "skus.condition"),
            optionDimension("printing", "skus.variant"),
            optionDimension("language", "skus.language"),
            optionDimension("product-form", "sealed"),
          ],
        },
        ambiguityPolicy: "review-evidence",
      },
    ],
    referenceHierarchy: [
      {
        targetTypeKey: "expansion",
        providerAttributeKey: "tcgplayer-set-name",
        referenceRecordKey: expr("setName", "catalog-truth", ["reference-hierarchy"]),
      },
    ],
    duplicatePrevention: duplicatePrevention(),
    promotionCommandPlan: pokemonPromotionPlan(),
    nonGoals: nonGoals(),
  };
}

function scrydexContract(): CatalogProviderExecutableMappingContract {
  return {
    ...tcgplayerContract(),
    providerKey: "scrydex",
    profileKey: "scrydex-pokemon-proof",
    displayName: "Scrydex Pokemon Proof",
    lifecycle: "draft",
    sourceContract: {
      owner: "Catalog",
      repository: null,
      commit: null,
      documentPath: "bounded-contexts/catalog/docs/provider-integration-mapping-contract.md",
      fixtureSetVersion: "scrydex-proof-v1",
    },
    connector: {
      kind: "scrydex-json",
      transportOwns: ["domains", "endpoint-paths", "raw-provider-parse"],
      mappingOwns: [
        "normalized-observation",
        "hash-material",
        "merge-identity",
        "external-reference",
        "promotion-command",
      ],
    },
    normalizedObservation: {
      ...tcgplayerContract().normalizedObservation,
      outputKind: "magic-card-print",
      fields: {
        tcg: constantExpr("magic", "catalog-truth", ["normalized-observation"]),
        name: expr("name", "catalog-truth", ["normalized-observation", "hash-material"]),
        setCode: expr("set.code", "catalog-truth", ["normalized-observation", "hash-material", "merge-identity"]),
        setName: expr("set.name", "catalog-truth", ["normalized-observation", "hash-material", "merge-identity"]),
        cardNumber: expr("collector_number", "catalog-truth", [
          "normalized-observation",
          "hash-material",
          "merge-identity",
        ]),
        tcgplayerId: expr("tcgplayer_id", "external-reference", ["external-reference", "merge-identity"]),
      },
      hashMaterial: [
        expr("id", "external-reference", ["hash-material"]),
        expr("name", "catalog-truth", ["hash-material"]),
        expr("set.name", "catalog-truth", ["hash-material"]),
        expr("tcgplayer_id", "external-reference", ["hash-material"]),
      ],
      mergeIdentity: [
        expr("set.name", "catalog-truth", ["merge-identity"]),
        expr("collector_number", "catalog-truth", ["merge-identity"]),
        expr("name", "catalog-truth", ["merge-identity"]),
        expr("tcgplayer_id", "external-reference", ["merge-identity"]),
      ],
    },
    externalReferences: [
      {
        target: "catalog-item-reference",
        providerKey: "tcgplayer",
        externalKeyPrefix: "product:",
        source: expr("tcgplayer_id", "external-reference", ["external-reference"]),
        ambiguityPolicy: "diagnostic",
      },
    ],
  };
}

function fixtureContract(providerKey: string): CatalogProviderExecutableMappingContract["fixtures"] {
  return {
    fixtureRoot: `bounded-contexts/catalog/features/source-observations/api/fixtures/${providerKey}`,
    coveredFlows: catalogProviderRequiredFixtureFlows,
    liveProviderCallsAllowed: false,
  };
}

function ingestionUnit(
  providerKey: string,
  productForm: CatalogProviderIngestionUnitProductForm,
  ingestionPurpose: CatalogProviderIngestionPurpose,
): CatalogProviderIngestionUnitIdentityContract {
  return defineCatalogProviderIngestionUnitIdentityContract({
    providerKey,
    productDomain: "mtg",
    productForm,
    ingestionPurpose,
  });
}

function identityOnlyContract(
  identity: CatalogProviderIngestionUnitIdentityContract,
): CatalogProviderExecutableMappingContract {
  return {
    providerKey: identity.providerKey,
    profileKey: identity.unitKey,
    displayName: identity.unitKey,
    profileVersion: "2026.06.19",
    ingestionUnitIdentity: identity,
    lifecycle: "draft",
    sourceContract: {
      owner: "Catalog",
      repository: null,
      commit: null,
      documentPath: "bounded-contexts/catalog/docs/provider-integration-mapping-contract.md",
      fixtureSetVersion: "identity-proof-v1",
    },
    connector: {
      kind: "identity-proof",
      transportOwns: ["raw-provider-parse"],
      mappingOwns: ["normalized-observation", "hash-material", "merge-identity"],
    },
    fixtures: fixtureContract(identity.providerKey),
    normalizedObservation: {
      outputKind: "provider-product",
      languageCode: constantExpr("en", "catalog-truth", ["normalized-observation", "hash-material"]),
      fields: {
        name: expr("name", "catalog-truth", ["normalized-observation", "hash-material"]),
      },
      hashMaterial: [expr("id", "external-reference", ["hash-material"])],
      mergeIdentity: [expr("id", "external-reference", ["merge-identity"])],
    },
    externalReferences: [],
    referenceHierarchy: [],
    duplicatePrevention: {
      exactExternalCatalogItemReferencesFirst: true,
      mergeCandidateEvidence: [expr("id", "external-reference", ["merge-identity"])],
      identityRules: [],
      ambiguousCandidatePolicy: "review-only",
      replayPolicy: "same-profile-version",
    },
    promotionCommandPlan: {
      planKind: "catalog-item-promotion",
      requiresReview: true,
      commands: [],
    },
    nonGoals: nonGoals(),
  };
}

function duplicatePrevention(): CatalogProviderExecutableMappingContract["duplicatePrevention"] {
  return {
    exactExternalCatalogItemReferencesFirst: true,
    mergeCandidateEvidence: [
      expr("setName", "catalog-truth", ["merge-identity"]),
      expr("productName", "catalog-truth", ["merge-identity"]),
      expr("customAttributes.number", "catalog-truth", ["merge-identity"]),
    ],
    identityRules: [
      {
        ruleKey: "exact-external-catalog-item-reference",
        ruleKind: "exact-external-catalog-item-reference",
        evidence: [expr("ids.tcgplayer", "external-reference", ["merge-identity"])],
        candidatePolicy: "reuse",
      },
      {
        ruleKey: "barcode-review",
        ruleKind: "barcode-gtin-match",
        evidence: [expr("barcode", "catalog-merge-evidence", ["merge-identity"])],
        candidatePolicy: "review-only",
      },
    ],
    ambiguousCandidatePolicy: "block-promotion",
    replayPolicy: "same-profile-version",
  };
}

function pokemonPromotionPlan(): CatalogProviderExecutableMappingContract["promotionCommandPlan"] {
  return {
    planKind: "catalog-item-promotion",
    requiresReview: true,
    commands: [
      {
        commandName: "CreateCatalogItem",
        inputs: {
          title: expr("name", "catalog-truth", ["promotion-command"]),
        },
      },
      {
        commandName: "LinkExternalCatalogItemReference",
        inputs: {
          externalKey: expr("productId", "external-reference", ["promotion-command"]),
        },
      },
    ],
  };
}

function optionDimension(dimensionKey: string, path: string) {
  return {
    dimensionKey,
    providerValue: expr(path, "catalog-merge-evidence", ["selected-option"]),
    optionLookupTableKey: `${dimensionKey}-aliases`,
    required: true,
  };
}

function expr(
  path: string,
  owner: CatalogProviderMappingEvidenceOwner,
  uses: readonly CatalogProviderMappingEvidenceUse[],
  options: Partial<Pick<CatalogProviderMappingValueExpression, "redaction">> = {},
): CatalogProviderMappingValueExpression {
  return {
    selector: {
      kind: "path",
      path,
      required: true,
      nullPolicy: "diagnostic",
    },
    owner,
    uses,
    redaction: options.redaction ?? "none",
  };
}

function constantExpr(
  value: string,
  owner: CatalogProviderMappingEvidenceOwner,
  uses: readonly CatalogProviderMappingEvidenceUse[],
): CatalogProviderMappingValueExpression {
  return {
    selector: {
      kind: "constant",
      value,
    },
    owner,
    uses,
    redaction: "none",
  };
}

function namedExpr(
  functionKey: CatalogProviderMappingRuntimeFunctionKey,
  owner: CatalogProviderMappingEvidenceOwner,
  uses: readonly CatalogProviderMappingEvidenceUse[],
): CatalogProviderMappingValueExpression {
  return {
    selector: {
      kind: "named-runtime-selector",
      functionKey,
      reason: "Existing provider-specific behavior is reviewed and named until the generic interpreter owns it.",
    },
    owner,
    uses,
    redaction: "none",
  };
}

function nonGoals(): CatalogProviderExecutableMappingContract["nonGoals"] {
  return [
    "no-live-provider-calls-in-mapping-tests",
    "no-pricing-facts-as-catalog-truth",
    "no-inventory-facts-as-global-catalog-truth",
    "no-provider-secrets-in-events-logs-or-fixtures",
    "no-provider-transport-branches-in-mapping-interpreter",
  ];
}

function aliasCandidate(candidate: CatalogProviderAliasCandidateContract): CatalogProviderAliasCandidateContract {
  return candidate;
}

function aliasExpr(path: string): CatalogProviderMappingValueExpression {
  return {
    selector: {
      kind: "path",
      path,
      required: false,
      nullPolicy: "omit",
    },
    owner: "catalog-alias-evidence",
    uses: ["alias-candidate"],
    redaction: "none",
  };
}
