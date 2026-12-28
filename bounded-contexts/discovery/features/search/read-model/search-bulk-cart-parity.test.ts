import { expect, it } from "vitest";
import { compareBulkCartPreviews, incumbentBulkCartPreviews } from "./search-bulk-cart-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_BULK_CART_PARITY_BINARY;

it("observes option decisions, thumbnail selection, and the incumbent's two preview limits", async () => {
  const [raw, graded, ambiguous, invalid, limited, empty, ranked, applies, stale, unmet] =
    await incumbentBulkCartPreviews();
  expect(raw?.schema?.bindings).toEqual([["blueprint_card", "blueprint_without_schema"]]);
  expect(raw?.preview.lines[0]).toMatchObject({
    card_variant: "Parallel Set - Reverse Foil",
    product_id: "cat_standard::form:raw|grade:-|finish:-",
    selected_options: [{ dimensionId: "form", optionId: "raw" }],
    product_summary: "Form: Raw",
    image_url: "/400.png",
    image_srcset: "/200.png 200w, /400.png 400w, /800.png 800w",
    quantity: 1,
  });
  expect(raw?.preview.lines[2]).toMatchObject({
    card_variant: null,
    product_id: "cat_seed::",
    image_url: "/seed.png",
  });
  expect(graded?.preview.lines[0]).toMatchObject({
    product_id: "cat_standard::form:slab|grade:ten|finish:-",
    product_summary: "Form: Slab, Grade: 10",
  });
  expect(ambiguous?.preview).toMatchObject({
    eligibleCount: 2,
    skippedCount: 2,
    skippedItems: [
      { card_variant: "Parallel Set - Reverse Foil", reason: "product-options-required" },
      { card_variant: null, reason: "product-options-required" },
    ],
  });
  expect(invalid?.preview.skippedItems[0]).toMatchObject({
    card_variant: "Parallel Set - Reverse Foil",
    reason: "invalid-product-selection",
    message: "Finish does not match this item.",
  });
  expect(limited?.preview).toMatchObject({ totalMatches: 251, eligibleCount: 200, overLimit: true, limit: 250 });
  expect(limited?.schema).toBeNull();
  expect(ranked?.list?.sql.includes("ORDER BY search_exact_tier DESC")).toBe(true);
  expect(empty).toMatchObject({
    summary: null,
    schema: null,
    preview: { totalMatches: null, overLimit: false, lines: [] },
  });
  expect(applies?.preview.lines[0]).toMatchObject({
    product_id: "cat_standard::form:slab|label:gold|grade:ten",
    product_summary: "Form: Slab, Label: Gold, Grade: 10",
  });
  for (const [refused, dimension] of [
    [stale, "Grade"],
    [unmet, "Label"],
  ] as const) {
    expect(refused?.preview.lines.map((line) => line.catalog_item_id)).toEqual(["cat_seed", "cat_plain"]);
    expect(refused?.preview.skippedItems[0]).toMatchObject({
      reason: "invalid-product-selection",
      message: `${dimension} does not match this item.`,
    });
  }
});

it.skipIf(!binary)("matches the incumbent preview and all four bound statements in Rust", async () => {
  if (!binary) throw new Error("Expected the locked Rust bulk cart preview example.");
  expect(await compareBulkCartPreviews(binary)).toBe(10);
});
