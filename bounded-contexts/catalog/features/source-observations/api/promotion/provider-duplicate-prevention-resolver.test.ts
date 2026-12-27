import { normalizedObservation } from "../../../../support/test-support/source-observation-fixtures";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { JsonValue } from "@chase-sets/primitives/json";
import { describe, expect, it } from "vitest";
import type { BlueprintId, CatalogItemId, CategoryId, FieldId, ReferenceRecordId } from "../../../../ids";
import type {
  SourceObservationMagicCardPrintNormalized,
  SourceObservationMagicSealedProductNormalized,
  SourceObservationOnePieceCardPrintNormalized,
  SourceObservationOnePieceSealedProductNormalized,
  SourceObservationPokemonCardNormalized,
  SourceObservationProviderProductNormalized,
} from "../../domain/domain";
import {
  scrydexOnePieceCardPrintProviderProfile,
  scrydexOnePieceSealedProductProviderProfile,
  scrydexScryfallCardProviderProfile,
  scryfallMtgCardPrintProviderProfile,
  tcgdexPokemonTcgProviderProfile,
  tcgplayerAutomationClientProviderProfile,
  tcgplayerMtgSealedProductProviderProfile,
  tcgplayerOnePieceSingleCardProviderProfile,
  type CatalogProviderIntegrationProfile,
} from "../provider-integration-profiles";
import {
  resolveCatalogProviderDuplicatePrevention,
  type CatalogProviderDuplicatePreventionDb,
} from "./provider-duplicate-prevention-resolver";
import { seedCatalogItems } from "../../../catalog-items/api/seed";
import { scrydexOnePieceCardPrintSourceObservationMappingContract } from "../providers/scrydex/one-piece-executable-mapping-contract";
import type { CatalogProviderPromotionResolvedCatalogMapping } from "./provider-promotion-command-planner";
import { requireCatalogProviderSourceObservation } from "./provider-source-observation-normalizer";

describe("resolveCatalogProviderDuplicatePrevention", () => {
  it("uses exact external Catalog Item references before deterministic field evidence", async () => {
    const db = duplicatePreventionDb({
      externalCatalogItemIds: ["cat_external"],
      deterministicCatalogItemIds: ["cat_deterministic"],
    });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgdexPokemonTcgProviderProfile,
      providerKey: "tcgdex",
      externalKey: "swsh1-001",
      normalized: pokemonCardObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:610001" }],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_external",
      ruleKey: "exact-external-catalog-item-reference",
    });
    expect(db.queries.some((query) => query.includes("FROM catalog_items AS item"))).toBe(false);
  });

  it("looks up the language-prefixed source-observation key in the Catalog Item's trimmed lowercase form", async () => {
    const db = duplicatePreventionDb({ sourceProductCatalogItemId: "cat_source_link" });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgdexPokemonTcgProviderProfile,
      providerKey: "TCGDEX",
      externalKey: "  provider:CaseSensitive  ",
      normalized: pokemonCardObservation({ languageCode: "EN-us", externalCatalogItemReferences: [] }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_source_link",
      ruleKey: "source-observation-link",
    });
    expect(db.values).toContainEqual(["tcgdex", "en-us:provider:casesensitive"]);
  });

  it("blocks automatic promotion when reusable external references are ambiguous", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({ externalCatalogItemIds: ["cat_a", "cat_b"] }),
      profile: tcgdexPokemonTcgProviderProfile,
      providerKey: "tcgdex",
      externalKey: "swsh1-001",
      normalized: pokemonCardObservation({
        externalCatalogItemReferences: [
          { providerKey: "tcgplayer", externalKey: "product:610001" },
          { providerKey: "cardmarket", externalKey: "product:880001" },
        ],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toEqual({
      status: "blocked",
      ruleKey: "exact-external-catalog-item-reference",
      diagnosticText: "Multiple Catalog Items match this Source Observation's external catalog item references.",
      candidateCatalogItemIds: ["cat_a", "cat_b"],
      evidenceSummary: {
        ruleKey: "exact-external-catalog-item-reference",
        matchKind: "exact-external-catalog-item-reference",
        evidenceText: "2 external Catalog Item reference(s)",
        candidateCatalogItemIds: ["cat_a", "cat_b"],
      },
    });
  });

  it("matches deterministic Pokemon card evidence when external references are absent", async () => {
    const db = duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_deterministic"] });
    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgdexPokemonTcgProviderProfile,
      providerKey: "tcgdex",
      externalKey: "swsh1-001",
      normalized: pokemonCardObservation(),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_deterministic",
      ruleKey: "pokemon-card-deterministic-fields",
      evidenceSummary: {
        matchKind: "deterministic-pokemon-card-field-match",
      },
    });
    expect(fieldContainmentOperands(db, "item.status NOT IN")).toEqual([
      [{ fieldId: "field_card_number", value: "1" }],
      [{ fieldId: "field_card_name", value: { defaultLocale: "en", values: { en: "Pikachu" } } }],
      [{ fieldId: "field_card_variant", value: "Standard Set Foil" }],
      [{ fieldId: "field_expansion", value: { referenceId: "ref_expansion_swsh1" } }],
    ]);
  });

  it("refuses two matching Japanese items through the promotion's resolved expansion record, not its display name", async () => {
    const referenceLookups: unknown[][] = [];
    const itemOperands: unknown[][] = [];
    const db: CatalogProviderDuplicatePreventionDb = {
      query: async <T>(sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("FROM catalog_reference_records")) {
          // TCGdex provisions expansions by provider id; no record is keyed by a display name.
          referenceLookups.push([...values]);
          const found = values[0] === "expansion" && values[1] === "sv1a";
          return {
            rowCount: found ? 1 : 0,
            rows: (found ? [{ reference_record_id: "ref_tcgdex_expansion_sv1a" }] : []) as T[],
          };
        }
        if (sql.includes("FROM catalog_items AS item") && sql.includes("item.status NOT IN")) {
          itemOperands.push([...values]);
          const sameExpansion = values.includes(
            JSON.stringify([{ fieldId: "field_expansion", value: { referenceId: "ref_tcgdex_expansion_sv1a" } }]),
          );
          return rows<T>(sameExpansion ? ["cat_ja_a", "cat_ja_b"] : []);
        }
        return { rowCount: 0, rows: [] as T[] };
      },
    };
    const normalized = pokemonCardObservation({
      languageCode: "ja",
      name: "ニャオハ",
      setId: "sv1a",
      setName: "トリプレットビート",
      expansionId: "sv1a",
      expansionName: "トリプレットビート",
    });
    const resolveJa = (resolvedReference?: { typeKey: string; referenceRecordId: ReferenceRecordId }) =>
      resolveCatalogProviderDuplicatePrevention({
        db,
        profile: tcgdexPokemonTcgProviderProfile,
        providerKey: "tcgdex",
        externalKey: "ja:sv1a-001",
        normalized,
        catalog: catalogMapping(),
        ...(resolvedReference ? { resolvedReference } : {}),
      });

    // Control: the display name normalizes to an empty key, so the name lookup finds nothing to refuse.
    await expect(resolveJa()).resolves.toMatchObject({ status: "none" });
    expect(itemOperands).toEqual([]);

    await expect(
      resolveJa({ typeKey: "expansion", referenceRecordId: "ref_tcgdex_expansion_sv1a" as ReferenceRecordId }),
    ).resolves.toMatchObject({
      status: "blocked",
      ruleKey: "pokemon-card-deterministic-fields",
      candidateCatalogItemIds: ["cat_ja_a", "cat_ja_b"],
    });
    expect(referenceLookups).toEqual([]);
    expect(itemOperands).toHaveLength(1);
    expect(itemOperands[0]![0]).toBe("ja");

    // A resolved record of another type never replaces the rule's own reference.
    await expect(
      resolveJa({ typeKey: "set", referenceRecordId: "ref_tcgdex_expansion_sv1a" as ReferenceRecordId }),
    ).resolves.toMatchObject({ status: "none" });
  });

  it("reuses a partial Pokemon draft through draft status, required tags, and array-wrapped field operands", async () => {
    const db = duplicatePreventionDb({ partialCatalogItemId: "cat_partial_draft" });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgdexPokemonTcgProviderProfile,
      providerKey: "tcgdex",
      externalKey: "swsh1-001",
      normalized: pokemonCardObservation(),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_partial_draft",
      ruleKey: "pokemon-card-partial-draft-retry",
    });
    const partialQuery = db.queries.findIndex((query) => query.includes("item.status = 'draft'"));
    expect(db.queries[partialQuery]).toContain("AND reference.catalog_item_id IS NULL");
    expect(JSON.parse(String(db.values[partialQuery][1]))).toEqual(["tcgdex", "expansion:swsh1", "variant:holofoil"]);
    expect(fieldContainmentOperands(db, "item.status = 'draft'")).toEqual([
      [{ fieldId: "field_card_number", value: "1" }],
      [{ fieldId: "field_card_name", value: { defaultLocale: "en", values: { en: "Pikachu" } } }],
      [{ fieldId: "field_card_variant", value: "Standard Set Foil" }],
    ]);
  });

  it("skips Pokemon field rules when a configured field is unavailable instead of widening the match", async () => {
    const db = duplicatePreventionDb({
      deterministicCatalogItemIds: ["cat_deterministic"],
      partialCatalogItemId: "cat_partial_draft",
    });
    const mapping = catalogMapping();

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgdexPokemonTcgProviderProfile,
      providerKey: "tcgdex",
      externalKey: "swsh1-001",
      normalized: pokemonCardObservation(),
      catalog: { ...mapping, fieldIds: { ...mapping.fieldIds, cardVariant: undefined as unknown as FieldId } },
    });

    expect(result.status).toBe("none");
    expect(db.queries.some((query) => query.includes("FROM catalog_items AS item"))).toBe(false);
  });

  it("does not apply single-card deterministic identity to sealed provider products", async () => {
    const db = duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_single_card"] });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgdexPokemonTcgProviderProfile,
      providerKey: "tcgplayer",
      externalKey: "product:sealed",
      normalized: providerProductObservation(),
      catalog: catalogMapping(),
    });

    expect(result).toEqual({
      status: "none",
      evidenceSummaries: [],
    });
    expect(db.queries.some((query) => query.includes("FROM catalog_items AS item"))).toBe(false);
  });

  it("returns review-only candidates when profile ambiguity policy is review-only", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({ externalCatalogItemIds: ["cat_a", "cat_b"] }),
      profile: {
        ...tcgdexPokemonTcgProviderProfile,
        duplicatePreventionMapping: {
          ...tcgdexPokemonTcgProviderProfile.duplicatePreventionMapping,
          ambiguousCandidatePolicy: "review-only",
        },
      } satisfies CatalogProviderIntegrationProfile,
      providerKey: "tcgdex",
      externalKey: "swsh1-001",
      normalized: pokemonCardObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:610001" }],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "review-only",
      ruleKey: "exact-external-catalog-item-reference",
      candidateCatalogItemIds: ["cat_a", "cat_b"],
    });
  });

  it("surfaces TCGplayer barcode identity as review-only evidence", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({}),
      profile: tcgplayerAutomationClientProviderProfile,
      providerKey: "tcgplayer",
      externalKey: "product:610777",
      normalized: providerProductObservation({
        barcode: "0084123456789",
        mergeIdentity: {
          tcg: "pokemon",
          productLineName: "Pokemon",
          setName: "Sword & Shield",
          printedProductName: "Pokemon Booster Pack",
          collectorNumber: null,
          languageCode: "en",
          productForm: "single",
          barcode: "0084123456789",
        },
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "review-only",
      ruleKey: "barcode-gtin-review",
      evidenceSummary: {
        matchKind: "barcode-gtin-match",
        evidenceText: "barcode/GTIN evidence 0084123456789",
      },
    });
  });

  it("reuses existing Catalog Items for Scrydex observations through TCGplayer ID evidence", async () => {
    const db = duplicatePreventionDb({ externalCatalogItemIds: ["cat_tcgplayer_bridge"] });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: scrydexScryfallCardProviderProfile,
      providerKey: "scrydex",
      externalKey: "scryfall:0000579f-7b35-4ed3-b44c-db2a538066fe",
      normalized: magicCardPrintObservation({
        name: "Fury Sliver",
        setName: "Time Spiral",
        expansionName: "Time Spiral",
        cardNumber: "157",
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:14240" }],
        mergeIdentity: {
          tcg: "magic",
          productLineName: "Magic: The Gathering",
          setName: "Time Spiral",
          printedProductName: "Fury Sliver",
          collectorNumber: "157",
          languageCode: "en",
          productForm: "magic-card-print",
        },
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_tcgplayer_bridge",
      ruleKey: "exact-external-catalog-item-reference",
      evidenceSummary: {
        evidenceText: "1 external Catalog Item reference(s)",
      },
    });
    expect(db.queries.some((query) => query.includes("FROM catalog_items AS item"))).toBe(false);
  });

  it("reuses existing One Piece Catalog Items when Scrydex carries TCGplayer card evidence", async () => {
    const db = duplicatePreventionDb({ externalCatalogItemIds: ["cat_op_tcgplayer_card"] });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: scrydexOnePieceCardPrintProviderProfile,
      providerKey: "scrydex",
      externalKey: "card:op01-003",
      normalized: onePieceCardPrintObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:551001" }],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_op_tcgplayer_card",
      ruleKey: "exact-external-catalog-item-reference",
      evidenceSummary: {
        evidenceText: "1 external Catalog Item reference(s)",
      },
    });
    expect(db.queries.some((query) => query.includes("FROM catalog_items AS item"))).toBe(false);
  });

  it("reuses One Piece reprints and variants only through set, card number, name, and card type evidence", async () => {
    const db = duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_op_romance_dawn_parallel"] });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: scrydexOnePieceCardPrintProviderProfile,
      providerKey: "scrydex",
      externalKey: "card:op01-003-parallel",
      normalized: onePieceCardPrintObservation({
        name: "Monkey.D.Luffy",
        cardNumber: "OP01-003",
        setName: "Romance Dawn",
        expansionName: "Romance Dawn",
        cardType: "parallel",
        externalCatalogItemReferences: [],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_op_romance_dawn_parallel",
      ruleKey: "one-piece-card-print-deterministic-fields",
      evidenceSummary: {
        matchKind: "deterministic-one-piece-catalog-item-field-match",
        evidenceText: "deterministic One Piece catalog item identity",
      },
    });
    expect(fieldContainmentOperands(db, "item.status NOT IN")).toEqual([
      [{ fieldId: "field_card_number", value: "OP01-003" }],
      [{ fieldId: "field_card_name", value: { defaultLocale: "en", values: { en: "Monkey.D.Luffy" } } }],
      [{ fieldId: "field_card_variant", value: "parallel" }],
      [{ fieldId: "field_set", value: { referenceId: "ref_expansion_swsh1" } }],
    ]);
  });

  it("reuses One Piece sealed packaging variants through product name, set, and sealed form", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_op_booster_box"] }),
      profile: scrydexOnePieceSealedProductProviderProfile,
      providerKey: "scrydex",
      externalKey: "sealed:op01-box",
      normalized: onePieceSealedProductObservation({
        name: "Romance Dawn Booster Box",
        sealedProductForm: "booster-box",
        externalCatalogItemReferences: [],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_op_booster_box",
      ruleKey: "one-piece-sealed-product-deterministic-fields",
      evidenceSummary: {
        matchKind: "deterministic-one-piece-catalog-item-field-match",
      },
    });
  });

  it("reuses existing One Piece sealed Catalog Items when Scrydex carries TCGplayer product evidence", async () => {
    const db = duplicatePreventionDb({ externalCatalogItemIds: ["cat_op_tcgplayer_sealed"] });

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: scrydexOnePieceSealedProductProviderProfile,
      providerKey: "scrydex",
      externalKey: "sealed:op01-pack",
      normalized: onePieceSealedProductObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:551777" }],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_op_tcgplayer_sealed",
      ruleKey: "exact-external-catalog-item-reference",
    });
    expect(db.queries.some((query) => query.includes("FROM catalog_items AS item"))).toBe(false);
  });

  it("keeps marketplace-only One Piece products review-only instead of creating a duplicate Catalog Item", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({}),
      profile: tcgplayerOnePieceSingleCardProviderProfile,
      providerKey: "tcgplayer",
      externalKey: "product:551099",
      normalized: providerProductObservation({
        productLineName: "One Piece Card Game",
        productCategoryName: "Cards",
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:551099" }],
        mergeIdentity: {
          tcg: "one-piece",
          productLineName: "One Piece Card Game",
          setName: "Romance Dawn",
          printedProductName: "Marketplace Promo",
          collectorNumber: "P-001",
          languageCode: "en",
          productForm: "single-card",
          barcode: null,
        },
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "review-only",
      ruleKey: "future-provider-bridge-review",
      candidateCatalogItemIds: [],
      evidenceSummary: {
        matchKind: "future-provider-bridge-match",
        evidenceText: "1 bridge provider reference(s)",
      },
    });
  });

  it("blocks ambiguous One Piece provider disagreement from automatic promotion", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_op_a", "cat_op_b"] }),
      profile: scrydexOnePieceCardPrintProviderProfile,
      providerKey: "scrydex",
      externalKey: "card:op01-003",
      normalized: onePieceCardPrintObservation({ externalCatalogItemReferences: [] }),
      catalog: catalogMapping(),
    });

    expect(result).toEqual({
      status: "blocked",
      ruleKey: "one-piece-card-print-deterministic-fields",
      diagnosticText:
        "Multiple Catalog Items match this Source Observation's deterministic One Piece identity evidence.",
      candidateCatalogItemIds: ["cat_op_a", "cat_op_b"],
      evidenceSummary: {
        ruleKey: "one-piece-card-print-deterministic-fields",
        matchKind: "deterministic-one-piece-catalog-item-field-match",
        evidenceText: "deterministic One Piece catalog item identity",
        candidateCatalogItemIds: ["cat_op_a", "cat_op_b"],
      },
    });
  });

  it("reuses Magic card prints through deterministic set, collector number, language, and name evidence", async () => {
    const db = duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_magic_print"] });
    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: scryfallMtgCardPrintProviderProfile,
      providerKey: "scryfall",
      externalKey: "card:0000579f-7b35-4ed3-b44c-db2a538066fe",
      normalized: magicCardPrintObservation({ externalCatalogItemReferences: [] }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_magic_print",
      ruleKey: "magic-card-print-deterministic-fields",
      evidenceSummary: {
        matchKind: "deterministic-magic-catalog-item-field-match",
        evidenceText: "deterministic Magic catalog item identity",
      },
    });
    expect(fieldContainmentOperands(db, "item.status NOT IN")).toEqual([
      [{ fieldId: "field_card_number", value: "157" }],
      [{ fieldId: "field_card_name", value: { defaultLocale: "en", values: { en: "Fury Sliver" } } }],
      [{ fieldId: "field_card_variant", value: "Nonfoil" }],
      [{ fieldId: "field_set", value: { referenceId: "ref_expansion_swsh1" } }],
    ]);
  });

  it("blocks ambiguous Magic deterministic card-print candidates", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_magic_a", "cat_magic_b"] }),
      profile: scryfallMtgCardPrintProviderProfile,
      providerKey: "scryfall",
      externalKey: "card:0000579f-7b35-4ed3-b44c-db2a538066fe",
      normalized: magicCardPrintObservation({ externalCatalogItemReferences: [] }),
      catalog: catalogMapping(),
    });

    expect(result).toEqual({
      status: "blocked",
      ruleKey: "magic-card-print-deterministic-fields",
      diagnosticText: "Multiple Catalog Items match this Source Observation's deterministic Magic identity evidence.",
      candidateCatalogItemIds: ["cat_magic_a", "cat_magic_b"],
      evidenceSummary: {
        ruleKey: "magic-card-print-deterministic-fields",
        matchKind: "deterministic-magic-catalog-item-field-match",
        evidenceText: "deterministic Magic catalog item identity",
        candidateCatalogItemIds: ["cat_magic_a", "cat_magic_b"],
      },
    });
  });

  it("skips Magic deterministic matching when a required mapped field is unavailable", async () => {
    const db = duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_magic_print"] });
    const mapping = catalogMapping();

    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: scryfallMtgCardPrintProviderProfile,
      providerKey: "scryfall",
      externalKey: "card:0000579f-7b35-4ed3-b44c-db2a538066fe",
      normalized: magicCardPrintObservation({ externalCatalogItemReferences: [] }),
      catalog: { ...mapping, fieldIds: { ...mapping.fieldIds, cardNumber: undefined as unknown as FieldId } },
    });

    expect(result.status).toBe("none");
    expect(db.queries.some((query) => query.includes("FROM catalog_items AS item"))).toBe(false);
  });

  it("uses TCGplayer SKU references before Magic sealed provider set identity", async () => {
    const result = await resolveCatalogProviderDuplicatePrevention({
      db: duplicatePreventionDb({
        externalProductCatalogItemIds: ["cat_magic_sku"],
        deterministicCatalogItemIds: ["cat_magic_set_identity"],
      }),
      profile: tcgplayerMtgSealedProductProviderProfile,
      providerKey: "tcgplayer",
      externalKey: "96601",
      normalized: magicSealedProductObservation({
        externalProductReferences: [{ providerKey: "tcgplayer", externalKey: "sku:50096601" }],
      }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_magic_sku",
      ruleKey: "exact-external-product-reference",
      evidenceSummary: {
        evidenceText: "1 external Product reference(s)",
      },
    });
  });

  it("reuses Magic sealed products through provider set identity when SKU evidence is absent", async () => {
    const db = duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_magic_booster_pack"] });
    const result = await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgplayerMtgSealedProductProviderProfile,
      providerKey: "tcgplayer",
      externalKey: "96601",
      normalized: magicSealedProductObservation({ externalProductReferences: [] }),
      catalog: catalogMapping(),
    });

    expect(result).toMatchObject({
      status: "matched",
      catalogItemId: "cat_magic_booster_pack",
      ruleKey: "sealed-product-deterministic-fields",
      evidenceSummary: {
        evidenceText: "Magic sealed product provider set identity",
      },
    });
    expect(fieldContainmentOperands(db, "item.status NOT IN")).toEqual([
      [{ fieldId: "field_card_name", value: { defaultLocale: "en", values: { en: "Time Spiral Booster Pack" } } }],
      [{ fieldId: "field_pack_count", value: 1 }],
      [{ fieldId: "field_set", value: { referenceId: "ref_expansion_swsh1" } }],
    ]);
  });

  it("looks for a Magic sealed product under the Set promotion already resolved", async () => {
    const db = duplicatePreventionDb({ deterministicCatalogItemIds: ["cat_magic_booster_pack"] });
    await resolveCatalogProviderDuplicatePrevention({
      db,
      profile: tcgplayerMtgSealedProductProviderProfile,
      providerKey: "tcgplayer",
      externalKey: "96601",
      normalized: magicSealedProductObservation({ externalProductReferences: [] }),
      catalog: catalogMapping(),
      resolvedReference: { typeKey: "set", referenceRecordId: "ref_scope_set" as ReferenceRecordId },
    });

    expect(fieldContainmentOperands(db, "item.status NOT IN")).toContainEqual([
      { fieldId: "field_set", value: { referenceId: "ref_scope_set" } },
    ]);
  });
});

/** Parsed `item.field_values @>` operands of the first recorded query containing `marker`. */
function fieldContainmentOperands(db: { queries: string[]; values: readonly unknown[][] }, marker: string) {
  const index = db.queries.findIndex((query) => query.includes("item.field_values @>") && query.includes(marker));
  expect(index).toBeGreaterThanOrEqual(0);
  return [...db.queries[index].matchAll(/item\.field_values @> \$(\d+)::jsonb/g)].map(([, parameter]) =>
    JSON.parse(String(db.values[index][Number(parameter) - 1])),
  );
}

function duplicatePreventionDb(input: {
  externalCatalogItemIds?: readonly string[];
  sourceProductCatalogItemId?: string | null;
  externalProductCatalogItemIds?: readonly string[];
  deterministicCatalogItemIds?: readonly string[];
  partialCatalogItemId?: string | null;
}): CatalogProviderDuplicatePreventionDb & { queries: string[]; values: readonly unknown[][] } {
  const queries: string[] = [];
  const values: unknown[][] = [];
  return {
    queries,
    values,
    query: async <T>(sql: string, queryValues: readonly unknown[] = []) => {
      queries.push(sql);
      values.push([...queryValues]);

      if (sql.includes("FROM catalog_external_catalog_item_references")) {
        return rows(input.externalCatalogItemIds ?? []);
      }

      if (sql.includes("FROM catalog_external_product_references")) {
        return sql.includes("WHERE reference.provider_key = $1")
          ? rows(input.sourceProductCatalogItemId ? [input.sourceProductCatalogItemId] : [])
          : rows(input.externalProductCatalogItemIds ?? []);
      }

      if (sql.includes("FROM catalog_reference_records")) {
        return {
          rowCount: 1,
          rows: [{ reference_record_id: "ref_expansion_swsh1" }] as T[],
        };
      }

      if (sql.includes("FROM catalog_items AS item") && sql.includes("item.status NOT IN")) {
        return rows(input.deterministicCatalogItemIds ?? []);
      }

      if (sql.includes("FROM catalog_items AS item")) {
        return rows(input.partialCatalogItemId ? [input.partialCatalogItemId] : []);
      }

      return {
        rowCount: 0,
        rows: [] as T[],
      };
    },
  };
}

function onePieceCardPrintObservation(
  overrides: Partial<SourceObservationOnePieceCardPrintNormalized> = {},
): SourceObservationOnePieceCardPrintNormalized {
  return {
    kind: "one-piece-card-print",
    tcg: "one-piece",
    languageCode: "en",
    name: "Monkey.D.Luffy",
    cardNumber: "OP01-003",
    setId: "op-01",
    setCode: "OP-01",
    setName: "Romance Dawn",
    expansionName: "Romance Dawn",
    rarity: "Leader",
    cardType: "standard",
    releaseDate: "2022-12-02",
    releaseYear: 2022,
    productLineName: "One Piece Card Game",
    imageUrls: [],
    mergeIdentity: {
      tcg: "one-piece",
      productLineName: "One Piece Card Game",
      setName: "Romance Dawn",
      printedProductName: "Monkey.D.Luffy",
      collectorNumber: "OP01-003",
      languageCode: "en",
      productForm: "one-piece-card-print",
    },
    externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:551001" }],
    externalProductReferences: [],
    ...overrides,
  };
}

function onePieceSealedProductObservation(
  overrides: Partial<SourceObservationOnePieceSealedProductNormalized> = {},
): SourceObservationOnePieceSealedProductNormalized {
  return {
    kind: "one-piece-sealed-product",
    tcg: "one-piece",
    languageCode: "en",
    name: "Romance Dawn Booster Pack",
    cardNumber: null,
    setId: "op-01",
    setCode: "OP-01",
    setName: "Romance Dawn",
    expansionName: "Romance Dawn",
    sealedProductForm: "booster-pack",
    releaseDate: "2022-12-02",
    releaseYear: 2022,
    productLineName: "One Piece Card Game",
    barcode: null,
    imageUrls: [],
    mergeIdentity: {
      tcg: "one-piece",
      productLineName: "One Piece Card Game",
      setName: "Romance Dawn",
      printedProductName: "Romance Dawn Booster Pack",
      collectorNumber: null,
      languageCode: "en",
      productForm: "one-piece-sealed-product",
    },
    externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:551777" }],
    externalProductReferences: [],
    ...overrides,
  };
}

function magicSealedProductObservation(
  overrides: Partial<SourceObservationMagicSealedProductNormalized> = {},
): SourceObservationMagicSealedProductNormalized {
  return {
    kind: "magic-sealed-product",
    tcg: "magic",
    languageCode: "en",
    name: "Time Spiral Booster Pack",
    cardNumber: null,
    setCode: "tsp",
    setName: "Time Spiral",
    expansionName: "Time Spiral",
    setId: "1001",
    sealedProductForm: "booster-pack",
    packCount: 1,
    releaseDate: "2006-10-06",
    releaseYear: 2006,
    productLineName: "Magic: The Gathering",
    barcode: "0653569123456",
    imageUrls: [],
    mergeIdentity: {
      tcg: "magic",
      productLineName: "Magic: The Gathering",
      setName: "Time Spiral",
      printedProductName: "Time Spiral Booster Pack",
      collectorNumber: "PACK",
      languageCode: "en",
      productForm: "sealed",
      barcode: "0653569123456",
    },
    externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:96601" }],
    externalProductReferences: [],
    ...overrides,
  };
}

function magicCardPrintObservation(
  overrides: Partial<SourceObservationMagicCardPrintNormalized> = {},
): SourceObservationMagicCardPrintNormalized {
  return {
    kind: "magic-card-print",
    tcg: "magic",
    languageCode: "en",
    name: "Fury Sliver",
    cardNumber: "157",
    setCode: "tsp",
    setName: "Time Spiral",
    expansionName: "Time Spiral",
    setId: null,
    oracleId: "44623693-51d6-49ad-8cd7-140505caf02f",
    rarity: "Rare",
    illustrator: null,
    releaseDate: "2006-10-06",
    releaseYear: 2006,
    cardVariantKey: "standard",
    cardVariantLabel: "Nonfoil",
    imageUrls: [],
    mergeIdentity: {
      tcg: "magic",
      productLineName: "Magic: The Gathering",
      setName: "Time Spiral",
      printedProductName: "Fury Sliver",
      collectorNumber: "157",
      languageCode: "en",
      productForm: "magic-card-print",
    },
    externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:14240" }],
    ...overrides,
  };
}

function rows<T>(catalogItemIds: readonly string[]) {
  return {
    rowCount: catalogItemIds.length,
    rows: catalogItemIds.map((catalogItemId) => ({ catalog_item_id: catalogItemId })) as T[],
  };
}

function catalogMapping(): CatalogProviderPromotionResolvedCatalogMapping {
  return {
    blueprintId: "bp_pokemon_card" as BlueprintId,
    categoryId: "cat_singles" as CategoryId,
    fieldIds: {
      cardNumber: "field_card_number" as FieldId,
      cardName: "field_card_name" as FieldId,
      set: "field_set" as FieldId,
      expansion: "field_expansion" as FieldId,
      rarity: "field_rarity" as FieldId,
      cardVariant: "field_card_variant" as FieldId,
      cardIllustrator: "field_illustrator" as FieldId,
      releaseYear: "field_release_year" as FieldId,
      packCount: "field_pack_count" as FieldId,
    },
  };
}

function pokemonCardObservation(
  overrides: Partial<SourceObservationPokemonCardNormalized> = {},
): SourceObservationPokemonCardNormalized {
  return normalizedObservation({
    name: "Pikachu",
    cardNumber: "001",
    setId: "swsh1",
    setName: "Sword & Shield",
    expansionId: "swsh1",
    expansionName: "Sword & Shield",
    expansionAbbreviation: "SSH",
    expansionCardCount: 202,
    expansionParallelSetCardCount: 14,
    seriesId: "swsh",
    seriesName: "Sword & Shield",
    rarity: "Rare",
    illustrator: "Atsuko Nishida",
    releaseDate: "2020-02-07",
    releaseYear: 2020,
    imageBaseUrl: null,
    imageUrls: [],
    cardVariantKey: "holofoil",
    cardVariantLabel: "Standard Set Foil",
    cardVariantSourceKey: "holo",
    variants: {},
    ...overrides,
  });
}

function providerProductObservation(
  overrides: Partial<SourceObservationProviderProductNormalized> = {},
): SourceObservationProviderProductNormalized {
  return {
    kind: "provider-product",
    languageCode: "en",
    name: "Pokemon Sealed Box",
    setName: "Sword & Shield",
    expansionName: "Sword & Shield",
    cardNumber: null,
    imageUrls: [],
    providerProductId: "610777",
    providerProductName: "Pokemon Sealed Box",
    productLineName: "Pokemon",
    productCategoryName: "Sealed Products",
    skuReferences: [],
    mergeIdentity: {
      tcg: "pokemon",
      productLineName: "Pokemon",
      setName: "Sword & Shield",
      printedProductName: "Pokemon Sealed Box",
      collectorNumber: null,
      languageCode: "en",
      productForm: "sealed",
      barcode: null,
    },
    ...overrides,
  };
}

describe("a Scrydex import of the representative One Piece print reuses the seeded Catalog Item (#12713)", () => {
  type SeededItem = Readonly<{
    catalog_item_id: string;
    language_code: string;
    field_values: readonly { fieldId: string; value: JsonValue }[];
    item_references: readonly { providerKey: string; externalKey: string }[];
    product_references: readonly { providerKey: string; externalKey: string }[];
  }>;
  const luffyId = catalogSeedIds.items.onePieceLuffyRomanceDawn;
  const romanceDawn = catalogSeedIds.referenceRecords.sets.romanceDawn;
  const fieldKeys = scrydexOnePieceCardPrintProviderProfile.catalogFieldMapping.fieldKeys;
  const fieldId = (key: string) => `fld_${key}`;
  // The profile's field keys resolved to the ids seedCatalogItems writes, as loadCatalogItemPromotionProfile does.
  const catalog = {
    blueprintId: "bpr_one-piece-card-print" as BlueprintId,
    categoryId: "ctg_one-piece-card-prints" as CategoryId,
    fieldIds: Object.fromEntries(Object.entries(fieldKeys).map(([name, key]) => [name, fieldId(key)])),
  } as CatalogProviderPromotionResolvedCatalogMapping;

  const keyed = (id: (key: string) => string) => new Proxy({}, { get: (_target, key) => id(String(key)) });

  async function seededLuffy(): Promise<SeededItem> {
    const fieldValues: { fieldId: string; value: JsonValue }[] = [];
    const itemReferences: { providerKey: string; externalKey: string }[] = [];
    const productReferences: { providerKey: string; externalKey: string }[] = [];
    await seedCatalogItems(
      {
        items: {
          commandHandler: async (input: {
            command: { type: string; fieldId?: string; value?: JsonValue; providerKey?: string; externalKey?: string };
          }) => {
            const { command } = input;
            if (command.type === "SetCatalogItemFieldValue") {
              fieldValues.push({ fieldId: command.fieldId!, value: command.value! });
            }
            // The Catalog Item projection stores reference keys trimmed and lowercased.
            const reference = {
              providerKey: command.providerKey?.trim().toLowerCase() ?? "",
              externalKey: command.externalKey?.trim().toLowerCase() ?? "",
            };
            if (command.type === "LinkExternalCatalogItemReference") itemReferences.push(reference);
            if (command.type === "LinkExternalProductReference") productReferences.push(reference);
          },
        },
      } as never,
      keyed((key) => `bpr_${key}`) as never,
      keyed(fieldId) as never,
      keyed((key) => `ctg_${key}`) as never,
      {
        expansions: keyed((key) => `ref_expansion_${key}`),
        magic: { sets: keyed((key) => `ref_magic_set_${key}`) },
        onePiece: { sets: { "romance-dawn": romanceDawn } },
        lorcana: { sets: keyed((key) => `ref_lorcana_set_${key}`) },
      } as never,
      { catalogItemIds: [luffyId] as never },
    );
    return {
      catalog_item_id: luffyId,
      language_code: "en",
      field_values: fieldValues,
      item_references: itemReferences,
      product_references: productReferences,
    };
  }

  /** The seeded print as it would stand before any reconciliation recorded its Scrydex reference. */
  const withoutScrydexReference = (item: SeededItem): SeededItem => ({
    ...item,
    item_references: item.item_references.filter((reference) => reference.providerKey !== "scrydex"),
  });

  const withArtVariant = (item: SeededItem, value: JsonValue): SeededItem => ({
    ...item,
    field_values: item.field_values.map((entry) =>
      entry.fieldId === fieldId("card-variant") ? { ...entry, value } : entry,
    ),
  });

  /**
   * The seeded print as Scrydex publishes a card: printed number, name, type and expansion. `id`
   * defaults to Scrydex's standard-print id, the lowercased printed number.
   */
  function scrydexObservation(
    item: SeededItem,
    overrides: Readonly<{ name?: string; id?: string; printing?: string }> = {},
  ) {
    const value = (key: string) => item.field_values.find((entry) => entry.fieldId === fieldId(key))?.value;
    const cardNumber = String(value("card-number"));
    const cardName = (value("card-name") as { values: { en: string } }).values.en;
    return requireCatalogProviderSourceObservation({
      contract: scrydexOnePieceCardPrintSourceObservationMappingContract,
      observedAt: "2026-12-16T00:00:00Z",
      payload: {
        kind: "one-piece-card",
        ...(overrides.printing ? { cardVariantKey: overrides.printing, cardVariantLabel: overrides.printing } : {}),
        card: {
          id: overrides.id ?? cardNumber.toLowerCase(),
          name: overrides.name ?? cardName,
          number: cardNumber.slice(cardNumber.indexOf("-") + 1),
          printed_number: cardNumber,
          rarity: "Leader",
          rarity_code: "L",
          type: "Leader",
          language_code: "en",
          expansion: {
            id: "op-01",
            name: "Romance Dawn",
            code: "OP-01",
            total: 121,
            release_date: "2022-12-02",
            language_code: "en",
          },
        },
        sourceUrl: "https://api.scrydex.com/onepiece/v1/expansions/op-01/cards",
      },
    });
  }

  /** Postgres jsonb `@>`: objects by key, arrays by any element, scalars by equality. */
  function contains(container: unknown, contained: unknown): boolean {
    if (Array.isArray(contained)) {
      return Array.isArray(container) && contained.every((entry) => container.some((held) => contains(held, entry)));
    }
    if (contained !== null && typeof contained === "object") {
      return (
        container !== null &&
        typeof container === "object" &&
        !Array.isArray(container) &&
        Object.entries(contained).every(([key, entry]) => contains((container as Record<string, unknown>)[key], entry))
      );
    }
    return container === contained;
  }

  function catalogItemsDb(items: readonly SeededItem[]): CatalogProviderDuplicatePreventionDb {
    return {
      query: async <T>(sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("FROM catalog_items AS print_candidate")) {
          const [ids, providerKey, itemPrefix, linkPrefix, artFieldKey] = values as [
            string[],
            string,
            string,
            string,
            string,
          ];
          const keys = (references: SeededItem["item_references"], prefix: string) =>
            references
              .filter((reference) => reference.providerKey === providerKey && reference.externalKey.startsWith(prefix))
              .map((reference) => reference.externalKey);
          const rows = items
            .filter((item) => ids.includes(item.catalog_item_id))
            .map((item) => ({
              catalog_item_id: item.catalog_item_id,
              provider_item_keys: keys(item.item_references, itemPrefix),
              provider_link_keys: keys(item.product_references, linkPrefix),
              art_variant: item.field_values.find((entry) => entry.fieldId === fieldId(artFieldKey))?.value ?? null,
            }));
          return { rowCount: rows.length, rows: rows as T[] };
        }
        if (sql.includes("FROM catalog_external_product_references AS reference") && sql.includes("LIMIT 1")) {
          // The source-observation-link rule: the item owning this exact provider Product reference.
          const owner = items.find((item) =>
            item.product_references.some(
              (reference) => reference.providerKey === values[0] && reference.externalKey === values[1],
            ),
          );
          return {
            rowCount: owner ? 1 : 0,
            rows: (owner ? [{ catalog_item_id: owner.catalog_item_id }] : []) as T[],
          };
        }
        const matches =
          sql.includes("FROM catalog_items AS item") && sql.includes("item.status NOT IN")
            ? items.filter(
                (item) =>
                  item.language_code === values[0] &&
                  values.slice(1).every((operand) => contains(item.field_values, JSON.parse(String(operand)))),
              )
            : [];
        return { rowCount: matches.length, rows: matches.map(({ catalog_item_id }) => ({ catalog_item_id })) as T[] };
      },
    };
  }

  // The observation's own provider and external key, exactly as the normalizer emits them.
  const resolve = (items: SeededItem | readonly SeededItem[], observation: ReturnType<typeof scrydexObservation>) =>
    resolveCatalogProviderDuplicatePrevention({
      db: catalogItemsDb("catalog_item_id" in items ? [items] : items),
      profile: scrydexOnePieceCardPrintProviderProfile,
      providerKey: observation.providerKey,
      externalKey: observation.externalKey,
      normalized: observation.normalized,
      catalog,
      // The seeded set the Scrydex hierarchy resolves Romance Dawn to.
      resolvedReference: { typeKey: "set", referenceRecordId: romanceDawn },
    });

  it("matches the seeded print through set, card number, name and card type", async () => {
    const item = await seededLuffy();
    const observation = scrydexObservation(item);

    expect(observation.externalKey).toBe("card:op01-003");
    expect(item.item_references).toContainEqual({ providerKey: "scrydex", externalKey: "card:op01-003" });
    expect(await resolve(item, observation)).toMatchObject({
      status: "matched",
      catalogItemId: luffyId,
      ruleKey: "one-piece-card-print-deterministic-fields",
    });
  });

  it("does not reuse the seeded print for a different card at the same number", async () => {
    const item = await seededLuffy();

    expect(await resolve(item, scrydexObservation(item, { name: "Roronoa Zoro" }))).toMatchObject({ status: "none" });
  });

  it("blocks a different Scrydex print with identical printed fields instead of refreshing the seed", async () => {
    const item = await seededLuffy();
    const parallel = scrydexObservation(item, { id: "op01-003-p1" });

    expect(parallel.externalKey).toBe("card:op01-003-p1");
    expect(parallel.normalized).toMatchObject({ cardNumber: "OP01-003", name: "Monkey.D.Luffy", cardType: "Leader" });
    expect(await resolve(item, parallel)).toMatchObject({
      status: "blocked",
      ruleKey: "one-piece-card-print-deterministic-fields",
      candidateCatalogItemIds: [luffyId],
      diagnosticText: expect.stringContaining(
        `Catalog Item ${luffyId} holds scrydex print card:op01-003, not card:op01-003-p1`,
      ),
    });
  });

  it("blocks a print another Scrydex source-observation link already owns", async () => {
    const item = withoutScrydexReference(await seededLuffy());
    const linked = {
      ...item,
      product_references: [...item.product_references, { providerKey: "scrydex", externalKey: "en:card:op01-003-p1" }],
    };

    expect(await resolve(linked, scrydexObservation(item))).toMatchObject({
      status: "blocked",
      diagnosticText: expect.stringContaining("holds scrydex print en:card:op01-003-p1, not card:op01-003"),
    });
    expect(await resolve(linked, scrydexObservation(item, { id: "op01-003-p1" }))).toMatchObject({
      status: "matched",
      catalogItemId: luffyId,
    });
  });

  it("blocks when any retained Scrydex key contradicts, even beside one that matches", async () => {
    const item = await seededLuffy();
    const mixedItemKeys = {
      ...item,
      item_references: [...item.item_references, { providerKey: "scrydex", externalKey: "card:op01-003-p1" }],
    };
    const mixedLinkKeys = {
      ...item,
      product_references: [...item.product_references, { providerKey: "scrydex", externalKey: "en:card:op01-003-p1" }],
    };

    for (const mixed of [mixedItemKeys, mixedLinkKeys]) {
      expect(await resolve(mixed, scrydexObservation(item))).toMatchObject({
        status: "blocked",
        diagnosticText: expect.stringContaining("card:op01-003-p1, not card:op01-003"),
      });
    }
  });

  describe("when the card has several printings in its set", () => {
    // Scrydex writes its ids and variant names in mixed case; the Catalog Item projection lowercases both.
    const id = "OP01-003";
    const holding = (item: SeededItem, catalogItemId: string, key: string): SeededItem => ({
      ...withoutScrydexReference(item),
      catalog_item_id: catalogItemId,
      product_references: [{ providerKey: "scrydex", externalKey: `en:${key}`.toLowerCase() }],
    });

    it("passes over the Items of the card's other printings, whichever was promoted first", async () => {
      const item = await seededLuffy();
      const ordinary = holding(item, "cat_ordinary", "card:OP01-003");
      const altArt = holding(item, "cat_alt_art", "card:OP01-003:altArt");
      const print = (printing?: string) => scrydexObservation(item, { id, ...(printing ? { printing } : {}) });

      expect(print("altArt").externalKey).toBe("card:OP01-003:altArt");
      expect(await resolve(ordinary, print("altArt"))).toMatchObject({ status: "none" });
      expect(await resolve(altArt, print())).toMatchObject({ status: "none" });
      expect(await resolve(altArt, print("mangaAltArt"))).toMatchObject({ status: "none" });
      expect(await resolve([ordinary, altArt], print())).toMatchObject({
        status: "matched",
        catalogItemId: "cat_ordinary",
      });
      expect(await resolve([ordinary, altArt], print("altArt"))).toMatchObject({
        status: "matched",
        catalogItemId: "cat_alt_art",
      });
    });

    it("passes over an Item that holds another printing's card reference", async () => {
      const item = await seededLuffy();
      expect(item.item_references).toContainEqual({ providerKey: "scrydex", externalKey: "card:op01-003" });
      expect(await resolve(item, scrydexObservation(item, { id, printing: "altArt" }))).toMatchObject({
        status: "none",
      });
    });

    it("lets only the ordinary printing reuse an Item that says nothing about its printing", async () => {
      const item = await seededLuffy();
      const unmarked: SeededItem = {
        ...withoutScrydexReference(item),
        catalog_item_id: "cat_unmarked",
        field_values: item.field_values.filter((entry) => entry.fieldId !== fieldId("card-variant")),
      };

      expect(await resolve(unmarked, scrydexObservation(item, { id }))).toMatchObject({
        status: "matched",
        catalogItemId: "cat_unmarked",
      });
      expect(await resolve(unmarked, scrydexObservation(item, { id, printing: "altArt" }))).toMatchObject({
        status: "blocked",
        candidateCatalogItemIds: ["cat_unmarked"],
      });
    });

    it("still blocks an Item that holds another card's key, or two printings of this one", async () => {
      const item = await seededLuffy();
      const anotherCard = holding(item, "cat_other", "card:OP01-0031:altArt");
      const both = {
        ...holding(item, "cat_both", "card:OP01-003:altArt"),
        item_references: [{ providerKey: "scrydex", externalKey: "card:op01-003" }],
      };

      expect(await resolve(anotherCard, scrydexObservation(item, { id }))).toMatchObject({
        status: "blocked",
        candidateCatalogItemIds: ["cat_other"],
      });
      for (const observation of [
        scrydexObservation(item, { id }),
        scrydexObservation(item, { id, printing: "altArt" }),
      ]) {
        expect(await resolve(both, observation)).toMatchObject({
          status: "blocked",
          candidateCatalogItemIds: ["cat_both"],
        });
      }
    });
  });

  it("names the contradicting candidate instead of reporting plain ambiguity when several items match", async () => {
    const item = await seededLuffy();
    const parallelItem: SeededItem = {
      ...item,
      catalog_item_id: "cat_luffy_romance_dawn_parallel",
      item_references: [{ providerKey: "scrydex", externalKey: "card:op01-003-p1" }],
    };

    expect(await resolve([item, parallelItem], scrydexObservation(item, { id: "op01-003-p1" }))).toMatchObject({
      status: "blocked",
      candidateCatalogItemIds: [luffyId, "cat_luffy_romance_dawn_parallel"],
      diagnosticText: expect.stringContaining(`Catalog Item ${luffyId} holds scrydex print card:op01-003`),
    });
  });

  it("blocks an item a source-observation link selects first when its other retained key disputes the print", async () => {
    const item = await seededLuffy();
    const linkedStandard = {
      ...withoutScrydexReference(item),
      product_references: [...item.product_references, { providerKey: "scrydex", externalKey: "en:card:op01-003" }],
    };
    const disputed = {
      ...linkedStandard,
      item_references: [...linkedStandard.item_references, { providerKey: "scrydex", externalKey: "card:op01-003-p1" }],
    };
    // The full profile tries the source-observation link before the field match.
    expect(
      scrydexOnePieceCardPrintProviderProfile.duplicatePreventionMapping.rules.map((rule) => rule.ruleKey),
    ).toEqual([
      "exact-external-catalog-item-reference",
      "source-observation-link",
      "one-piece-card-print-deterministic-fields",
      "future-provider-bridge-review",
    ]);

    expect(await resolve(linkedStandard, scrydexObservation(item))).toMatchObject({
      status: "matched",
      catalogItemId: luffyId,
      ruleKey: "source-observation-link",
    });
    expect(await resolve(disputed, scrydexObservation(item))).toMatchObject({
      status: "blocked",
      ruleKey: "source-observation-link",
      candidateCatalogItemIds: [luffyId],
      diagnosticText: expect.stringContaining(
        `Catalog Item ${luffyId} holds scrydex print card:op01-003-p1, not card:op01-003`,
      ),
    });
  });

  describe("before the seed holds a Scrydex reference", () => {
    it("blocks the Standard Art seed for every Scrydex print until its card reference is linked", async () => {
      const item = withoutScrydexReference(await seededLuffy());

      for (const id of ["op01-003", "op01-003-p1"]) {
        expect(await resolve(item, scrydexObservation(item, { id }))).toMatchObject({
          status: "blocked",
          candidateCatalogItemIds: [luffyId],
          diagnosticText: expect.stringContaining(
            `Catalog Item ${luffyId} records card-variant "Standard Art" but holds no scrydex print reference`,
          ),
        });
      }
    });

    it("blocks an item recording another art variant", async () => {
      const item = withArtVariant(withoutScrydexReference(await seededLuffy()), "Alternate Art");

      expect(await resolve(item, scrydexObservation(item))).toMatchObject({
        status: "blocked",
        diagnosticText: expect.stringContaining('records card-variant "Alternate Art"'),
      });
    });

    it("still matches an item with no Scrydex reference and no recorded art variant", async () => {
      const seeded = withoutScrydexReference(await seededLuffy());
      const item = {
        ...seeded,
        field_values: seeded.field_values.filter((entry) => entry.fieldId !== fieldId("card-variant")),
      };

      expect(await resolve(item, scrydexObservation(item))).toMatchObject({
        status: "matched",
        catalogItemId: luffyId,
      });
    });
  });
});
