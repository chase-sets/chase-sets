import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { normalizeProductSelection, resolveProductSelection } from "@chase-sets/product-selection";
import {
  tcgplayerAnyPrintingSynonyms,
  tcgplayerConditionSynonyms,
  tcgplayerYugiohPrintingSynonyms,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import type { TcgplayerSkuFacts } from "@chase-sets/tcgplayer-market-observations/sku-facts";
import {
  channelSkuPrintingConfirmationDimensionId,
  channelSkuPrintingConfirmationOptionId,
  resolveChannelSku,
  type ChannelSkuCatalogTarget,
} from "../domain/resolution";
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
/** A printing dimension with options no TCGplayer printing name maps to. */
const specialtyPrinting = dimension("dim_printing", "Printing", [
  ["normal", "Normal"],
  ["holofoil", "Holofoil"],
  ["cosmos-holo", "Cosmos Holo"],
  ["cracked-ice", "Cracked Ice Holo"],
]);
/** TCGplayer's "Holofoil" names both `holofoil` (Pokemon) and `foil` (Magic); an item carrying both is a real question. */
const holofoilOrFoil = dimension("dim_printing", "Printing", [
  ["normal", "Normal"],
  ["holofoil", "Holofoil"],
  ["foil", "Foil"],
]);

/** Catalog's seeded card blueprint: Form, then Condition for raw cards or grading for graded ones. */
const seeded = catalogSeedIds.dimensions;
function seededCardSchema(wrapped = false): InventoryProductSchema {
  const option = (optionId: string, code: string, label: string) => ({ optionId, code, label });
  const form: InventoryProductDimension = {
    dimensionId: seeded.form.dimensionId,
    dimensionName: "Form",
    required: true,
    appliesWhen: [],
    allowedOptions: [
      option(seeded.form.optionIds.raw, "raw", "Raw"),
      option(seeded.form.optionIds.graded, "graded", "Graded"),
      ...(wrapped ? [option(seeded.form.optionIds.wrapped, "original-wrapper", "Sealed in original wrapper")] : []),
    ],
  };
  const ids = seeded.condition.optionIds;
  const conditionDimension: InventoryProductDimension = {
    dimensionId: seeded.condition.dimensionId,
    dimensionName: "Condition",
    required: true,
    appliesWhen: [{ dimensionId: seeded.form.dimensionId, optionIds: [seeded.form.optionIds.raw] }],
    allowedOptions: [
      option(ids.pristine, "pristine", "Pristine"),
      option(ids.mint, "mint", "Mint"),
      option(ids.nearMint, "near-mint", "Near Mint"),
      option(ids.excellent, "excellent", "Excellent"),
      option(ids.good, "good", "Good"),
      option(ids.poor, "poor", "Poor"),
      option(ids.damaged, "damaged", "Damaged"),
    ],
  };
  const graded = [{ dimensionId: seeded.form.dimensionId, optionIds: [seeded.form.optionIds.graded] }];
  const gradingCompany: InventoryProductDimension = {
    dimensionId: seeded.gradingCompany.dimensionId,
    dimensionName: "Grading Company",
    required: true,
    appliesWhen: graded,
    allowedOptions: [option(seeded.gradingCompany.optionIds.psa, "psa", "PSA")],
  };
  const grade: InventoryProductDimension = {
    dimensionId: seeded.grade.dimensionId,
    dimensionName: "Grade",
    required: true,
    appliesWhen: graded,
    allowedOptions: [
      option(seeded.grade.optionIds.gemMint10, "gem-mint-10", "Gem Mint 10"),
      option(seeded.grade.optionIds.nm7, "nm-7", "NM 7"),
      option(seeded.grade.optionIds.mint9, "mint-9", "Mint 9"),
    ],
  };
  return schema(form, conditionDimension, gradingCompany, grade);
}
const seededConditionId: Readonly<Record<string, string>> = {
  pristine: seeded.condition.optionIds.pristine,
  mint: seeded.condition.optionIds.mint,
  "near-mint": seeded.condition.optionIds.nearMint,
  excellent: seeded.condition.optionIds.excellent,
  good: seeded.condition.optionIds.good,
  poor: seeded.condition.optionIds.poor,
  damaged: seeded.condition.optionIds.damaged,
};
/** A Yu-Gi-Oh card's printing dimension, keyed the way Catalog's Yu-Gi-Oh profile maps TCGplayer editions. */
const yugiohEdition = dimension("dim_printing", "Printing", [
  ["unlimited", "Unlimited"],
  ["first-edition", "1st Edition"],
  ["limited", "Limited"],
  ["duel-terminal", "Duel Terminal"],
]);

function target(overrides: Partial<ChannelSkuCatalogTarget> = {}): ChannelSkuCatalogTarget {
  return {
    catalogItemId: "cat_eevee",
    status: "active",
    languageCode: "en",
    productSchema: schema(condition, printing),
    exactSelection: null,
    productReferenceCatalogItemId: "cat_eevee",
    cardVariant: null,
    cardNumber: null,
    blueprintId: null,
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
      formEvidence: null,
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

  it("asks rather than trusting an exact reference when the facts name two options", () => {
    const exactSelection = [
      { dimensionId: "dim_condition", optionId: "opt_near-mint" },
      { dimensionId: "dim_printing", optionId: "opt_foil" },
    ];
    const both = target({ productSchema: schema(condition, holofoilOrFoil), exactSelection });
    expect(resolveChannelSku(facts, both)).toMatchObject({
      kind: "needs-you",
      question: "choose-printing",
      optionIds: ["opt_holofoil", "opt_foil"],
    });
    // The seller's answer must agree with the reference too.
    expect(resolveChannelSku(facts, both, [{ dimensionId: "dim_printing", optionId: "opt_holofoil" }])).toEqual({
      kind: "excluded",
      reason: "catalog-reference-conflict",
    });
    expect(resolveChannelSku(facts, both, [{ dimensionId: "dim_printing", optionId: "opt_foil" }])).toMatchObject({
      kind: "matched",
      productId: expect.stringContaining("opt_foil"),
    });
    // A reference naming an option the facts rule out is a conflict, not a question.
    expect(
      resolveChannelSku(facts, {
        ...both,
        exactSelection: [exactSelection[0]!, { dimensionId: "dim_printing", optionId: "opt_normal" }],
      }),
    ).toEqual({ kind: "excluded", reason: "catalog-reference-conflict" });
  });

  it("never lets a seller answer override a fact TCGplayer reports", () => {
    expect(resolveChannelSku(facts, target(), [{ dimensionId: "dim_printing", optionId: "opt_normal" }])).toMatchObject(
      { kind: "matched", productId: expect.stringContaining("opt_holofoil") },
    );
  });

  it("asks which printing only between the options TCGplayer's printing name means", () => {
    const both = target({ productSchema: schema(condition, holofoilOrFoil) });
    expect(resolveChannelSku(facts, both)).toEqual({
      kind: "needs-you",
      question: "choose-printing",
      catalogItemId: "cat_eevee",
      dimensionId: "dim_printing",
      optionIds: ["opt_holofoil", "opt_foil"],
      selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_near-mint" }],
      rawCandidate: null,
    });
    // Normal is not something a Holofoil SKU can be, so that answer is not taken.
    expect(resolveChannelSku(facts, both, [{ dimensionId: "dim_printing", optionId: "opt_normal" }])).toMatchObject({
      kind: "needs-you",
      optionIds: ["opt_holofoil", "opt_foil"],
    });
    expect(resolveChannelSku(facts, both, [{ dimensionId: "dim_printing", optionId: "opt_holofoil" }])).toMatchObject({
      kind: "matched",
      productId: expect.stringContaining("opt_holofoil"),
    });
  });

  it("holds out a printing Catalog's TCGplayer vocabulary does not know, even beside unrecognized options", () => {
    const specialty = target({ productSchema: schema(condition, specialtyPrinting) });
    for (const printing of ["Galaxy Foil", "Cosmos Holo", "1st Edition Holofoil", "Surge Foil"]) {
      expect(resolveChannelSku({ ...facts, printing }, specialty)).toEqual({
        kind: "excluded",
        reason: "printing-not-in-catalog",
      });
      for (const optionId of ["opt_cosmos-holo", "opt_cracked-ice", "opt_normal", "opt_holofoil"]) {
        expect(
          resolveChannelSku({ ...facts, printing }, specialty, [{ dimensionId: "dim_printing", optionId }]),
        ).toEqual({ kind: "excluded", reason: "printing-not-in-catalog" });
      }
    }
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
    const resolution = resolveChannelSku(facts, target({ productSchema: schema(condition, holofoilOrFoil) }), [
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
    // A known language the item has no option for is not carried; the seller is not asked to relabel it.
    expect(resolveChannelSku({ ...facts, language: "Korean" }, withLanguage)).toEqual({
      kind: "excluded",
      reason: "language-not-in-catalog",
    });
    // A language Chase Sets does not know is held out; it is never asked or guessed.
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
    expect(resolveChannelSku({ ...facts, language: "Phyrexian" }, withOther)).toEqual({
      kind: "excluded",
      reason: "language-not-in-catalog",
    });
    expect(
      resolveChannelSku({ ...facts, language: "Phyrexian" }, withOther, [
        { dimensionId: "dim_language", optionId: "opt_other" },
      ]),
    ).toEqual({ kind: "excluded", reason: "language-not-in-catalog" });
    // TCGplayer's own abbreviation reads as English too.
    expect(resolveChannelSku({ ...facts, language: "EN" }, withOther)).toMatchObject({
      kind: "matched",
      selectedOptions: expect.arrayContaining([{ dimensionId: "dim_language", optionId: "opt_en" }]),
    });
  });

  it("holds out a printing or condition the Catalog Item cannot represent", () => {
    const conditionOnly = target({ productSchema: schema(condition), cardVariant: "Standard Set" });
    expect(resolveChannelSku(facts, conditionOnly)).toEqual({ kind: "excluded", reason: "printing-not-in-catalog" });
    expect(resolveChannelSku({ ...facts, printing: "Normal" }, conditionOnly)).toMatchObject({ kind: "matched" });
    const sealed = target({ productSchema: null });
    // A sealed product has no printing to prove: a neutral one fits it, any other is held out.
    expect(resolveChannelSku({ ...facts, condition: "Sealed", printing: "Normal" }, sealed)).toMatchObject({
      kind: "matched",
    });
    expect(resolveChannelSku({ ...facts, condition: "Sealed", printing: "Holofoil" }, sealed)).toEqual({
      kind: "excluded",
      reason: "printing-not-in-catalog",
    });
    expect(resolveChannelSku({ ...facts, condition: "Sealed", printing: "Sealed" }, sealed)).toEqual({
      kind: "matched",
      catalogItemId: "cat_eevee",
      productId: "cat_eevee::",
      selectedOptions: [],
      formEvidence: null,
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

  describe("an option that applies only with another dimension's option", () => {
    const only = (
      of: InventoryProductDimension,
      optionId: string,
      dimensionId: string,
      ...optionIds: string[]
    ): InventoryProductDimension => ({
      ...of,
      allowedOptions: of.allowedOptions.map((option) =>
        option.optionId === optionId ? { ...option, appliesWhen: [{ dimensionId, optionIds }] } : option,
      ),
    });
    const edition = dimension("dim_edition", "Edition", [
      ["first", "1st Edition"],
      ["unlimited", "Unlimited"],
    ]);

    it("is left out of the question once the choices rule it out", () => {
      const firstOnly = (printed: string) =>
        target({ productSchema: schema(condition, printing, only(edition, "opt_first", "dim_printing", printed)) });
      expect(resolveChannelSku(facts, firstOnly("opt_normal"))).toMatchObject({ optionIds: ["opt_unlimited"] });
      expect(resolveChannelSku(facts, firstOnly("opt_holofoil"))).toMatchObject({
        optionIds: ["opt_first", "opt_unlimited"],
      });
      const answer = [{ dimensionId: "dim_edition", optionId: "opt_first" }];
      expect(resolveChannelSku(facts, firstOnly("opt_holofoil"), answer)).toMatchObject({ kind: "matched" });
      expect(resolveChannelSku(facts, firstOnly("opt_normal"), answer)).toMatchObject({
        question: "choose-details",
        optionIds: ["opt_unlimited"],
      });
    });

    it("holds out a fact whose option the choices rule out, and never asks between no options", () => {
      const holofoilFor = (graded: string) =>
        target({ productSchema: schema(condition, only(printing, "opt_holofoil", "dim_condition", graded)) });
      expect(resolveChannelSku(facts, holofoilFor("opt_near-mint"))).toMatchObject({ kind: "matched" });
      expect(resolveChannelSku(facts, holofoilFor("opt_good"))).toEqual({
        kind: "excluded",
        reason: "printing-not-in-catalog",
      });
      const none = only({ ...edition, allowedOptions: [edition.allowedOptions[0]!] }, "opt_first", "dim_gone", "opt_x");
      expect(resolveChannelSku(facts, target({ productSchema: schema(condition, printing, none) }))).toEqual({
        kind: "excluded",
        reason: "not-in-catalog",
      });
    });

    it("stays possible while the dimension it waits on is still to be chosen", () => {
      const waiting = only(printing, "opt_holofoil", "dim_edition", "opt_first");
      const item = target({ productSchema: schema(condition, waiting, edition) });
      expect(resolveChannelSku(facts, item)).toMatchObject({ kind: "needs-you", dimensionId: "dim_edition" });
      const choose = (optionId: string) => resolveChannelSku(facts, item, [{ dimensionId: "dim_edition", optionId }]);
      expect(choose("opt_first")).toMatchObject({ kind: "matched" });
      expect(choose("opt_unlimited")).not.toMatchObject({ kind: "matched" });
    });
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

describe("reading TCGplayer's names with Catalog's TCGplayer vocabulary", () => {
  // A Standard Set card: its variant proves the Normal printing these SKUs report.
  const seededTarget = () => target({ productSchema: seededCardSchema(), cardVariant: "Standard Set" });
  const allConditionIds = Object.values(seededConditionId);
  const raw = [{ dimensionId: seeded.form.dimensionId, optionId: seeded.form.optionIds.raw }];
  const graded = [{ dimensionId: seeded.form.dimensionId, optionId: seeded.form.optionIds.graded }];
  const assertedAt = "2026-12-14T18:00:00.000Z";
  const allRaw = { assertion: "all-raw", assertedAt, holdsGradedUnit: false, sellerMarkedSlab: false } as const;
  const rawProduct = (conditionId: string) => ({
    productId: `cat_eevee::${seeded.form.dimensionId}:${seeded.form.optionIds.raw}|${seeded.condition.dimensionId}:${conditionId}|${seeded.gradingCompany.dimensionId}:-|${seeded.grade.dimensionId}:-`,
    selectedOptions: [
      { dimensionId: seeded.form.dimensionId, optionId: seeded.form.optionIds.raw },
      { dimensionId: seeded.condition.dimensionId, optionId: conditionId },
    ],
  });
  const formOptions = [seeded.form.optionIds.raw, seeded.form.optionIds.graded];
  /** Held on the seller's one account-level question, carrying the Product a raw confirmation makes it. */
  const heldOnForm = (conditionId: string | null) => ({
    kind: "needs-you",
    question: "confirm-raw-listings",
    catalogItemId: "cat_eevee",
    dimensionId: seeded.form.dimensionId,
    optionIds: formOptions,
    selectedOptions: [],
    rawCandidate: conditionId === null ? null : rawProduct(conditionId),
  });
  const confirmedRaw = (conditionId: string, assertion: "all-raw" | "raw-except-marked" = "all-raw") => ({
    kind: "matched",
    catalogItemId: "cat_eevee",
    ...rawProduct(conditionId),
    formEvidence: {
      source: "seller-confirmed-raw",
      assertion,
      assertedAt,
      dimensionId: seeded.form.dimensionId,
      optionIds: formOptions,
    },
  });

  it("keeps raw and slab products and the default, and accepts the wrapper alone only on a moved promo", () => {
    const old = seededCardSchema();
    const promo = seededCardSchema(true);
    const select = (schema: InventoryProductSchema, selection: typeof raw) =>
      resolveProductSelection({ catalogItemId: "cat_eevee", schema, selection });
    const condition = { dimensionId: seeded.condition.dimensionId, optionId: seeded.condition.optionIds.nearMint };
    const company = { dimensionId: seeded.gradingCompany.dimensionId, optionId: seeded.gradingCompany.optionIds.psa };
    const grade = { dimensionId: seeded.grade.dimensionId, optionId: seeded.grade.optionIds.gemMint10 };
    const wrapper = { dimensionId: seeded.form.dimensionId, optionId: seeded.form.optionIds.wrapped };
    for (const selection of [
      [...raw, condition],
      [...graded, company, grade],
    ]) {
      expect(select(old, selection).problem).toBeNull();
      expect(select(promo, selection)).toEqual(select(old, selection));
    }
    expect(normalizeProductSelection(promo, {})).toEqual(normalizeProductSelection(old, {}));
    expect(select(old, [wrapper]).problem).not.toBeNull();
    expect(select(promo, [wrapper])).toMatchObject({
      problem: null,
      productId: `cat_eevee::${seeded.form.dimensionId}:${wrapper.optionId}|${seeded.condition.dimensionId}:-|${seeded.gradingCompany.dimensionId}:-|${seeded.grade.dimensionId}:-`,
    });
    for (const extra of [condition, company, grade]) expect(select(promo, [wrapper, extra]).problem).not.toBeNull();
  });

  it("keeps linked and unlinked TCGplayer promos on the same raw or slab choices after the move", () => {
    const promo = target({ productSchema: seededCardSchema(true), cardVariant: "Standard Set" });
    const nm = { ...facts, condition: "NM", printing: "Normal" };
    const id = seeded.condition.optionIds.nearMint;
    expect(resolveChannelSku(nm, promo)).toEqual(heldOnForm(id));
    expect(resolveChannelSku(nm, promo, [], allRaw)).toEqual(confirmedRaw(id));
    const slab = [
      ...graded,
      { dimensionId: seeded.gradingCompany.dimensionId, optionId: seeded.gradingCompany.optionIds.psa },
      { dimensionId: seeded.grade.dimensionId, optionId: seeded.grade.optionIds.gemMint10 },
    ];
    for (const selected of [rawProduct(id).selectedOptions, slab]) {
      const previous = resolveChannelSku(nm, seededTarget(), selected);
      expect(previous.kind).toBe("matched");
      expect(resolveChannelSku(nm, promo, selected)).toEqual(previous);
    }
    for (const condition of ["Unopened", "Sealed"]) {
      expect(resolveChannelSku({ ...nm, condition }, promo, [], allRaw)).toMatchObject({ kind: "excluded" });
    }
  });

  it("maps every TCGplayer condition name and abbreviation to its seeded condition once the seller says their listings are raw", () => {
    for (const { optionKey, providerValues } of tcgplayerConditionSynonyms) {
      for (const providerValue of providerValues) {
        for (const spelling of [providerValue, providerValue.toUpperCase(), ` ${providerValue.toLowerCase()} `]) {
          const sku = { ...facts, condition: spelling, printing: "Normal" };
          // The condition alone never proves a raw card: the SKU waits on the one account-level question.
          expect(resolveChannelSku(sku, seededTarget())).toEqual(heldOnForm(seededConditionId[optionKey]!));
          expect(resolveChannelSku(sku, seededTarget(), [], allRaw)).toEqual(
            confirmedRaw(seededConditionId[optionKey]!),
          );
        }
      }
    }
  });

  it("covers the abbreviations the seeded conditions are read from", () => {
    const expected: Readonly<Record<string, string>> = {
      NM: "near-mint",
      LP: "excellent",
      MP: "good",
      HP: "poor",
      DMG: "damaged",
      "Near-Mint": "near-mint",
      "Lightly Played": "excellent",
      "Moderately Played": "good",
      "Heavily Played": "poor",
    };
    for (const [providerValue, optionKey] of Object.entries(expected)) {
      expect(
        resolveChannelSku({ ...facts, condition: providerValue, printing: "Normal" }, seededTarget(), [], allRaw),
      ).toEqual(confirmedRaw(seededConditionId[optionKey]!));
    }
  });

  it("holds out a condition the vocabulary does not know, whatever seeded option the seller picks", () => {
    for (const condition of ["Sealed", "Unopened", "Played", "Graded", "PSA 10", "Near Mint Foil", "Gem Mint"]) {
      const sku = { ...facts, condition, printing: "Normal" };
      expect(resolveChannelSku(sku, seededTarget())).toEqual({ kind: "excluded", reason: "condition-not-in-catalog" });
      for (const optionId of allConditionIds) {
        expect(
          resolveChannelSku(sku, seededTarget(), [
            { dimensionId: seeded.form.dimensionId, optionId: seeded.form.optionIds.raw },
            { dimensionId: seeded.condition.dimensionId, optionId },
          ]),
        ).toEqual({ kind: "excluded", reason: "condition-not-in-catalog" });
      }
    }
  });

  it("never resolves a PSA 10 listed under a condition as raw unless the seller said their listings are raw", () => {
    // Graded slabs are listed on TCGplayer under a condition by the seller's own slab mapping:
    // a PSA 10 under Lightly Played, or under Near Mint.
    for (const [condition, conditionId] of [
      ["Lightly Played", seeded.condition.optionIds.excellent],
      ["Near Mint", seeded.condition.optionIds.nearMint],
    ] as const) {
      const slab = { ...facts, condition, printing: "Normal" };
      expect(resolveChannelSku(slab, seededTarget())).toEqual(heldOnForm(conditionId));
      // Catalog's SKU reference describes the provider product, not the seller's item: no form evidence.
      expect(
        resolveChannelSku(
          slab,
          target({ productSchema: seededCardSchema(), cardVariant: "Standard Set", exactSelection: [...raw] }),
        ),
      ).toEqual(heldOnForm(conditionId));
      // "Some are graded": nothing defaults while the seller marks slabs.
      const marking = { ...allRaw, assertion: "some-graded" } as const;
      expect(resolveChannelSku(slab, seededTarget(), [], marking)).toEqual(heldOnForm(conditionId));
      // The seller said their listings are raw cards: that statement is the evidence, and it is recorded.
      expect(resolveChannelSku(slab, seededTarget(), [], allRaw)).toEqual(confirmedRaw(conditionId));
      expect(resolveChannelSku(slab, seededTarget(), [], { ...allRaw, assertion: "raw-except-marked" })).toEqual(
        confirmedRaw(conditionId, "raw-except-marked"),
      );
      // Marked as a slab: the TCGplayer condition is the seller's mapping, not the card's condition,
      // so it is never filled; the slab's grading details are asked one at a time.
      expect(resolveChannelSku(slab, seededTarget(), graded, marking)).toEqual({
        kind: "needs-you",
        question: "choose-details",
        catalogItemId: "cat_eevee",
        dimensionId: seeded.gradingCompany.dimensionId,
        optionIds: [seeded.gradingCompany.optionIds.psa],
        selectedOptions: graded,
        rawCandidate: null,
      });
      const psa10 = [
        ...graded,
        { dimensionId: seeded.gradingCompany.dimensionId, optionId: seeded.gradingCompany.optionIds.psa },
        { dimensionId: seeded.grade.dimensionId, optionId: seeded.grade.optionIds.gemMint10 },
      ];
      // A SKU the seller marked as a slab stays graded even after they confirm the rest are raw.
      expect(resolveChannelSku(slab, seededTarget(), psa10, { ...allRaw, assertion: "raw-except-marked" })).toEqual({
        kind: "matched",
        catalogItemId: "cat_eevee",
        productId: `cat_eevee::${seeded.form.dimensionId}:${seeded.form.optionIds.graded}|${seeded.condition.dimensionId}:-|${seeded.gradingCompany.dimensionId}:${seeded.gradingCompany.optionIds.psa}|${seeded.grade.dimensionId}:${seeded.grade.optionIds.gemMint10}`,
        selectedOptions: psa10,
        formEvidence: { source: "seller-answer" },
      });
    }
  });

  it("asks about one SKU itself when a graded unit of its item is already in stock, unless every listing is raw", () => {
    const slab = { ...facts, condition: "NM", printing: "Normal" };
    for (const assertion of [null, "some-graded", "raw-except-marked"] as const) {
      const stocked = { ...allRaw, assertion, holdsGradedUnit: true };
      expect(resolveChannelSku(slab, seededTarget(), [], stocked)).toEqual({
        kind: "needs-you",
        question: "choose-form",
        catalogItemId: "cat_eevee",
        dimensionId: seeded.form.dimensionId,
        optionIds: formOptions,
        selectedOptions: [],
        rawCandidate: null,
      });
      expect(resolveChannelSku(slab, seededTarget(), raw, stocked)).toMatchObject({
        kind: "matched",
        formEvidence: { source: "seller-answer" },
      });
    }
    expect(resolveChannelSku(slab, seededTarget(), [], { ...allRaw, holdsGradedUnit: true })).toEqual(
      confirmedRaw(seeded.condition.optionIds.nearMint),
    );
  });

  it("asks again about a SKU the seller once marked as a slab, never defaulting it to raw", () => {
    // The mark outlives changed listing evidence; the seller's earlier answers do not.
    for (const condition of ["Near Mint", "Lightly Played"]) {
      const slab = { ...facts, condition, printing: "Normal" };
      for (const assertion of ["all-raw", "raw-except-marked"] as const) {
        expect(
          resolveChannelSku(slab, seededTarget(), [], { ...allRaw, assertion, sellerMarkedSlab: true }),
        ).toMatchObject({ kind: "needs-you", question: "choose-form", rawCandidate: null });
      }
      expect(
        resolveChannelSku(slab, seededTarget(), graded, {
          ...allRaw,
          assertion: "raw-except-marked",
          sellerMarkedSlab: true,
        }),
      ).toMatchObject({ kind: "needs-you", question: "choose-details" });
    }
  });

  it("holds a raw-only item on the same question, and holds out what cannot be raw or carried before asking", () => {
    const narrow = (codes: readonly string[]) => {
      const full = seededCardSchema();
      return {
        ...full,
        dimensions: full.dimensions.map((entry) =>
          entry.dimensionId === seeded.form.dimensionId
            ? { ...entry, allowedOptions: entry.allowedOptions.filter((option) => codes.includes(option.code)) }
            : entry,
        ),
      };
    };
    const nm = { ...facts, condition: "NM", printing: "Normal" };
    expect(resolveChannelSku(nm, target({ productSchema: narrow(["raw"]), cardVariant: "Standard Set" }))).toEqual({
      ...heldOnForm(seeded.condition.optionIds.nearMint),
      optionIds: [seeded.form.optionIds.raw],
    });
    // A seller whose listings are raw cards cannot be selling a graded-only item.
    expect(
      resolveChannelSku(nm, target({ productSchema: narrow(["graded"]), cardVariant: "Standard Set" }), [], allRaw),
    ).toEqual({
      kind: "excluded",
      reason: "condition-not-in-catalog",
    });
    expect(resolveChannelSku({ ...nm, condition: "Sealed" }, seededTarget(), raw, allRaw)).toEqual({
      kind: "excluded",
      reason: "condition-not-in-catalog",
    });
  });

  it("holds out a printing a seeded card's variant rules out, before asking anything", () => {
    expect(resolveChannelSku({ ...facts, condition: "NM", printing: "Holofoil" }, seededTarget())).toEqual({
      kind: "excluded",
      reason: "printing-not-in-catalog",
    });
  });

  describe("proving a seeded card's printing from its Card Variant", () => {
    const variantTarget = (cardVariant: string | null) => target({ productSchema: seededCardSchema(), cardVariant });
    const sku = (printing: string) => ({ ...facts, condition: "NM", printing });
    const nearMint = seededConditionId["near-mint"]!;

    it("matches a SKU whose printing is the one the item's variant names", () => {
      for (const [cardVariant, printings] of [
        // TCGplayer calls the ordinary print of a card with a 1st Edition Unlimited.
        ["Standard Set", ["Normal", "Standard", "Unlimited"]],
        ["Standard Set Foil", ["Holofoil", "Holo", "Unlimited Holofoil"]],
        ["Shadowless", ["Unlimited", "Unlimited Holofoil"]],
        ["Shadowless - Red Cheeks", ["Unlimited", "Unlimited Holofoil"]],
        ["Error - Red Cheeks (1st Edition)", ["1st Edition"]],
        ["Error - No Symbol", ["Holofoil", "Unlimited Holofoil"]],
        ["Error - Holo Cutout", ["Holofoil", "Unlimited Holofoil"]],
        ["Error - No Holo", ["Normal", "Unlimited", "Holofoil", "Unlimited Holofoil"]],
        ["1999-2000 Print", ["Unlimited", "Unlimited Holofoil"]],
        ["1st Edition", ["1st Edition", "1st Edition Holofoil"]],
        ["Parallel Set - Reverse Foil", ["Reverse Holofoil", "Reverse Holo"]],
        ["Parallel Set", ["Reverse Holofoil"]],
        ["Parallel Set - Energy Foil", ["Reverse Holofoil"]],
        ["Parallel Set - Set Logo Stamp", ["Reverse Holofoil"]],
        // Holofoil in Prismatic Evolutions, Reverse Holofoil in Ascended Heroes.
        ["Premium Parallel Set - Poke Ball", ["Holofoil", "Reverse Holofoil"]],
        ["Premium Parallel Set - Dusk Ball", ["Reverse Holofoil"]],
        ["Premium Parallel Set - Master Ball", ["Holofoil"]],
        ["Special Print - Snowflake Stamp", ["Normal", "Holofoil", "Reverse Holofoil", "Unlimited"]],
      ] as const) {
        for (const printing of printings) {
          expect(resolveChannelSku(sku(printing), variantTarget(cardVariant))).toEqual(heldOnForm(nearMint));
          expect(resolveChannelSku(sku(printing), variantTarget(cardVariant), [], allRaw)).toEqual(
            confirmedRaw(nearMint),
          );
        }
      }
    });

    it("holds out every other printing, Normal included, before asking anything", () => {
      const cases = [
        ["Standard Set", ["Holofoil", "Reverse Holofoil", "1st Edition", "Unlimited Holofoil"]],
        ["Standard Set Foil", ["Normal", "Reverse Holofoil", "Foil Etched", "Unlimited", "1st Edition Holofoil"]],
        ["Shadowless", ["Normal", "Holofoil", "1st Edition", "1st Edition Holofoil"]],
        ["Error - Red Cheeks (1st Edition)", ["Unlimited", "1st Edition Holofoil"]],
        ["Error - No Symbol", ["Normal", "1st Edition Holofoil", "Reverse Holofoil"]],
        ["Error - No Holo", ["1st Edition", "1st Edition Holofoil", "Reverse Holofoil"]],
        ["1st Edition", ["Normal", "Holofoil", "Unlimited", "Unlimited Holofoil"]],
        ["Parallel Set - Reverse Foil", ["Normal", "Holofoil"]],
        ["Parallel Set - Energy Foil", ["Normal", "Holofoil"]],
        ["Premium Parallel Set - Poke Ball", ["Normal", "1st Edition"]],
        ["Premium Parallel Set - Dusk Ball", ["Normal", "Holofoil"]],
        ["Premium Parallel Set - Master Ball", ["Normal", "Reverse Holofoil"]],
      ] as const;
      for (const [cardVariant, printings] of cases) {
        for (const printing of printings) {
          for (const form of [undefined, allRaw]) {
            expect(resolveChannelSku(sku(printing), variantTarget(cardVariant), [], form)).toEqual({
              kind: "excluded",
              reason: "printing-not-in-catalog",
            });
          }
        }
      }
    });

    it("asks the seller about a printing nothing proves, never assuming Normal", () => {
      const unproven = [
        null,
        "Standard",
        "Character",
        "Unclassified Variant - Cosmos Holo",
        "Unclassified Scrydex Variant - Foil",
      ];
      for (const cardVariant of unproven) {
        for (const printing of ["Normal", "Holofoil", "Foil", "Reverse Holofoil"]) {
          const confirm = channelSkuPrintingConfirmationOptionId(printing);
          // The form question comes first, and a raw confirmation alone does not make it a Product.
          expect(resolveChannelSku(sku(printing), variantTarget(cardVariant))).toEqual(heldOnForm(null));
          const asked = {
            kind: "needs-you",
            question: "choose-printing",
            catalogItemId: "cat_eevee",
            dimensionId: channelSkuPrintingConfirmationDimensionId,
            optionIds: [confirm],
            selectedOptions: [
              { dimensionId: seeded.form.dimensionId, optionId: seeded.form.optionIds.raw },
              { dimensionId: seeded.condition.dimensionId, optionId: nearMint },
            ],
            rawCandidate: null,
          };
          expect(resolveChannelSku(sku(printing), variantTarget(cardVariant), [], allRaw)).toEqual(asked);
          const confirmed = [{ dimensionId: channelSkuPrintingConfirmationDimensionId, optionId: confirm }];
          expect(resolveChannelSku(sku(printing), variantTarget(cardVariant), confirmed, allRaw)).toEqual(
            confirmedRaw(nearMint),
          );
          // A confirmation answers for the printing it named, never for another one.
          const other = printing === "Normal" ? "Holofoil" : "Normal";
          expect(resolveChannelSku(sku(other), variantTarget(cardVariant), confirmed, allRaw)).toMatchObject({
            kind: "needs-you",
            question: "choose-printing",
            optionIds: [channelSkuPrintingConfirmationOptionId(other)],
          });
        }
        // A printing the vocabulary does not know is held out, not asked about.
        expect(resolveChannelSku(sku("Foil Etched"), variantTarget(cardVariant), [], allRaw)).toEqual({
          kind: "excluded",
          reason: "printing-not-in-catalog",
        });
      }
    });

    it("never lets a Card Variant stand in for a printing dimension the item does model", () => {
      const modelled = target({ productSchema: schema(condition, printing), cardVariant: "Standard Set Foil" });
      expect(resolveChannelSku({ ...facts, printing: "Normal" }, modelled)).toMatchObject({ kind: "matched" });
    });
  });

  describe("a Yu-Gi-Oh! card whose print came in one edition", () => {
    const print = (cardNumber: string | null, overrides: Partial<ChannelSkuCatalogTarget> = {}) =>
      target({
        productSchema: schema(condition),
        blueprintId: catalogSeedIds.blueprints.yugiohCardPrint,
        cardNumber,
        ...overrides,
      });
    const resolve = (item: ChannelSkuCatalogTarget, printing: string, listingNumber: string | null = item.cardNumber) =>
      resolveChannelSku({ ...facts, printing }, item, [], undefined, listingNumber);
    const asks = (printing: string) => ({
      kind: "needs-you",
      question: "choose-printing",
      dimensionId: channelSkuPrintingConfirmationDimensionId,
      optionIds: [channelSkuPrintingConfirmationOptionId(printing)],
    });

    it("matches a SKU of that edition without asking", () => {
      for (const [number, printing] of [
        ["MP18-EN131", "1st Edition"], // 2018 Mega-Tins Mega Pack
        ["SDWA-EN041", "1st Edition"], // Structure Deck: Samurai Warlords
        ["DB2-EN227", "Unlimited"], // Dark Beginning 2
      ] as const) {
        expect(resolve(print(number), printing)).toMatchObject({ kind: "matched", catalogItemId: "cat_eevee" });
      }
    });

    it("still asks about a SKU of another edition", () => {
      expect(resolve(print("MP18-EN131"), "Unlimited")).toMatchObject(asks("Unlimited"));
      expect(resolve(print("DB2-EN227"), "1st Edition")).toMatchObject(asks("1st Edition"));
      expect(resolve(print("MP18-EN131"), "Normal")).toMatchObject(asks("Normal"));
      // Nor does the card settle its own edition once the seller has another printing on it.
      expect(resolve(print("MP18-EN131", { holdsOtherPrinting: true }), "1st Edition")).toMatchObject(
        asks("1st Edition"),
      );
    });

    it("still asks when the print came in both editions or is not listed", () => {
      for (const number of ["CRMS-EN023", "MRD-041", "GFTP-EN001", "SRL-100", "MP18-EN999"]) {
        expect(resolve(print(number), "1st Edition")).toMatchObject(asks("1st Edition"));
        expect(resolve(print(number), "Unlimited")).toMatchObject(asks("Unlimited"));
      }
      expect(resolve(print(null), "1st Edition", "MP18-EN131")).toMatchObject(asks("1st Edition"));
    });

    it("still asks when the listing does not carry the same printed number", () => {
      // The same card by its digits, but the reprint with a regional number is another print.
      expect(resolve(print("MRD-EN041"), "Unlimited")).toMatchObject({ kind: "matched" });
      expect(resolve(print("MRD-EN041"), "Unlimited", "MRD-041")).toMatchObject(asks("Unlimited"));
      expect(resolve(print("MRD-EN041"), "Unlimited", null)).toMatchObject(asks("Unlimited"));
    });

    it("looks at no other game's card and no other language's", () => {
      const pokemon = { blueprintId: catalogSeedIds.blueprints.pokemonCardSingle };
      expect(resolve(print("MP18-EN131", pokemon), "1st Edition")).toMatchObject(asks("1st Edition"));
      expect(resolve(print("MP18-EN131", { blueprintId: null }), "1st Edition")).toMatchObject(asks("1st Edition"));
      expect(
        resolveChannelSku(
          { ...facts, printing: "1st Edition", language: "Japanese" },
          print("MP18-EN131", { languageCode: "ja" }),
          [],
          undefined,
          "MP18-EN131",
        ),
      ).toMatchObject(asks("1st Edition"));
    });

    it("keeps no Product ready while the form is asked about, and matches once it is known", () => {
      const item = print("MP18-EN131", { productSchema: seededCardSchema() });
      const sku = { ...facts, condition: "NM", printing: "1st Edition" };
      expect(resolveChannelSku(sku, item, [], undefined, "MP18-EN131")).toEqual(heldOnForm(null));
      expect(resolveChannelSku(sku, item, [], allRaw, "MP18-EN131")).toEqual({
        ...confirmedRaw(seededConditionId["near-mint"]!),
        printingSettledByCard: true,
      });
    });

    it("keeps the seller's own confirmation of another edition", () => {
      const confirmed = [
        {
          dimensionId: channelSkuPrintingConfirmationDimensionId,
          optionId: channelSkuPrintingConfirmationOptionId("Unlimited"),
        },
      ];
      expect(
        resolveChannelSku({ ...facts, printing: "Unlimited" }, print("MP18-EN131"), confirmed, undefined, "MP18-EN131"),
      ).toMatchObject({ kind: "matched" });
    });
  });

  describe("an item that models its printing twice, as a Printing and a Finish", () => {
    const finish = dimension("dim_finish", "Finish", [
      ["normal", "Normal"],
      ["foil", "Foil"],
    ]);
    const twice = (overrides: Partial<ChannelSkuCatalogTarget> = {}) =>
      target({ productSchema: schema(condition, printing, finish), ...overrides });

    it("proves an option in each from the SKU's printing", () => {
      expect(resolveChannelSku(facts, twice())).toMatchObject({
        kind: "matched",
        selectedOptions: [
          { dimensionId: "dim_condition", optionId: "opt_near-mint" },
          { dimensionId: "dim_printing", optionId: "opt_holofoil" },
          { dimensionId: "dim_finish", optionId: "opt_foil" },
        ],
      });
    });

    it("holds out a Holofoil SKU whose exact reference selects Normal in both", () => {
      const exactSelection = [
        { dimensionId: "dim_condition", optionId: "opt_near-mint" },
        { dimensionId: "dim_printing", optionId: "opt_normal" },
        { dimensionId: "dim_finish", optionId: "opt_normal" },
      ];
      for (const cardVariant of [null, "Standard Set Foil", "Standard Set"]) {
        expect(resolveChannelSku(facts, twice({ exactSelection, cardVariant }))).toEqual({
          kind: "excluded",
          reason: "catalog-reference-conflict",
        });
      }
      // A reference that disagrees in only one of them is no better.
      expect(
        resolveChannelSku(
          facts,
          twice({
            exactSelection: [
              { dimensionId: "dim_printing", optionId: "opt_holofoil" },
              { dimensionId: "dim_finish", optionId: "opt_normal" },
            ],
          }),
        ),
      ).toEqual({ kind: "excluded", reason: "catalog-reference-conflict" });
    });

    it("holds out a SKU whose printing names no option in one of them, whatever the seller picks", () => {
      const etchedOnly = dimension("dim_finish", "Finish", [["etched", "Etched"]]);
      const mismatched = target({ productSchema: schema(condition, printing, etchedOnly) });
      expect(resolveChannelSku(facts, mismatched)).toEqual({ kind: "excluded", reason: "printing-not-in-catalog" });
      expect(resolveChannelSku(facts, mismatched, [{ dimensionId: "dim_finish", optionId: "opt_etched" }])).toEqual({
        kind: "excluded",
        reason: "printing-not-in-catalog",
      });
    });

    it("asks the seller when the printing names two options of one of them", () => {
      const holoOrFoilFinish = dimension("dim_finish", "Finish", [
        ["holofoil", "Holofoil"],
        ["foil", "Foil"],
      ]);
      const ambiguous = target({ productSchema: schema(condition, printing, holoOrFoilFinish) });
      expect(resolveChannelSku(facts, ambiguous)).toMatchObject({
        kind: "needs-you",
        question: "choose-printing",
        dimensionId: "dim_finish",
        optionIds: ["opt_holofoil", "opt_foil"],
      });
      expect(resolveChannelSku(facts, ambiguous, [{ dimensionId: "dim_finish", optionId: "opt_foil" }])).toMatchObject({
        kind: "matched",
        productId: expect.stringContaining("dim_finish:opt_foil"),
      });
    });
  });

  describe("cross-checking the listing's card number", () => {
    const numbered = (cardNumber: string | null) => target({ cardNumber });

    it("links a listing whose number is the item's, however either writes it", () => {
      for (const [listing, item] of [
        ["025/165", "25"],
        ["25", "025/165"],
        ["TG05/TG30", "TG5"],
        ["SWSH050", "SWSH050"],
        ["LOB-EN001", "LOB-001"],
        ["LOB-001", "LOB-EN001"],
        ["tg05/tg30", "TG5"],
        ["GG05/GG70", "5"],
      ] as const) {
        expect(resolveChannelSku(facts, numbered(item), [], undefined, listing)).toMatchObject({ kind: "matched" });
      }
    });

    it("holds out a listing for another card number before asking anything", () => {
      for (const [listing, item] of [
        ["026/165", "25"],
        ["TG06/TG30", "TG5"],
        ["4", "40"],
        // The same digits under contradictory collector prefixes are different cards.
        ["TG05/TG30", "GG05/GG70"],
        ["GG05/GG70", "TG5"],
        ["SWSH050", "SM050"],
        ["LOB-EN001", "MRD-EN001"],
      ] as const) {
        expect(resolveChannelSku(facts, numbered(item), [], undefined, listing)).toEqual({
          kind: "excluded",
          reason: "catalog-reference-conflict",
        });
        expect(
          resolveChannelSku(
            { ...facts, printing: "Normal" },
            target({ productSchema: seededCardSchema(), cardNumber: item }),
            [],
            undefined,
            listing,
          ),
        ).toEqual({ kind: "excluded", reason: "catalog-reference-conflict" });
      }
    });

    it("proves nothing either way when either side has no number", () => {
      for (const [listing, item] of [
        [null, "25"],
        ["", "25"],
        ["025/165", null],
        ["Promo", "25"],
      ] as const) {
        expect(resolveChannelSku(facts, numbered(item), [], undefined, listing)).toMatchObject({ kind: "matched" });
      }
    });
  });

  it("maps every Yu-Gi-Oh edition name to its own edition and never to another", () => {
    const editionTarget = target({ productSchema: schema(condition, yugiohEdition) });
    const editionKeys = tcgplayerYugiohPrintingSynonyms.map((synonym) => synonym.optionKey);
    for (const { optionKey, providerValues } of tcgplayerYugiohPrintingSynonyms) {
      for (const printing of providerValues) {
        expect(resolveChannelSku({ ...facts, printing }, editionTarget)).toMatchObject({
          kind: "matched",
          selectedOptions: [
            { dimensionId: "dim_condition", optionId: "opt_near-mint" },
            { dimensionId: "dim_printing", optionId: `opt_${optionKey}` },
          ],
        });
        for (const other of editionKeys.filter((key) => key !== optionKey)) {
          expect(
            resolveChannelSku({ ...facts, printing }, editionTarget, [
              { dimensionId: "dim_printing", optionId: `opt_${other}` },
            ]),
          ).toMatchObject({ kind: "matched", productId: expect.stringContaining(`opt_${optionKey}`) });
        }
      }
    }
    // An edition the item does not carry is held out, not offered as the nearest one.
    const unlimitedOnly = target({
      productSchema: schema(condition, dimension("dim_printing", "Printing", [["unlimited", "Unlimited"]])),
    });
    for (const printing of ["1st Edition", "First Edition", "1st", "Limited", "Duel Terminal"]) {
      expect(resolveChannelSku({ ...facts, printing }, unlimitedOnly)).toEqual({
        kind: "excluded",
        reason: "printing-not-in-catalog",
      });
      expect(
        resolveChannelSku({ ...facts, printing }, unlimitedOnly, [
          { dimensionId: "dim_printing", optionId: "opt_unlimited" },
        ]),
      ).toEqual({ kind: "excluded", reason: "printing-not-in-catalog" });
    }
    // A printing name that is not an edition is not one of these options either.
    for (const printing of ["Holofoil", "Normal", "1st Edition Holofoil", "Unlimited Holofoil"]) {
      expect(resolveChannelSku({ ...facts, printing }, editionTarget)).toEqual({
        kind: "excluded",
        reason: "printing-not-in-catalog",
      });
    }
  });

  it("maps every product line's printing name to an option keyed the way Catalog keys it", () => {
    for (const { optionKey, providerValues } of tcgplayerAnyPrintingSynonyms) {
      const only = target({
        productSchema: schema(condition, dimension("dim_printing", "Printing", [[optionKey, optionKey]])),
      });
      for (const printing of providerValues) {
        expect(resolveChannelSku({ ...facts, printing }, only)).toMatchObject({
          kind: "matched",
          productId: expect.stringContaining(`dim_printing:opt_${optionKey}`),
        });
      }
    }
  });
});
