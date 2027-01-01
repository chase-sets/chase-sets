import { describe, expect, it } from "vitest";
import { correctTcgdexCard } from "./card-corrections";
import { tcgdexCardReferencesByVariant, tcgdexCardVariants } from "./card-variants";
import { tcgdexPokemonTcgProviderProfile as profile } from "./profiles";

type Card = Parameters<typeof correctTcgdexCard>[0];

/** Each variant a card is stored as, with the TCGplayer key it is linked to. */
function read(setId: string, source: Card, languageCode = "en") {
  const card = correctTcgdexCard(source, setId, languageCode);
  const cardVariants = tcgdexCardVariants(profile, card);
  const references = tcgdexCardReferencesByVariant({ profile, card, cardVariants, languageCode });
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
    expect(correctTcgdexCard({ ...card, rarity: "Rare" }, "smp", "en").rarity).toBe("Promo");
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
    [
      "marked holo with a filled-in version",
      "xy4",
      { variants: { ...ordinaryOnly, holo: true }, variants_detailed: generated, pricing: sold(7, "normal") },
    ],
    ["priced by edition", "ecard1", { ...filledIn, pricing: sold(7, "unlimited-holofoil") }],
    [
      "whose prices name no product, if it is a common card",
      "xy4",
      {
        ...filledIn,
        localId: "1",
        rarity: "Common",
        pricing: { tcgplayer: { unit: "USD", holofoil: { lowPrice: 1 } } },
      },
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
    expect(correctTcgdexCard(card, setId, "en")).toEqual(card);
  });

  const standard = [["Standard Set"]];
  const foil = [["Standard Set Foil"]];
  const foilAndReverse = [["Standard Set Foil"], ["Parallel Set - Reverse Foil"]];
  const unknown = [["Unclassified Variant - Unknown Finish"]];
  it.each<[string, string, string, string, readonly (readonly string[])[]]>([
    ["sma", "SV1", "Scyther", "Shiny rare", foil],
    ["sma", "SV87", "Silvally", "Secret Rare", foil],
    ["sma", "SV46", "Charizard-GX", "Shiny rare", foil],
    ["xyp", "XY01", "Chespin", "Promo", foil],
    ["xyp", "XY33", "Regirock", "Promo", standard],
    ["xyp", "XY150a", "Yveltal-EX", "Promo", foil],
    ["xyp", "XY176", "Champions Festival", "Promo", unknown],
    ["bwp", "BW14", "Tepig", "Common", standard],
    ["bwp", "BW77", "Victini", "Common", unknown],
    ["sm9", "10", "Shaymin \u25c7", "Rare", foil],
    ["sm9", "133", "Bill's Analysis", "Rare", foilAndReverse],
    ["sm115", "51", "Bill's Analysis", "Rare", standard],
    ["sm9", "172", "Misty's Favor", "Ultra Rare", foil],
    ["sm9", "54", "Nidoran", "Common", standard],
    ["sm9", "127", "Farfetch'd", "Uncommon", standard],
    ["xy12", "109", "Exeggutor", "Secret Rare", standard],
    ["xy4", "24a", "M Manectric-EX", "Rare", foil],
    ["xy10", "105a", "N", "Ultra Rare", unknown],
    ["xy6", "92a", "Trainers' Mail", "Uncommon", unknown],
    ["xy4", "5", "A card nobody has looked up", "Rare", unknown],
    ["mep", "1", "A promo nobody has looked up", "Common", unknown],
  ])("reads the finish of the unpriced card %s-%s, %s (%s)", (setId, localId, name, rarity, printings) => {
    expect(read(setId, { ...filledIn, localId, name, rarity })).toEqual(printings);
  });

  it("makes a Radiant Collection card a foil though TCGdex details an ordinary version", () => {
    const version = { type: "normal", size: "standard", variantId: "3takscxpcqodqyjzqnsbuwq6" };
    const card = { variants: ordinaryOnly, variants_detailed: [version] };
    expect(read("bw11", { ...card, localId: "RC4" })).toEqual(foil);
    expect(read("bw11", { ...card, localId: "RC1" })).toEqual(standard);
  });

  const reverseToo = [["Standard Set"], ["Parallel Set - Reverse Foil"]];
  it.each<[string, string, string, string, number, readonly (readonly string[])[]]>([
    ["SV8a", "ja", "142", "Neo Upper Energy", 187, foil],
    ["SV8a", "ja", "188", "A secret card", 187, foil],
    ["SV7", "ja", "094", "An ACE SPEC", 102, foil],
    ["SV7a", "ja", "065", "A secret card", 64, foil],
    ["SV8a", "zh-tw", "142", "Neo Upper Energy", 187, unknown],
    ["SV8a", "zh-tw", "188", "A secret card", 187, unknown],
    ["SV8a", "ja", "1", "\u30bf\u30de\u30bf\u30de", 187, standard],
    ["SV-P", "ja", "197", "\u30d4\u30ab\u30c1\u30e5\u30a6", 0, unknown],
    ["S-P", "ja", "1", "A promo", 0, unknown],
    ["M-P", "ja", "1", "A promo", 0, unknown],
    ["SV11W", "ja", "20", "\u30ec\u30b7\u30e9\u30e0ex", 86, unknown],
    ["MC", "ja", "743", "A card above the count", 742, unknown],
    ["SM7a", "ja", "61", "A common card above the count", 60, standard],
    ["sv08", "en", "250", "A card of an English set", 191, standard],
  ])(
    "reads the finish of %s in %s, card %s (%s), that TCGdex marks as ordinary",
    (setId, language, localId, name, official, printings) => {
      const version = { type: "normal", size: "standard", variantId: "endfynwn4n10gzq" };
      const card = { localId, name, rarity: "None", set: { cardCount: { official } }, variants: ordinaryOnly };
      expect(read(setId, { ...card, variants_detailed: [version] }, language)).toEqual(printings);
    },
  );

  it("reads an ACE SPEC card as one foil, whether TCGdex adds a reverse foil or filled its version in", () => {
    const card = { localId: "187", rarity: "None", set: { cardCount: { official: 187 } } };
    const both = {
      variants: { ...ordinaryOnly, reverse: true },
      variants_detailed: [{ type: "normal" }, { type: "reverse" }],
    };
    expect(read("SV8a", { ...card, ...both }, "ja")).toEqual(foil);
    expect(read("SV8a", { ...card, ...both, localId: "1" }, "ja")).toEqual(reverseToo);
    expect(read("SV8", { ...card, ...filledIn, localId: "95" }, "ja")).toEqual(foil);
  });

  it("believes TCGplayer's prices before what is known of a Japanese set", () => {
    const card = { localId: "188", rarity: "None", set: { cardCount: { official: 187 } }, variants: ordinaryOnly };
    const priced = { ...card, variants_detailed: [{ type: "normal" }], pricing: sold(7, "normal") };
    expect(read("SV8a", priced, "ja")[0]?.[0]).toBe("Standard Set");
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
    const corrected = correctTcgdexCard({ name: "source name", localId, rarity: "Rare" }, setId, "en");
    expect(corrected.name).toBe(name ?? "source name");
    expect(corrected.rarity).toBe(rarity ?? "Rare");
  });

  it("leaves a provider value alone when TCGdex already supplies the corrected fact", () => {
    expect(correctTcgdexCard({ name: "Empoleon LV.X", localId: "120", rarity: "Rare Holo LV.X" }, "dp1", "en")).toEqual(
      {
        name: "Empoleon LV.X",
        localId: "120",
        rarity: "Rare Holo LV.X",
      },
    );
    expect(correctTcgdexCard({ name: "Shauna", localId: "111a", rarity: "Ultra Rare" }, "xy10", "en")).toEqual({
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
    expect(correctTcgdexCard(card, "sm3", "en")).toEqual(card);
  });

  const standard = [["Standard Set"]];
  const foil = [["Standard Set Foil"]];
  const foilAndReverse = [["Standard Set Foil"], ["Parallel Set - Reverse Foil"]];
  const unknown = [["Unclassified Variant - Unknown Finish"]];
  it.each<[string, string, string, string, readonly (readonly string[])[]]>([
    ["sma", "SV1", "Scyther", "Shiny rare", foil],
    ["sma", "SV87", "Silvally", "Secret Rare", foil],
    ["sma", "SV46", "Charizard-GX", "Shiny rare", foil],
    ["xyp", "XY01", "Chespin", "Promo", foil],
    ["xyp", "XY33", "Regirock", "Promo", standard],
    ["xyp", "XY150a", "Yveltal-EX", "Promo", foil],
    ["xyp", "XY176", "Champions Festival", "Promo", unknown],
    ["bwp", "BW14", "Tepig", "Common", standard],
    ["bwp", "BW77", "Victini", "Common", unknown],
    ["sm9", "10", "Shaymin \u25c7", "Rare", foil],
    ["sm9", "133", "Bill's Analysis", "Rare", foilAndReverse],
    ["sm115", "51", "Bill's Analysis", "Rare", standard],
    ["sm9", "172", "Misty's Favor", "Ultra Rare", foil],
    ["sm9", "54", "Nidoran", "Common", standard],
    ["sm9", "127", "Farfetch'd", "Uncommon", standard],
    ["xy12", "109", "Exeggutor", "Secret Rare", standard],
    ["xy4", "24a", "M Manectric-EX", "Rare", foil],
    ["xy10", "105a", "N", "Ultra Rare", unknown],
    ["xy6", "92a", "Trainers' Mail", "Uncommon", unknown],
    ["xy4", "5", "A card nobody has looked up", "Rare", unknown],
    ["mep", "1", "A promo nobody has looked up", "Common", unknown],
  ])("reads the finish of the unpriced card %s-%s, %s (%s)", (setId, localId, name, rarity, printings) => {
    expect(read(setId, { ...filledIn, localId, name, rarity })).toEqual(printings);
  });

  it("makes a Radiant Collection card a foil though TCGdex details an ordinary version", () => {
    const version = { type: "normal", size: "standard", variantId: "3takscxpcqodqyjzqnsbuwq6" };
    const card = { variants: ordinaryOnly, variants_detailed: [version] };
    expect(read("bw11", { ...card, localId: "RC4" })).toEqual(foil);
    expect(read("bw11", { ...card, localId: "RC1" })).toEqual(standard);
  });
});
