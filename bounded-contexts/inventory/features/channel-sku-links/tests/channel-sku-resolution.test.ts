import { describe, expect, it } from "vitest";
import type { TcgplayerSkuFacts } from "@chase-sets/tcgplayer-market-observations/sku-facts";
import { resolveChannelSku, type ChannelSkuCatalogTarget } from "../domain/resolution";
import type {
  InventoryProductDimension,
  InventoryProductSchema,
} from "../../inventory-items/integrations/catalog/versioning";

function dimension(
  dimensionId: string,
  dimensionName: string,
  options: readonly [string, string][],
  required = true,
): InventoryProductDimension {
  return {
    dimensionId,
    dimensionName,
    required,
    appliesWhen: [],
    allowedOptions: options.map(([code, label]) => ({ optionId: `opt_${code}`, code, label })),
  };
}

function schema(...dimensions: InventoryProductDimension[]): InventoryProductSchema {
  return {
    canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
    dimensions,
  };
}

const condition = dimension("dim_condition", "Condition", [
  ["near-mint", "Near Mint"],
  ["excellent", "Excellent"],
  ["good", "Good"],
]);
const printing = dimension("dim_printing", "Printing", [
  ["normal", "Normal"],
  ["holofoil", "Holofoil"],
]);
const language = dimension("dim_language", "Language", [
  ["en", "English"],
  ["ja", "Japanese"],
]);

function target(overrides: Partial<ChannelSkuCatalogTarget> = {}): ChannelSkuCatalogTarget {
  return {
    catalogItemId: "cat_eevee",
    status: "active",
    languageCode: "en",
    productSchema: schema(condition, printing),
    exactSelection: null,
    ...overrides,
  };
}

const facts: TcgplayerSkuFacts = {
  skuId: "7001001",
  productId: "610001",
  condition: "Near Mint",
  printing: "Holofoil",
  language: "English",
};

describe("resolving a TCGplayer SKU to one exact Catalog Product", () => {
  it("maps the SKU's condition and printing onto the Catalog Item's options", () => {
    expect(resolveChannelSku(facts, target())).toEqual({
      kind: "matched",
      catalogItemId: "cat_eevee",
      productId: "cat_eevee::dim_condition:opt_near-mint|dim_printing:opt_holofoil",
      selectedOptions: [
        { dimensionId: "dim_condition", optionId: "opt_near-mint" },
        { dimensionId: "dim_printing", optionId: "opt_holofoil" },
      ],
    });
  });

  it("uses Catalog's TCGplayer vocabulary for played conditions", () => {
    const resolution = resolveChannelSku({ ...facts, condition: "Lightly Played" }, target());
    expect(resolution.kind === "matched" && resolution.selectedOptions[0]).toEqual({
      dimensionId: "dim_condition",
      optionId: "opt_excellent",
    });
  });

  it("prefers an exact Catalog Product reference for the SKU", () => {
    const exactSelection = [
      { dimensionId: "dim_condition", optionId: "opt_good" },
      { dimensionId: "dim_printing", optionId: "opt_normal" },
    ];
    const resolution = resolveChannelSku(facts, target({ exactSelection }));
    expect(resolution).toMatchObject({ kind: "matched", selectedOptions: exactSelection });
  });

  it("asks the seller which printing when TCGplayer's printing has no Catalog option", () => {
    const surge = { ...facts, printing: "Surge Foil" };
    expect(resolveChannelSku(surge, target())).toEqual({
      kind: "needs-you",
      question: "choose-printing",
      catalogItemId: "cat_eevee",
      dimensionId: "dim_printing",
      selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_near-mint" }],
    });
    const answered = resolveChannelSku(surge, target(), [{ dimensionId: "dim_printing", optionId: "opt_holofoil" }]);
    expect(answered).toMatchObject({ kind: "matched", productId: expect.stringContaining("opt_holofoil") });
  });

  it("ignores a seller answer for an option the Catalog no longer allows", () => {
    const resolution = resolveChannelSku({ ...facts, printing: "Surge Foil" }, target(), [
      { dimensionId: "dim_printing", optionId: "opt_retired" },
    ]);
    expect(resolution).toMatchObject({ kind: "needs-you", question: "choose-printing" });
  });

  it("never assumes English: the language must match the Catalog Item or a Catalog option", () => {
    expect(resolveChannelSku({ ...facts, language: "Japanese" }, target())).toEqual({
      kind: "excluded",
      reason: "language-not-in-catalog",
    });
    expect(resolveChannelSku({ ...facts, language: "Phyrexian" }, target())).toEqual({
      kind: "excluded",
      reason: "language-not-in-catalog",
    });
    const japaneseItem = target({ languageCode: "ja" });
    expect(resolveChannelSku({ ...facts, language: "Japanese" }, japaneseItem)).toMatchObject({ kind: "matched" });
    expect(resolveChannelSku(facts, japaneseItem)).toMatchObject({ reason: "language-not-in-catalog" });
  });

  it("selects a language option when the Catalog Item models language, and asks when it cannot", () => {
    const withLanguage = target({ productSchema: schema(condition, printing, language), languageCode: "en" });
    expect(resolveChannelSku({ ...facts, language: "Japanese" }, withLanguage)).toMatchObject({
      kind: "matched",
      selectedOptions: expect.arrayContaining([{ dimensionId: "dim_language", optionId: "opt_ja" }]),
    });
    expect(resolveChannelSku({ ...facts, language: "Korean" }, withLanguage)).toMatchObject({
      kind: "needs-you",
      question: "choose-language",
      dimensionId: "dim_language",
    });
  });

  it("holds out a printing or condition the Catalog Item cannot represent", () => {
    const conditionOnly = target({ productSchema: schema(condition) });
    expect(resolveChannelSku(facts, conditionOnly)).toEqual({ kind: "excluded", reason: "printing-not-in-catalog" });
    expect(resolveChannelSku({ ...facts, printing: "Normal" }, conditionOnly)).toMatchObject({ kind: "matched" });
    const sealed = target({ productSchema: null });
    expect(resolveChannelSku({ ...facts, condition: "Sealed", printing: "Sealed" }, sealed)).toEqual({
      kind: "matched",
      catalogItemId: "cat_eevee",
      productId: "cat_eevee::",
      selectedOptions: [],
    });
    expect(resolveChannelSku(facts, sealed)).toEqual({ kind: "excluded", reason: "condition-not-in-catalog" });
  });

  it("asks for any other required detail the Catalog models but TCGplayer does not report", () => {
    const edition = dimension("dim_edition", "Edition", [
      ["first", "1st Edition"],
      ["unlimited", "Unlimited"],
    ]);
    const withEdition = target({ productSchema: schema(condition, printing, edition) });
    expect(resolveChannelSku(facts, withEdition)).toMatchObject({
      kind: "needs-you",
      question: "choose-details",
      dimensionId: "dim_edition",
    });
    expect(
      resolveChannelSku(facts, withEdition, [{ dimensionId: "dim_edition", optionId: "opt_first" }]),
    ).toMatchObject({ kind: "matched" });
  });

  it("holds out SKUs whose product is missing or inactive in the Catalog", () => {
    expect(resolveChannelSku(facts, null)).toEqual({ kind: "excluded", reason: "not-in-catalog" });
    expect(resolveChannelSku(facts, target({ status: "draft" }))).toEqual({
      kind: "excluded",
      reason: "not-in-catalog",
    });
  });

  it("refuses an option that two Catalog options claim rather than picking one", () => {
    const ambiguous = dimension("dim_printing", "Printing", [
      ["holofoil", "Foil"],
      ["foil", "Holofoil"],
    ]);
    expect(resolveChannelSku(facts, target({ productSchema: schema(condition, ambiguous) }))).toMatchObject({
      kind: "needs-you",
      question: "choose-printing",
    });
  });
});
