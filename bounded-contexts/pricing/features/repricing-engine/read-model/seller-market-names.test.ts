// Issue: https://github.com/chase-sets/chase-sets/issues/13441
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import { readSellerMarketNames, type OwnMarketNamesReader } from "./seller-market-names";

const window = { since: "2026-06-01T00:00:00.000Z", asOf: "2026-12-01T00:00:00.000Z" };
const listing = (seller: string, productId: string, grading: "graded" | "raw" | "sealed-wrapper" | null = "raw") => ({
  seller_account_id: seller,
  catalog_catalog_item_id: "cat_1",
  product_id: productId,
  grading,
});
const own = (productId: string, condition: string) => ({
  catalogItemId: "cat_1",
  productId,
  condition,
  printing: "Foil",
  language: "English",
});

/** Shared provider sales name only `prod_shared`. */
function database() {
  const query = vi.fn(async (_sql: string, values: readonly unknown[]) => ({
    rows:
      values[3] === "prod_shared"
        ? [{ provider_condition: "Near Mint", provider_variant: "Normal", provider_language: "English" }]
        : [],
  }));
  return { db: { query } as unknown as PgQueryable, query };
}

describe("seller market names", () => {
  it("reads the round's instant as a time, so a sale recorded earlier the same day still counts", async () => {
    const { db, query } = database();
    await readSellerMarketNames(db, [listing("acc_a", "prod_shared")], window);
    // PostgreSQL gives a parameter one type, from its first cast. A date there drops the time of day everywhere.
    expect(query.mock.calls[0]![0].match(/\$3::\w+/g)).toEqual(["$3::timestamptz", "$3::timestamptz"]);
  });

  it("asks each seller once, and only for the raw products no shared sale names", async () => {
    const { db, query } = database();
    const ownNames = vi.fn<OwnMarketNamesReader>(async ({ accountId, products }) =>
      products.map(({ productId }) => own(productId, accountId === "acc_a" ? "Damaged" : "Lightly Played")),
    );
    const candidates = [
      listing("acc_a", "prod_shared"),
      listing("acc_a", "prod_own"),
      listing("acc_a", "prod_own"),
      listing("acc_a", "prod_other"),
      listing("acc_b", "prod_own"),
      listing("acc_c", "prod_own", "graded"),
      listing("acc_d", "prod_own", null),
    ];
    const names = await readSellerMarketNames(db, candidates, { ...window, ownNames });
    expect(query).toHaveBeenCalledTimes(3);
    expect(ownNames.mock.calls).toEqual([
      [
        {
          accountId: "acc_a",
          products: [
            { catalogItemId: "cat_1", productId: "prod_own" },
            { catalogItemId: "cat_1", productId: "prod_other" },
          ],
        },
      ],
      [{ accountId: "acc_b", products: [{ catalogItemId: "cat_1", productId: "prod_own" }] }],
    ]);
    expect(names(candidates[0]!)).toEqual({ condition: "Near Mint", variant: "Normal", language: "English" });
    expect(names(candidates[1]!)).toEqual({ condition: "Damaged", variant: "Foil", language: "English" });
    expect(names(candidates[4]!)).toEqual({ condition: "Lightly Played", variant: "Foil", language: "English" });
    expect(names(candidates[5]!)).toBeUndefined();
    expect(names(candidates[6]!)).toBeUndefined();
    // The same seller's slab of a product their raw listing names stays unnamed.
    expect(names(listing("acc_a", "prod_own", "graded"))).toBeUndefined();
  });

  it.each([null, "sealed-wrapper"] as const)(
    "does not give a wrapped promo the same card's raw TCGplayer evidence (grading: %s)",
    async (grading) => {
      const { db } = database();
      const raw = listing("acc_a", "prod_shared");
      const wrapped = listing("acc_a", "cat_1::dim_seed_form:chc_seed_form_wrapped|dim_seed_condition:-", grading);
      const ownNames = vi.fn(async () => [own(raw.product_id, "Near Mint")]);
      const names = await readSellerMarketNames(db, [raw, wrapped], { ...window, ownNames });
      expect(names(raw)?.condition).toBe("Near Mint");
      expect(names(wrapped)).toBeUndefined();
      expect(ownNames).not.toHaveBeenCalled();
    },
  );

  it("names nothing when a seller's SKUs disagree or none is matched, and never hides a failed read", async () => {
    const { db } = database();
    const candidates = [listing("acc_a", "prod_own"), listing("acc_a", "prod_none")];
    const names = await readSellerMarketNames(db, candidates, {
      ...window,
      ownNames: async () => [own("prod_own", "Near Mint"), own("prod_own", "Damaged"), own("prod_own", "Near Mint")],
    });
    expect(candidates.map(names)).toEqual([undefined, undefined]);
    expect(candidates.map(await readSellerMarketNames(db, candidates, window))).toEqual([undefined, undefined]);
    await expect(
      readSellerMarketNames(db, candidates, {
        ...window,
        ownNames: async () => {
          throw new Error("Inventory is unavailable");
        },
      }),
    ).rejects.toThrow("Inventory is unavailable");
  });
});
