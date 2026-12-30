import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { readChannelItemSets, readChannelPickProducts } from "./pick-products";

/** Answers the product query with `products` and the set and number query with `sets`. */
const database = (products: readonly object[], sets: readonly object[]) => {
  const query = vi.fn(async (sql: string) => ({ rows: sql.includes('AS "setName"') ? sets : products }));
  return { db: { query } as unknown as PgQueryable, query };
};
const alias = (aliasText: string, more: object = {}) => ({
  aliasText,
  normalizedAliasText: aliasText.toLowerCase(),
  aliasLanguageCode: "en",
  aliasType: "set-equivalent",
  confidence: "exact",
  ...more,
});

describe("what Catalog says of a channel's sold products", () => {
  it("gives a sealed item no printing on any channel, even when Catalog keeps a variant for it", async () => {
    const box = { providerKey: "ebay", sku: "", catalogItemId: "cat_box", productId: "prod_box" };
    const card = { providerKey: "ebay", sku: "", catalogItemId: "cat_card", productId: "prod_card" };
    const found = { language: "en", imageUrl: null, evidenceVersion: null };
    const { db } = database(
      [
        { ...box, ...found, condition: "", printing: "booster-box" },
        { ...card, ...found, condition: "Near Mint", printing: "Holofoil" },
      ],
      [
        { catalogItemId: "cat_box", setName: "Fossil", number: null, aliases: null },
        { catalogItemId: "cat_card", setName: "Fossil", number: "2/62", aliases: null },
      ],
    );
    expect(await readChannelPickProducts(db, [box, card])).toMatchObject([
      { ...box, condition: "", printing: "", language: "English", setName: "Fossil", number: null },
      { ...card, condition: "Near Mint", printing: "Holofoil", setName: "Fossil", number: "2/62" },
    ]);
  });

  it("leads with a set's accepted English name and keeps its own beside it", async () => {
    const row = { catalogItemId: "cat_1", setName: "化石の秘密", number: "2" };
    const named = async (aliases: readonly object[] | null) =>
      (await readChannelItemSets(database([], [{ ...row, aliases }]).db, ["cat_1"]))[0];
    expect(await named([alias("Mystery of the Fossils")])).toEqual({
      ...row,
      setName: "Mystery of the Fossils (化石の秘密)",
    });
    for (const aliases of [
      null,
      [alias("Fossilgeheimnis", { aliasLanguageCode: "de" })],
      [alias("Fossil Secret", { confidence: "generated" })],
    ])
      expect(await named(aliases)).toEqual(row);
  });

  it("asks nothing when there is no item to name", async () => {
    const { db, query } = database([], []);
    expect(await readChannelItemSets(db, [])).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});
