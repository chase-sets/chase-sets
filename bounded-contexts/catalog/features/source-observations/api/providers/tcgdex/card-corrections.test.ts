import { describe, expect, it } from "vitest";
import { correctTcgdexCard } from "./card-corrections";
import { tcgdexCardReferencesByVariant, tcgdexCardVariants } from "./card-variants";
import { tcgdexPokemonTcgProviderProfile as profile } from "./profiles";

type Card = Parameters<typeof correctTcgdexCard>[0];

/** Each variant a card is stored as, with the TCGplayer key it is linked to. */
function read(setId: string, source: Card) {
  const card = correctTcgdexCard(source, setId);
  const cardVariants = tcgdexCardVariants(profile, card);
  const references = tcgdexCardReferencesByVariant({ profile, card, cardVariants, languageCode: "en" });
  return cardVariants.map((variant) => [
    variant.displayName,
    ...(references.get(variant.key) ?? []).map((reference) => reference.externalKey),
  ]);
}

const sold = (productId: number, ...sections: readonly string[]) => ({
  tcgplayer: { unit: "USD", ...Object.fromEntries(sections.map((name) => [name, { productId }])) },
});
const ordinaryOnly = { firstEdition: false, holo: false, normal: true, reverse: false, wPromo: false };
const generated = [{ type: "normal", size: "standard", variantId: "generated" }];
const reverseFoil = ["Parallel Set - Reverse Foil", "product:7:reverse-holofoil"];

describe("the printings TCGdex leaves out", () => {
  // TCGdex xy4-1, xy4-86, sm1-163 and xy0-10.
  it.each([
    [
      ["normal", "reverse-holofoil"],
      [["Standard Set", "product:7"], reverseFoil],
    ],
    [
      ["holofoil", "reverse-holofoil"],
      [["Standard Set Foil", "product:7"], reverseFoil],
    ],
    [["holofoil"], [["Standard Set Foil", "product:7"]]],
    [["reverse-holofoil"], [["Parallel Set - Reverse Foil", "product:7"]]],
    [
      ["normal", "holofoil"],
      [
        ["Standard Set", "product:7"],
        ["Standard Set Foil", "product:7:foil"],
      ],
    ],
  ])("reads a card with a filled-in version as sold in %o", (sections, printings) => {
    const card = { variants: ordinaryOnly, variants_detailed: generated, pricing: sold(7, ...sections) };
    expect(read("xy4", card)).toEqual(printings);
  });

  it("makes a card marked ordinary the holo TCGplayer sells, with its own version's product", () => {
    // TCGdex smp-SM97, a promo, and 30th-128, whose only version is stamped.
    const version = { type: "normal", size: "standard", thirdParty: { tcgplayer: 158169 } };
    const card = { variants: ordinaryOnly, pricing: sold(158169, "holofoil") };
    const holo = [["Standard Set Foil", "product:158169"]];
    expect(read("smp", { ...card, variants_detailed: [version] })).toEqual(holo);
    expect(read("30th", { ...card, variants_detailed: [{ ...version, stamp: ["30th-anniversary"] }] })).toEqual(holo);
    expect(correctTcgdexCard({ ...card, rarity: "Rare" }, "smp").rarity).toBe("Promo");
  });

  it("reads the logo version of the later EX sets as the reverse foil, priced or not", () => {
    // TCGdex ex13-94.
    const card = {
      variants: ordinaryOnly,
      variants_detailed: [
        { type: "normal", size: "standard", variantId: "endfynwn4n10gzq" },
        { type: "normal", size: "standard", stamp: ["set-logo"], variantId: "3takscxpcqodqyjzqnsbuwq6" },
      ],
    };
    expect(read("ex13", { ...card, pricing: sold(84687, "normal", "reverse-holofoil") })).toEqual([
      ["Standard Set", "product:84687"],
      ["Parallel Set - Reverse Foil", "product:84687:reverse-holofoil"],
    ]);
    expect(read("ex13", card)).toEqual([["Standard Set"], ["Parallel Set - Reverse Foil"]]);
    // Elsewhere the logo marks a version of its own.
    expect(read("ex5", card)).toEqual([["Standard Set"]]);
  });

  const filledIn = { variants: ordinaryOnly, variants_detailed: generated };
  it.each<[string, string, Card]>([
    ["without TCGplayer prices", "xy4", filledIn],
    [
      "marked holo with a filled-in version",
      "xy4",
      { variants: { ...ordinaryOnly, holo: true }, variants_detailed: generated, pricing: sold(7, "normal") },
    ],
    ["priced by edition", "ecard1", { ...filledIn, pricing: sold(7, "unlimited-holofoil") }],
    [
      "whose prices name no product",
      "xy4",
      { ...filledIn, pricing: { tcgplayer: { unit: "USD", holofoil: { lowPrice: 1 } } } },
    ],
    [
      "marked holo that TCGplayer also sells as ordinary",
      "ex6",
      {
        variants: { holo: true },
        variants_detailed: [{ type: "holo", variantId: "jr7oetx1mqug9" }],
        pricing: sold(7, "normal", "holofoil"),
      },
    ],
  ])("leaves a card %s as TCGdex marks it", (_name, setId, card) => {
    expect(correctTcgdexCard(card, setId)).toEqual(card);
  });
});

describe("curated TCGdex card facts", () => {
  it.each([
    ["sm2", "124", undefined, "Uncommon"],
    ["sm2", "130", undefined, "Uncommon"],
    ["sm3", "116", undefined, "Uncommon"],
    ["xy10", "111a", undefined, "Ultra Rare"],
    ["dp1", "120", "Empoleon LV.X", undefined],
    ["dp1", "121", "Infernape LV.X", undefined],
    ["dp1", "122", "Torterra LV.X", undefined],
  ] as const)("corrects %s-%s before import normalization", (setId, localId, name, rarity) => {
    const corrected = correctTcgdexCard({ name: "source name", localId, rarity: "Rare" }, setId);
    expect(corrected.name).toBe(name ?? "source name");
    expect(corrected.rarity).toBe(rarity ?? "Rare");
  });

  it("leaves a provider value alone when TCGdex already supplies the corrected fact", () => {
    expect(correctTcgdexCard({ name: "Empoleon LV.X", localId: "120", rarity: "Rare Holo LV.X" }, "dp1")).toEqual({
      name: "Empoleon LV.X",
      localId: "120",
      rarity: "Rare Holo LV.X",
    });
    expect(correctTcgdexCard({ name: "Shauna", localId: "111a", rarity: "Ultra Rare" }, "xy10")).toEqual({
      name: "Shauna",
      localId: "111a",
      rarity: "Ultra Rare",
    });
  });

  it("does not alter an unrelated card or its finish facts", () => {
    const card = {
      name: "Other Card",
      localId: "124",
      rarity: "Rare",
      variants: { normal: true, reverse: true },
      variants_detailed: [{ type: "normal" }, { type: "reverse" }],
    };
    expect(correctTcgdexCard(card, "sm3")).toEqual(card);
  });
});
