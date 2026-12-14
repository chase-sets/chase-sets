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
/** A printing dimension with options no TCGplayer printing name maps to, so an unknown printing could be either. */
const specialtyPrinting = dimension("dim_printing", "Printing", [
  ["normal", "Normal"],
  ["holofoil", "Holofoil"],
  ["cosmos-holo", "Cosmos Holo"],
  ["cracked-ice", "Cracked Ice Holo"],
]);

function target(overrides: Partial<ChannelSkuCatalogTarget> = {}): ChannelSkuCatalogTarget {
  return {
    catalogItemId: "cat_eevee",
    status: "active",
    languageCode: "en",
    productSchema: schema(condition, printing),
    exactSelection: null,
    productReferenceCatalogItemId: "cat_eevee",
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

  it("links through an exact Catalog Product reference only when the SKU's own facts agree with it", () => {
    const agreeing = [
      { dimensionId: "dim_condition", optionId: "opt_near-mint" },
      { dimensionId: "dim_printing", optionId: "opt_holofoil" },
    ];
    expect(resolveChannelSku(facts, target({ exactSelection: agreeing }))).toMatchObject({
      kind: "matched",
      selectedOptions: agreeing,
    });
    // A reference naming another condition or printing than TCGplayer reports is never trusted.
    for (const exactSelection of [
      [
        { dimensionId: "dim_condition", optionId: "opt_good" },
        { dimensionId: "dim_printing", optionId: "opt_holofoil" },
      ],
      [
        { dimensionId: "dim_condition", optionId: "opt_near-mint" },
        { dimensionId: "dim_printing", optionId: "opt_normal" },
      ],
    ]) {
      expect(resolveChannelSku(facts, target({ exactSelection }))).toEqual({
        kind: "excluded",
        reason: "catalog-reference-conflict",
      });
    }
    const withLanguage = target({
      productSchema: schema(condition, printing, language),
      exactSelection: [...agreeing, { dimensionId: "dim_language", optionId: "opt_en" }],
    });
    expect(resolveChannelSku({ ...facts, language: "Japanese" }, withLanguage)).toEqual({
      kind: "excluded",
      reason: "catalog-reference-conflict",
    });
    // The reference cannot stand in for a language the item does not carry, either.
    expect(resolveChannelSku({ ...facts, language: "Japanese" }, target({ exactSelection: agreeing }))).toEqual({
      kind: "excluded",
      reason: "language-not-in-catalog",
    });
  });

  it("holds out an exact reference on a different Catalog Item than the SKU's provider product", () => {
    const exactSelection = [
      { dimensionId: "dim_condition", optionId: "opt_near-mint" },
      { dimensionId: "dim_printing", optionId: "opt_holofoil" },
    ];
    expect(resolveChannelSku(facts, target({ exactSelection, productReferenceCatalogItemId: "cat_flareon" }))).toEqual({
      kind: "excluded",
      reason: "catalog-reference-conflict",
    });
    // Without a provider product mapping, the reference's item stands but its options still need proof.
    expect(resolveChannelSku(facts, target({ exactSelection, productReferenceCatalogItemId: null }))).toMatchObject({
      kind: "matched",
    });
  });

  it("asks rather than trusting an exact reference when the facts cannot settle a dimension", () => {
    const exactSelection = [
      { dimensionId: "dim_condition", optionId: "opt_near-mint" },
      { dimensionId: "dim_printing", optionId: "opt_cosmos-holo" },
    ];
    const specialty = target({ productSchema: schema(condition, specialtyPrinting), exactSelection });
    const galaxy = { ...facts, printing: "Galaxy Foil" };
    expect(resolveChannelSku(galaxy, specialty)).toMatchObject({
      kind: "needs-you",
      question: "choose-printing",
      optionIds: ["opt_cosmos-holo", "opt_cracked-ice"],
    });
    // The seller's answer must agree with the reference too.
    expect(
      resolveChannelSku(galaxy, specialty, [{ dimensionId: "dim_printing", optionId: "opt_cracked-ice" }]),
    ).toEqual({ kind: "excluded", reason: "catalog-reference-conflict" });
    expect(
      resolveChannelSku(galaxy, specialty, [{ dimensionId: "dim_printing", optionId: "opt_cosmos-holo" }]),
    ).toMatchObject({ kind: "matched", productId: expect.stringContaining("opt_cosmos-holo") });
    // A reference naming an option the facts rule out is a conflict, not a question.
    expect(
      resolveChannelSku(galaxy, {
        ...specialty,
        exactSelection: [exactSelection[0]!, { dimensionId: "dim_printing", optionId: "opt_holofoil" }],
      }),
    ).toEqual({ kind: "excluded", reason: "catalog-reference-conflict" });
  });

  it("never lets a seller answer override a fact TCGplayer reports", () => {
    expect(resolveChannelSku(facts, target(), [{ dimensionId: "dim_printing", optionId: "opt_normal" }])).toMatchObject(
      { kind: "matched", productId: expect.stringContaining("opt_holofoil") },
    );
  });

  it("asks which printing only among the options an unknown TCGplayer printing could still be", () => {
    const galaxy = { ...facts, printing: "Galaxy Foil" };
    const specialty = target({ productSchema: schema(condition, specialtyPrinting) });
    expect(resolveChannelSku(galaxy, specialty)).toEqual({
      kind: "needs-you",
      question: "choose-printing",
      catalogItemId: "cat_eevee",
      dimensionId: "dim_printing",
      optionIds: ["opt_cosmos-holo", "opt_cracked-ice"],
      selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_near-mint" }],
    });
    // Normal and Holofoil are printings TCGplayer names itself; a Galaxy Foil SKU is neither.
    for (const optionId of ["opt_normal", "opt_holofoil"]) {
      expect(resolveChannelSku(galaxy, specialty, [{ dimensionId: "dim_printing", optionId }])).toMatchObject({
        kind: "needs-you",
        optionIds: ["opt_cosmos-holo", "opt_cracked-ice"],
      });
    }
    const answered = resolveChannelSku(galaxy, specialty, [
      { dimensionId: "dim_printing", optionId: "opt_cracked-ice" },
    ]);
    expect(answered).toMatchObject({ kind: "matched", productId: expect.stringContaining("opt_cracked-ice") });
  });

  it("holds out a known fact that contradicts every Catalog option, whatever the seller picks", () => {
    const nearMintOnly = dimension("dim_condition", "Condition", [["near-mint", "Near Mint"]]);
    const normalOnly = dimension("dim_printing", "Printing", [["normal", "Normal"]]);
    const narrow = target({ productSchema: schema(nearMintOnly, normalOnly) });
    const damaged = { ...facts, condition: "Damaged", printing: "Normal" };
    expect(resolveChannelSku(damaged, narrow)).toEqual({ kind: "excluded", reason: "condition-not-in-catalog" });
    expect(resolveChannelSku(damaged, narrow, [{ dimensionId: "dim_condition", optionId: "opt_near-mint" }])).toEqual({
      kind: "excluded",
      reason: "condition-not-in-catalog",
    });
    expect(resolveChannelSku(facts, narrow)).toEqual({ kind: "excluded", reason: "printing-not-in-catalog" });
    expect(resolveChannelSku(facts, narrow, [{ dimensionId: "dim_printing", optionId: "opt_normal" }])).toEqual({
      kind: "excluded",
      reason: "printing-not-in-catalog",
    });
    // An unknown printing is held out too when every option is a printing TCGplayer names otherwise.
    expect(
      resolveChannelSku({ ...facts, printing: "Surge Foil" }, target(), [
        { dimensionId: "dim_printing", optionId: "opt_holofoil" },
      ]),
    ).toEqual({ kind: "excluded", reason: "printing-not-in-catalog" });
  });

  it("ignores a seller answer for an option the Catalog no longer allows", () => {
    const resolution = resolveChannelSku(
      { ...facts, printing: "Galaxy Foil" },
      target({ productSchema: schema(condition, specialtyPrinting) }),
      [{ dimensionId: "dim_printing", optionId: "opt_retired" }],
    );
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
    // A known language the item has no option for is not carried; the seller is not asked to relabel it.
    expect(resolveChannelSku({ ...facts, language: "Korean" }, withLanguage)).toEqual({
      kind: "excluded",
      reason: "language-not-in-catalog",
    });
    // An unknown language cannot be English or Japanese either; it is asked only among other options.
    expect(resolveChannelSku({ ...facts, language: "Phyrexian" }, withLanguage)).toEqual({
      kind: "excluded",
      reason: "language-not-in-catalog",
    });
    const withOther = target({
      productSchema: schema(
        condition,
        printing,
        dimension("dim_language", "Language", [
          ["en", "English"],
          ["ja", "Japanese"],
          ["other", "Other"],
        ]),
      ),
    });
    expect(resolveChannelSku({ ...facts, language: "Phyrexian" }, withOther)).toMatchObject({
      kind: "needs-you",
      question: "choose-language",
      dimensionId: "dim_language",
      optionIds: ["opt_other"],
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
      optionIds: ["opt_first", "opt_unlimited"],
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
    const ambiguousTarget = target({ productSchema: schema(condition, ambiguous) });
    expect(resolveChannelSku(facts, ambiguousTarget)).toMatchObject({
      kind: "needs-you",
      question: "choose-printing",
      optionIds: ["opt_holofoil", "opt_foil"],
    });
    expect(
      resolveChannelSku(facts, ambiguousTarget, [{ dimensionId: "dim_printing", optionId: "opt_foil" }]),
    ).toMatchObject({ kind: "matched", productId: expect.stringContaining("opt_foil") });
  });
});
