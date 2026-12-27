import { describe, expect, it } from "vitest";
import type { TcgplayerCardProduct } from "../../../../operator-session/domain/extension/card-products/contract";
import { matchCardProducts, type CatalogCardPrinting } from "./card-product-matching";

const card = (productId: number, productName: string, number?: string, rarityName?: string): TcgplayerCardProduct => ({
  productId,
  productName,
  ...(number ? { number } : {}),
  ...(rarityName ? { rarityName } : {}),
});
const item = (catalogItemId: string, name: string, number: string, variantKey: string | null): CatalogCardPrinting => ({
  catalogItemId,
  name,
  number,
  variantKey,
});

function match(
  game: string,
  products: readonly TcgplayerCardProduct[],
  printings: readonly CatalogCardPrinting[],
  references: readonly (readonly [string, number])[] = [],
) {
  const linkedProducts = new Map<string, Set<number>>();
  for (const [itemId, productId] of references)
    linkedProducts.set(itemId, (linkedProducts.get(itemId) ?? new Set()).add(productId));
  const result = matchCardProducts({
    game,
    products,
    printings,
    linkedProducts,
    linkedItems: new Map(references.map(([itemId, productId]) => [productId, itemId])),
  });
  return {
    matches: result.matches.map(({ product, printing }) => [product.productId, printing.catalogItemId]),
    exclusions: result.exclusions.map(({ product, code }) => [product.productId, code]),
  };
}

describe("matching a set's TCGplayer cards to Catalog Items", () => {
  it("tells the rarities of one Yu-Gi-Oh! number apart", () => {
    const printings = [
      item("super", "Zenet Cataract", "GLVI-EN010", "super-rare"),
      item("quarter", "Zenet Cataract", "GLVI-EN010", "quarter-century-secret-rare"),
      item("common", "Trirealm Rift", "GLVI-EN011", "common"),
    ];
    expect(
      match(
        "yugioh",
        [
          card(1, "Zenet Cataract", "GLVI-EN010", "Super Rare"),
          card(2, "Zenet Cataract (Quarter Century Secret Rare)", "glvi-en010", "Quarter Century Secret Rare"),
          card(3, "Trirealm Rift", "GLVI-EN011", "Common / Short Print"),
          card(4, "Zenet Cataract", "GLVI-EN010", "Ultra Rare"),
          card(5, "Zenet Cataract", "GLVI-EN010"),
        ],
        printings,
      ),
    ).toEqual({
      matches: [
        [1, "super"],
        [2, "quarter"],
        [3, "common"],
      ],
      exclusions: [
        [5, "card-version-unknown"],
        [4, "catalog-item-missing"],
      ],
    });
  });

  it.each([
    ["Roronoa Zoro (025)", "ordinary"],
    ["Roronoa Zoro (OP01-025)", "ordinary"],
    ["Roronoa Zoro - OP01-025", "ordinary"],
    ["Roronoa Zoro (025) (Alternate Art)", "alt"],
    ["Roronoa Zoro (025) (Parallel)", "alt"],
    ["Roronoa Zoro (SP)", "sp"],
    ["Roronoa Zoro (Parallel) (Manga)", "manga"],
    ["Roronoa Zoro (Manga) (Alternate Art)", "manga"],
  ])("reads the art of One Piece card %s", (name, itemId) => {
    const printings = [
      item("ordinary", "Roronoa Zoro", "OP01-025", null),
      item("alt", "Roronoa Zoro", "OP01-025", "altArt"),
      item("sp", "Roronoa Zoro", "OP01-025", "specialAltArt"),
      item("manga", "Roronoa Zoro", "OP01-025", "mangaAltArt"),
    ];
    expect(match("one-piece", [card(1, name, "OP01-025", "Super Rare")], printings).matches).toEqual([[1, itemId]]);
  });

  it("does not take a One Piece mark it does not know for the ordinary card", () => {
    const printings = [
      item("shanks", "Shanks", "OP01-120", null),
      item("bentham", "Mr.2.Bon.Kurei(Bentham)", "OP01-084", null),
    ];
    expect(
      match(
        "one-piece",
        [
          card(1, "Shanks (120) (Jolly Roger Foil)", "OP01-120"),
          card(2, "Mr.2.Bon.Kurei (Bentham)", "OP01-084"),
          card(3, "DON!! Card"),
        ],
        printings,
      ),
    ).toEqual({
      matches: [[2, "bentham"]],
      exclusions: [
        [1, "card-version-unknown"],
        [3, "card-number-missing"],
      ],
    });
  });

  it("settles two products of one printing by name, or leaves both out", () => {
    const printings = [item("dragon", "Blue-Eyes White Dragon", "LOB-001", "ultra-rare")];
    const plain = card(1, "Blue-Eyes White Dragon", "LOB-001", "Ultra Rare");
    const other = card(2, "Blue-Eyes White Dragon (Misprint)", "LOB-001", "Ultra Rare");
    expect(match("yugioh", [other, plain], printings)).toEqual({
      matches: [[1, "dragon"]],
      exclusions: [[2, "marketplace-product-ambiguous"]],
    });
    expect(match("yugioh", [plain, { ...plain, productId: 3 }], printings)).toEqual({
      matches: [],
      exclusions: [
        [1, "marketplace-product-ambiguous"],
        [3, "marketplace-product-ambiguous"],
      ],
    });
    // One that is already on the Item stays the Item's.
    expect(match("yugioh", [plain, { ...plain, productId: 3 }], printings, [["dragon", 3]])).toEqual({
      matches: [[3, "dragon"]],
      exclusions: [[1, "marketplace-product-ambiguous"]],
    });
  });

  it("never moves a product id, gives an Item a second one, or picks between two Items", () => {
    const plain = card(1, "Sangan", "MRD-069", "Rare");
    const sangan = item("sangan", "Sangan", "MRD-069", "rare");
    expect(match("yugioh", [plain], [sangan], [["other", 1]]).exclusions).toEqual([
      [1, "marketplace-product-on-another-item"],
    ]);
    expect(match("yugioh", [plain], [sangan], [["sangan", 9]]).exclusions).toEqual([
      [1, "catalog-item-has-another-product"],
    ]);
    expect(match("yugioh", [plain], [sangan, { ...sangan, catalogItemId: "twin" }]).exclusions).toEqual([
      [1, "catalog-item-ambiguous"],
    ]);
    // Two printings promoted into one Item.
    const parallel = card(2, "Sangan", "MRD-069", "Ultra Rare");
    expect(match("yugioh", [plain, parallel], [sangan, { ...sangan, variantKey: "ultra-rare" }])).toEqual({
      matches: [],
      exclusions: [
        [1, "marketplace-product-ambiguous"],
        [2, "marketplace-product-ambiguous"],
      ],
    });
  });
});
