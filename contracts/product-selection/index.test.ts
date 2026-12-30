import { describe, expect, it } from "vitest";
import {
  getOrderedActiveProductSelectionDimensions,
  getOrderedProductSelectionDimensions,
  getProductSelectionOptionLabel,
  isProductSelectionDimensionActive,
  normalizeProductSelection,
  productSelectionEntriesToRecord,
  recordToProductSelectionEntries,
  resolveProductSelection,
  toProductSelectionFields,
  type ProductSelectionSchema,
} from "./index";

const cardSchema: ProductSelectionSchema = {
  canonicalDimensionOrder: [
    { dimensionId: "form" },
    { dimensionId: "condition" },
    { dimensionId: "grading_company" },
    { dimensionId: "grade" },
  ],
  dimensions: [
    {
      dimensionId: "form",
      dimensionName: "Form",
      required: true,
      appliesWhen: [],
      allowedOptions: [
        { optionId: "graded", code: "graded", label: "Graded" },
        { optionId: "raw", code: "raw", label: "Raw" },
      ],
    },
    {
      dimensionId: "condition",
      dimensionName: "Condition",
      required: true,
      appliesWhen: [{ dimensionId: "form", optionIds: ["raw"] }],
      allowedOptions: [
        { optionId: "damaged", code: "damaged", label: "Damaged" },
        { optionId: "near_mint", code: "near_mint", label: "Near Mint" },
      ],
    },
    {
      dimensionId: "grading_company",
      dimensionName: "Grading Company",
      required: true,
      appliesWhen: [{ dimensionId: "form", optionIds: ["graded"] }],
      allowedOptions: [{ optionId: "psa", code: "psa", label: "PSA" }],
    },
    {
      dimensionId: "grade",
      dimensionName: "Grade",
      required: true,
      appliesWhen: [{ dimensionId: "form", optionIds: ["graded"] }],
      allowedOptions: [{ optionId: "gem_mint_10", code: "gem_mint_10", label: "Gem Mint 10" }],
    },
  ],
};

/** Each finish says which cards it comes on; `stamped` waits on a dimension this schema does not have. */
const guardedOptionsSchema: ProductSelectionSchema = {
  canonicalDimensionOrder: [{ dimensionId: "form" }, { dimensionId: "finish" }],
  dimensions: [
    cardSchema.dimensions[0]!,
    {
      dimensionId: "finish",
      dimensionName: "Finish",
      required: true,
      allowedOptions: [
        { optionId: "holo", label: "Holo", appliesWhen: [{ dimensionId: "form", optionIds: ["raw"] }] },
        { optionId: "trophy", label: "Trophy", appliesWhen: [{ dimensionId: "form", optionIds: ["graded"] }] },
        { optionId: "plain", label: "Plain", appliesWhen: [] },
        { optionId: "stamped", label: "Stamped", appliesWhen: [{ dimensionId: "event", optionIds: ["worlds"] }] },
      ],
    },
  ],
};

const noSchemaDimensionsSchema: ProductSelectionSchema = {
  canonicalDimensionOrder: [],
  dimensions: [],
};

describe("getOrderedProductSelectionDimensions", () => {
  it("orders dimensions by the canonical order", () => {
    const ordered = getOrderedProductSelectionDimensions(cardSchema);
    expect(ordered.map((dimension) => dimension.dimensionId)).toEqual([
      "form",
      "condition",
      "grading_company",
      "grade",
    ]);
  });

  it("drops canonical order entries with no matching dimension", () => {
    const schema: ProductSelectionSchema = {
      canonicalDimensionOrder: [{ dimensionId: "form" }, { dimensionId: "missing" }],
      dimensions: cardSchema.dimensions.filter((dimension) => dimension.dimensionId === "form"),
    };

    expect(getOrderedProductSelectionDimensions(schema).map((dimension) => dimension.dimensionId)).toEqual(["form"]);
  });
});

describe("isProductSelectionDimensionActive", () => {
  it("is active with no appliesWhen guard", () => {
    const form = cardSchema.dimensions.find((dimension) => dimension.dimensionId === "form")!;
    expect(isProductSelectionDimensionActive(form, {})).toBe(true);
  });

  it("is inactive when the guard clause is unmet", () => {
    const condition = cardSchema.dimensions.find((dimension) => dimension.dimensionId === "condition")!;
    expect(isProductSelectionDimensionActive(condition, { form: "graded" })).toBe(false);
  });

  it("is active when every guard clause is satisfied", () => {
    const condition = cardSchema.dimensions.find((dimension) => dimension.dimensionId === "condition")!;
    expect(isProductSelectionDimensionActive(condition, { form: "raw" })).toBe(true);
  });
});

describe("getOrderedActiveProductSelectionDimensions", () => {
  it("returns only the active dimensions for the raw branch", () => {
    const active = getOrderedActiveProductSelectionDimensions(cardSchema, { form: "raw" });
    expect(active.map((dimension) => dimension.dimensionId)).toEqual(["form", "condition"]);
  });

  it("returns only the active dimensions for the graded branch", () => {
    const active = getOrderedActiveProductSelectionDimensions(cardSchema, { form: "graded" });
    expect(active.map((dimension) => dimension.dimensionId)).toEqual(["form", "grading_company", "grade"]);
  });
});

describe("normalizeProductSelection", () => {
  it("defaults required active dimensions to their first allowed option", () => {
    const normalized = normalizeProductSelection(cardSchema, {});
    expect(normalized).toEqual({ form: "graded", grading_company: "psa", grade: "gem_mint_10" });
  });

  it("drops selections for dimensions that became inactive after a change", () => {
    const withGradedSelections = normalizeProductSelection(cardSchema, {});
    const switchedToRaw = normalizeProductSelection(cardSchema, { ...withGradedSelections, form: "raw" });

    expect(switchedToRaw).toEqual({ form: "raw", condition: "damaged" });
  });

  it("preserves a valid existing selection for an active dimension", () => {
    const normalized = normalizeProductSelection(cardSchema, { form: "raw", condition: "near_mint" });
    expect(normalized).toEqual({ form: "raw", condition: "near_mint" });
  });

  it("replaces a selection naming an option outside the allowed list with the first allowed option, when required", () => {
    const normalized = normalizeProductSelection(cardSchema, { form: "raw", condition: "not_an_option" });
    expect(normalized.condition).toBe("damaged");
  });

  it("drops a selection naming an option outside the allowed list, when not required", () => {
    const optionalConditionSchema: ProductSelectionSchema = {
      ...cardSchema,
      dimensions: cardSchema.dimensions.map((dimension) =>
        dimension.dimensionId === "condition" ? { ...dimension, required: false } : dimension,
      ),
    };

    const normalized = normalizeProductSelection(optionalConditionSchema, { form: "raw", condition: "not_an_option" });
    expect(normalized.condition).toBeUndefined();
  });

  it("takes an option that applies, and replaces one that stops applying", () => {
    expect(normalizeProductSelection(guardedOptionsSchema, {})).toEqual({ form: "graded", finish: "trophy" });
    expect(normalizeProductSelection(guardedOptionsSchema, { form: "raw", finish: "trophy" })).toEqual({
      form: "raw",
      finish: "holo",
    });
    expect(normalizeProductSelection(guardedOptionsSchema, { form: "raw", finish: "plain" })).toEqual({
      form: "raw",
      finish: "plain",
    });
  });

  it("is a no-op for a schema with no dimensions", () => {
    expect(normalizeProductSelection(noSchemaDimensionsSchema, { stray: "value" })).toEqual({ stray: "value" });
  });
});

describe("getProductSelectionOptionLabel", () => {
  it("prefers label, then code, then optionId", () => {
    expect(getProductSelectionOptionLabel({ optionId: "raw", code: "raw", label: "Raw" })).toBe("Raw");
    expect(getProductSelectionOptionLabel({ optionId: "raw", code: "raw" })).toBe("raw");
    expect(getProductSelectionOptionLabel({ optionId: "raw" })).toBe("raw");
  });
});

describe("record <-> entries", () => {
  it("round-trips through productSelectionEntriesToRecord and recordToProductSelectionEntries", () => {
    const entries = [
      { dimensionId: "form", optionId: "raw" },
      { dimensionId: "condition", optionId: "damaged" },
    ];

    const record = productSelectionEntriesToRecord(entries);
    expect(record).toEqual({ form: "raw", condition: "damaged" });
    expect(recordToProductSelectionEntries(cardSchema, record)).toEqual(entries);
  });

  it("orders entries by the canonical dimension order regardless of record key order", () => {
    const record = { condition: "damaged", form: "raw" };
    expect(recordToProductSelectionEntries(cardSchema, record)).toEqual([
      { dimensionId: "form", optionId: "raw" },
      { dimensionId: "condition", optionId: "damaged" },
    ]);
  });
});

describe("toProductSelectionFields", () => {
  it("returns an empty list for a null schema", () => {
    expect(toProductSelectionFields(null, {})).toEqual([]);
  });

  it("projects active dimensions into ready-to-render fields", () => {
    const fields = toProductSelectionFields(cardSchema, { form: "raw", condition: "near_mint" });
    expect(fields).toEqual([
      {
        dimensionId: "form",
        label: "Form",
        value: "raw",
        options: [
          { value: "graded", label: "Graded" },
          { value: "raw", label: "Raw" },
        ],
      },
      {
        dimensionId: "condition",
        label: "Condition",
        value: "near_mint",
        options: [
          { value: "damaged", label: "Damaged" },
          { value: "near_mint", label: "Near Mint" },
        ],
      },
    ]);
  });
});

describe("getApplicableProductSelectionOptions", () => {
  it("offers only the options whose every clause holds, and none that wait on another dimension", () => {
    const offered = (selections: Record<string, string>) =>
      toProductSelectionFields(guardedOptionsSchema, selections)[1]!.options.map((option) => option.value);
    expect(offered({ form: "raw" })).toEqual(["holo", "plain"]);
    expect(offered({ form: "graded" })).toEqual(["trophy", "plain"]);
    expect(offered({})).toEqual(["plain"]);
  });
});

describe("resolveProductSelection", () => {
  const resolve = (selection: Record<string, string>, schema: ProductSelectionSchema | null = cardSchema) =>
    resolveProductSelection({
      catalogItemId: " item_1 ",
      schema,
      selection: Object.entries(selection).map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
    });

  it("names the product in canonical order whatever order the options came in", () => {
    expect(resolve({ condition: "near_mint", form: "raw" })).toEqual({
      problem: null,
      productId: "item_1::form:raw|condition:near_mint|grading_company:-|grade:-",
      selection: [
        { dimensionId: "form", optionId: "raw" },
        { dimensionId: "condition", optionId: "near_mint" },
      ],
    });
  });

  it.each([null, noSchemaDimensionsSchema])("names an item without dimensions by its id alone", (schema) => {
    expect(resolve({}, schema)).toEqual({ problem: null, productId: "item_1::", selection: [] });
    expect(resolve({ form: "raw" }, schema)).toEqual({
      problem: "Selected options are not allowed for this catalog item.",
    });
  });

  it.each([
    [{ form: "raw" }, "Selected options must include Condition."],
    [{ form: "raw", condition: "mint" }, "Selected options must use an allowed option for Condition."],
    [
      { form: "raw", condition: "near_mint", grade: "gem_mint_10" },
      "Selected options cannot include inactive dimensions.",
    ],
    [{ form: "raw", condition: "near_mint", finish: "holo" }, "Selected options cannot include unknown dimensions."],
  ])("refuses %j instead of repairing it", (selection, problem) => {
    expect(resolve(selection)).toEqual({ problem });
  });

  it("refuses an option that does not apply to the others", () => {
    const problem = "Selected options must use an option for Finish that applies to the other options.";
    expect(resolve({ form: "raw", finish: "trophy" }, guardedOptionsSchema)).toEqual({ problem });
    expect(resolve({ form: "raw", finish: "stamped" }, guardedOptionsSchema)).toEqual({ problem });
    expect(resolve({ form: "graded", finish: "trophy" }, guardedOptionsSchema)).toMatchObject({
      problem: null,
      productId: "item_1::form:graded|finish:trophy",
    });
  });

  it("accepts a missing option only where the dimension is optional", () => {
    const schema: ProductSelectionSchema = {
      canonicalDimensionOrder: [{ dimensionId: "finish" }],
      dimensions: [{ dimensionId: "finish", dimensionName: "Finish", allowedOptions: [{ optionId: "holo" }] }],
    };
    expect(resolve({}, schema)).toEqual({ problem: null, productId: "item_1::finish:-", selection: [] });
  });

  it("refuses a dimension given twice, and a blank catalog item id", () => {
    const selection = [
      { dimensionId: "form", optionId: "raw" },
      { dimensionId: "form", optionId: "graded" },
    ];
    expect(resolveProductSelection({ catalogItemId: "item_1", schema: cardSchema, selection })).toEqual({
      problem: "Selected options may include each dimension at most once.",
    });
    expect(resolveProductSelection({ catalogItemId: " ", schema: null, selection: [] })).toEqual({
      problem: "Catalog item id is required.",
    });
  });
});
