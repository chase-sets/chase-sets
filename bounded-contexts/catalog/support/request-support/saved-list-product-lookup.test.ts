import { afterEach, describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { resolveCatalogProductSelection, type CatalogProductSelection } from "./product-selection";
import { createCatalogSavedListProductLookup } from "./saved-list-product-lookup";

vi.mock("./product-selection", () => ({ resolveCatalogProductSelection: vi.fn() }));

const resolveSelection = vi.mocked(resolveCatalogProductSelection);
const db: PgQueryable = { query: vi.fn() };
const selection: CatalogProductSelection = {
  catalogItemId: "cat_fixture" as CatalogProductSelection["catalogItemId"],
  productId: "cat_fixture::finish:foil" as CatalogProductSelection["productId"],
  selectedOptions: [{ dimensionId: "finish", optionId: "foil" }],
};

afterEach(() => {
  resolveSelection.mockReset();
});

describe("Catalog Saved List Product lookup", () => {
  it("returns only the resolved Product identity and the original selected options", async () => {
    const catalogItemId = "cat_resolved" as CatalogProductSelection["catalogItemId"];
    const productId = "cat_resolved::finish:matte" as CatalogProductSelection["productId"];
    const selectedOptions = [{ dimensionId: "finish", optionId: "matte" }];
    const resolverResult = {
      availability: "active" as const,
      product: { catalogItemId, productId, selectedOptions, internalField: "not exported" },
      internalField: "not exported",
    };
    resolveSelection.mockResolvedValueOnce(resolverResult);

    const result = await createCatalogSavedListProductLookup(db).resolveProduct(selection);

    expect(resolveSelection).toHaveBeenCalledExactlyOnceWith(db, selection);
    expect(result).toStrictEqual({
      availability: "active",
      product: { catalogItemId, productId, selectedOptions },
    });
    expect(result.product?.selectedOptions).toBe(selectedOptions);
  });

  it.each(["active", "missing", "retired", "unavailable"] as const)(
    "preserves %s with no Product",
    async (availability) => {
      resolveSelection.mockResolvedValueOnce({ availability, product: null });

      await expect(createCatalogSavedListProductLookup(db).resolveProduct(selection)).resolves.toStrictEqual({
        availability,
        product: null,
      });
    },
  );

  it("propagates the original resolver error", async () => {
    const error = new Error("synthetic Product selection failure");
    resolveSelection.mockRejectedValueOnce(error);

    await expect(createCatalogSavedListProductLookup(db).resolveProduct(selection)).rejects.toBe(error);
  });
});
