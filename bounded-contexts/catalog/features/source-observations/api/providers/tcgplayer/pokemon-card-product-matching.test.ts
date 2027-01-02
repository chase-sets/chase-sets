import { describe, expect, it } from "vitest";
import type { TcgplayerCardProduct } from "../../../../operator-session/domain/extension/card-products/contract";
import { matchPokemonCardProducts, type KnownFinish } from "./pokemon-card-product-matching";

const card = (productId: number, productName: string, number?: string): TcgplayerCardProduct => ({
  productId,
  productName,
  ...(number ? { number } : {}),
});
/** An Item named `<number>/<variant>`. */
const item = (name: string, number: string, variantKey: string) => ({
  catalogItemId: `${number}/${variantKey}`,
  name,
  number,
  variantKey,
});

function match(
  products: readonly TcgplayerCardProduct[],
  printings: readonly ReturnType<typeof item>[],
  references: readonly (readonly [catalogItemId: string, externalKey: string])[] = [],
  pending: readonly KnownFinish[] = [],
) {
  const result = matchPokemonCardProducts({
    products,
    printings,
    knownFinishes: pending,
    references: references.map(([catalogItemId, externalKey]) => ({ catalogItemId, externalKey })),
  });
  return {
    links: result.matches.map(({ catalogItemId, externalKey }) => [catalogItemId, externalKey]),
    left: result.exclusions.map(({ product, code }) => [product.productId, code]),
  };
}

describe("matching a set's TCGplayer cards to Pokemon Items", () => {
  it("keeps the ordinary Jungle keys whether the items were promoted already or have no references yet", () => {
    const printings = ["holofoil", "1st-edition", "error-no-symbol"].map((key) => item("Flareon", "3", key));
    const links = [
      ["3/holofoil", "product:45129"],
      ["3/1st-edition", "product:45129:1st-edition"],
    ] as const;
    for (const references of [[], links] as const) {
      expect(match([card(45129, "Flareon", "3/64")], printings, references)).toEqual({ links, left: [] });
    }
  });

  it.each([
    ["Fearow (Delta Species)", "018/101", "Fearow \u03b4", "18"],
    ["Gardevoir ex (Delta Species)", "093/101", "Gardevoir ex \u03b4", "93"],
    ["Chespin", "XY01", "Chespin", "XY01"],
    ["Ash-Greninja EX - XY133", "XY133", "Ash-Greninja-EX", "XY133"],
    ["Dialga (Full Art Promo)", "XY77", "Dialga", "XY77"],
    ["Aether Foundation Employee", "SV81/SV94", "Aether Foundation Employee", "SV81"],
    ["Bellsprout (45)", "045/147", "Bellsprout", "45"],
    ["Raikou EX (105 Full Art)", "105/108", "Raikou-EX", "105"],
    ["Blissey (H6)", "H06/H32", "Blissey", "H6"],
    ["Alolan Sandshrew - 19a/145", "019a/145", "Alolan Sandshrew", "19a"],
    ["Professor's Research [Professor Oak]", "023/025", "Professor's Research (Professor Oak)", "23"],
    ["Flabebe", "083/131", "Flab\u00e9b\u00e9", "83"],
  ])("finds %s", (productName, number, itemName, itemNumber) => {
    expect(match([card(1, productName, number)], [item(itemName, itemNumber, "standard")])).toEqual({
      links: [[`${itemNumber}/standard`, "product:1"]],
      left: [],
    });
  });

  it.each([
    ["a stamp", "Altaria - BW48 (Prerelease) [Staff]", "BW48", "card-version-unknown"],
    ["a stamp beside the repeated number", "Altaria (BW48/101 Staff)", "BW48/101", "card-version-unknown"],
    ["a foil it does not know", "Altaria - BW48 (Cosmos Holo)", "BW48", "card-version-unknown"],
    ["another name", "Swablu - BW48", "BW48", "card-name-differs"],
    ["an ordinary card where the Item is a delta species", "Fearow", "BW49", "card-name-differs"],
    ["a delta species where the Item is an ordinary card", "Altaria (Delta Species)", "BW48", "card-name-differs"],
    ["another card's number in the name", "Altaria - BW47", "BW48", "card-name-differs"],
    ["a number no Item has", "Altaria", "BW50", "catalog-item-missing"],
    ["a pattern no Item has", "Altaria (Poke Ball Pattern)", "BW48", "catalog-item-missing"],
    ["no number", "Altaria", undefined, "card-number-missing"],
  ])("leaves out %s", (_case, productName, number, code) => {
    const printings = [item("Altaria", "BW48", "holofoil"), item("Fearow \u03b4", "BW49", "holofoil")];
    expect(match([card(1, productName, number)], printings)).toEqual({ links: [], left: [[1, code]] });
  });

  it("gives each finish of a card the key its own source would", () => {
    expect(
      match(
        [card(1, "Fearow (Delta Species)", "018/101"), card(2, "Mew", "007/101"), card(3, "Ralts", "060/101")],
        [
          item("Fearow \u03b4", "18", "reverse-holo"),
          item("Fearow \u03b4", "18", "standard"),
          item("Mew", "7", "reverse-holo"),
          item("Mew", "7", "holofoil"),
          item("Ralts", "60", "1st-edition"),
          item("Ralts", "60", "holofoil"),
          item("Ralts", "60", "standard"),
        ],
      ),
    ).toEqual({
      links: [
        ["18/standard", "product:1"],
        ["18/reverse-holo", "product:1:reverse-holofoil"],
        ["7/holofoil", "product:2"],
        ["7/reverse-holo", "product:2:reverse-holofoil"],
        ["60/standard", "product:3"],
        ["60/holofoil", "product:3:foil"],
        ["60/1st-edition", "product:3:1st-edition"],
      ],
      left: [],
    });
  });

  it("gives a ball pattern its own product", () => {
    const printings = ["standard", "reverse-holo", "poke-ball", "master-ball"].map((key) =>
      item("Amoonguss", "11", key),
    );
    expect(
      match(
        [
          card(1, "Amoonguss", "011/086"),
          card(2, "Amoonguss (Poke Ball Pattern)", "011/086"),
          card(3, "Amoonguss (Master Ball Pattern)", "011/086"),
        ],
        printings,
      ).links,
    ).toEqual([
      ["11/standard", "product:1"],
      ["11/reverse-holo", "product:1:reverse-holofoil"],
      ["11/poke-ball", "product:2"],
      ["11/master-ball", "product:3"],
    ]);
  });

  it("leaves a first edition beside a shadowless print without a key", () => {
    const printings = ["standard", "shadowless", "1st-edition"].map((key) => item("Abra", "43", key));
    expect(match([card(1, "Abra", "043/102")], printings)).toEqual({ links: [["43/standard", "product:1"]], left: [] });
  });

  it("keeps the product an Item has and completes only its other finishes", () => {
    const printings = [item("Mew", "7", "standard"), item("Mew", "7", "reverse-holo")];
    const mew = card(1, "Mew", "007/101");
    const links = [
      ["7/standard", "product:1"],
      ["7/reverse-holo", "product:1:reverse-holofoil"],
    ];
    expect(match([mew], printings, [["7/standard", "product:1"]])).toEqual({ links, left: [] });
    expect(match([mew], printings, [links[0], links[1]] as [string, string][])).toEqual({ links, left: [] });
    expect(match([mew], printings, [["7/standard", "product:9"]])).toEqual({
      links: [],
      left: [[1, "catalog-item-has-another-product"]],
    });
    expect(match([mew], printings, [["elsewhere", "product:1:foil"]])).toEqual({
      links: [],
      left: [[1, "marketplace-product-on-another-item"]],
    });
  });

  it("adds no finish to a product it has unless every name and key is free to confirm it", () => {
    const standard = item("Mew", "7", "standard");
    const kept: [string, string] = ["7/standard", "product:1"];
    const mew = card(1, "Mew", "007/101");
    expect(match([mew], [standard, item("Mewtwo", "7", "reverse-holo")], [kept])).toEqual({
      links: [kept],
      left: [[1, "card-name-differs"]],
    });
    const printings = [standard, item("Mew", "7", "reverse-holo")];
    expect(match([card(1, "Mewtwo", "007/101")], printings, [kept])).toEqual({
      links: [kept],
      left: [[1, "card-name-differs"]],
    });
    expect(match([mew], printings, [kept, ["elsewhere", "product:1:reverse-holofoil"]])).toEqual({
      links: [kept],
      left: [[1, "marketplace-product-on-another-item"]],
    });
    // With nothing to add, a product that is linked already is not listed as left out.
    expect(match([card(1, "Mewtwo", "007/101")], [standard], [kept])).toEqual({ links: [kept], left: [] });
  });

  it("gives no shared key where a finish is a product of its own", () => {
    const printings = [item("Mew", "7", "standard"), item("Mew", "7", "reverse-holo")];
    for (const mark of [
      "Reverse Holofoil",
      "Reverse Holo",
      "007/101 Reverse Holo",
      "007/101 - Reverse Holo",
      "7 - Non-Holo",
      "Holo",
    ])
      expect(match([card(1, "Mew", "007/101"), card(2, `Mew (${mark})`, "007/101")], printings)).toEqual({
        links: [],
        left: [
          [2, "card-version-unknown"],
          [1, "marketplace-product-ambiguous"],
        ],
      });
    // A promo foil is another card, and says nothing about the set's own finishes.
    expect(match([card(1, "Mew", "007/101"), card(2, "Mew (Cosmos Holo)", "007/101")], printings).links).toHaveLength(
      2,
    );
  });

  it("keeps the plain key for a finish that waits for its Item", () => {
    const mew = card(1, "Mew", "007/101");
    const reverse = item("Mew", "7", "reverse-holo");
    const linked: [string, string] = ["7/reverse-holo", "product:1:reverse-holofoil"];
    const pending = [{ number: "007", variantKey: "standard" }];
    expect(match([mew], [reverse], [], pending)).toEqual({ links: [linked], left: [] });
    expect(match([mew], [reverse, item("Mew", "7", "standard")], [linked])).toEqual({
      links: [linked, ["7/standard", "product:1"]],
      left: [],
    });
    const first = item("Abra", "43", "1st-edition");
    expect(match([card(1, "Abra", "043/102")], [first], [], [{ number: "43", variantKey: "shadowless" }])).toEqual({
      links: [],
      left: [[1, "catalog-item-missing"]],
    });
  });

  it("says when the ordinary finish can't have the plain key", () => {
    const kept: [string, string] = ["7/reverse-holo", "product:1"];
    expect(
      match([card(1, "Mew", "7")], [item("Mew", "7", "standard"), item("Mew", "7", "reverse-holo")], [kept]),
    ).toEqual({ links: [kept], left: [[1, "marketplace-product-on-another-item"]] });
  });

  it("does not choose between two products or two Items", () => {
    const printings = [item("Mew", "7", "standard"), item("Mew", "7", "reverse-holo")];
    const twins = [card(1, "Mew", "007/101"), card(2, "Mew (Secret)", "007/101")];
    expect(match(twins, printings)).toEqual({
      links: [],
      left: [
        [1, "marketplace-product-ambiguous"],
        [2, "marketplace-product-ambiguous"],
      ],
    });
    // The second product may be the reverse holofoil's own, so that finish is not given the first one's.
    expect(match(twins, printings, [["7/standard", "product:1"]])).toEqual({
      links: [["7/standard", "product:1"]],
      left: [[2, "marketplace-product-ambiguous"]],
    });
    const duplicate = { ...item("Mew", "7", "standard"), catalogItemId: "duplicate" };
    expect(match([twins[0]!], [...printings, duplicate])).toEqual({
      links: [],
      left: [[1, "catalog-item-ambiguous"]],
    });
  });
});
