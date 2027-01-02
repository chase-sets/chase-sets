import { describe, expect, it } from "vitest";
import { correctTcgdexCard } from "./card-corrections";
import { tcgdexCardReferencesByVariant, tcgdexCardVariants } from "./card-variants";
import { englishSetIdsOf } from "./english-print-rarity";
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
      ["Parallel Set - Set Logo Stamp", "product:84687:reverse-holofoil"],
    ]);
    expect(read("ex13", card)).toEqual([["Standard Set"], ["Parallel Set - Set Logo Stamp"]]);
    // Elsewhere the logo marks a print of its own.
    expect(read("ex5", card)).toEqual([["Standard Set"], ["Special Print - Set Logo Stamp"]]);
  });

  const foilAnd = (detail: Record<string, unknown>) => ({
    variants: { ...ordinaryOnly, normal: false, holo: true, reverse: true },
    variants_detailed: [
      { type: "holo", thirdParty: { tcgplayer: 7 } },
      { type: "reverse", ...detail },
    ],
    pricing: sold(7, "holofoil", "reverse-holofoil"),
  });
  it.each<[string, string, Record<string, unknown>]>([
    ["ex7", "Parallel Set - Set Logo Stamp", { stamp: ["set-logo"] }],
    ["ex10", "Parallel Set - Set Logo Stamp", { stamp: ["set-logo"] }],
    ["ex15", "Parallel Set - Set Logo Stamp", {}],
    ["ex6", "Parallel Set - Energy Foil", { foil: "energy" }],
    ["ex5", "Parallel Set - Energy Foil", { foil: "energy" }],
    ["ex5", "Parallel Set - Reverse Foil", {}],
    ["lc", "Parallel Set - Firework Foil", {}],
    ["sv01", "Parallel Set - Reverse Foil", {}],
  ])("names the reverse foil of %s %s, from %o", (setId, label, detail) => {
    expect(read(setId, foilAnd({ thirdParty: { tcgplayer: 7 }, ...detail }))).toEqual([
      ["Standard Set Foil", "product:7"],
      [label, "product:7:reverse-holofoil"],
    ]);
  });

  it.each(["ex7", "lc"])("names a reverse foil of %s without moving the card's own print or product", (setId) => {
    // TCGplayer sells a holo that TCGdex marks as ordinary.
    const stamp = setId === "ex7" ? { stamp: ["set-logo"] } : {};
    const card = {
      variants: { ...ordinaryOnly, reverse: true },
      variants_detailed: [{ type: "normal" }, { type: "reverse", ...stamp }],
      pricing: sold(12, "holofoil", "reverse-holofoil"),
    };
    const look = setId === "ex7" ? "Parallel Set - Set Logo Stamp" : "Parallel Set - Firework Foil";
    expect(read(setId, card)).toEqual([
      ["Standard Set Foil", "product:12"],
      [look, "product:12:reverse-holofoil"],
    ]);
  });

  it("leaves a jumbo of a logo set alone, and the Quick Ball cards of swsh1 their reverse foil", () => {
    const jumbo = { type: "reverse", size: "jumbo" };
    const card = { variants: ordinaryOnly, variants_detailed: [{ type: "normal" }, jumbo] };
    expect(read("ex7", card)).toEqual([["Standard Set"]]);
    // TCGdex swsh1-216.
    const quickBall = {
      variants: { ...ordinaryOnly, normal: false, holo: true, reverse: true },
      variants_detailed: [{ type: "reverse", foil: "quickball", thirdParty: { tcgplayer: 208512 } }, { type: "holo" }],
    };
    expect(read("swsh1", quickBall)).toEqual([
      ["Standard Set Foil"],
      ["Parallel Set - Reverse Foil", "product:208512"],
    ]);
    // swsh1-179, which TCGdex lists with a plain reverse foil as well.
    const both = {
      variants: { ...ordinaryOnly, reverse: true },
      variants_detailed: [
        { type: "normal" },
        { type: "reverse" },
        { type: "reverse", foil: "quickball", thirdParty: { tcgplayer: 208511 } },
      ],
      pricing: sold(208511, "normal", "reverse-holofoil"),
    };
    expect(read("swsh1", both)).toEqual([
      ["Standard Set", "product:208511"],
      ["Parallel Set - Reverse Foil", "product:208511:reverse-holofoil"],
    ]);
  });

  it.each([
    ["swsh9tg", "TG12", "Trainer Gallery Holo Rare"],
    ["swsh9tg", "TG13", "Trainer Gallery Holo Rare V or VMAX"],
    ["swsh10tg", "TG23", "Trainer Gallery Holo Rare V or VMAX"],
    ["swsh10tg", "TG24", "Trainer Gallery Ultra Rare"],
    ["swsh11tg", "TG11", "Trainer Gallery Holo Rare"],
    ["swsh11tg", "TG12", "Trainer Gallery Holo Rare V or VMAX"],
    ["swsh12tg", "TG28", "Trainer Gallery Ultra Rare"],
    ["swsh12tg", "TG29", "Trainer Gallery Secret Rare"],
    ["swsh12.5gg", "GG01", "Galarian Gallery Holo Rare"],
    ["swsh12.5gg", "GG34", "Galarian Gallery Holo Rare"],
    ["swsh12.5gg", "GG35", "Galarian Gallery Ultra Rare"],
    ["swsh12.5gg", "GG66", "Galarian Gallery Ultra Rare"],
    ["swsh12.5gg", "GG67", "Galarian Gallery Secret Rare"],
    ["swsh12.5gg", "GG70", "Galarian Gallery Secret Rare"],
    ["swsh12.5gg", "GG71", "Rare"],
    ["swsh12.5", "GG01", "Rare"],
    ["swsh12.5", "1", "Rare"],
  ])("gives %s-%s the rarity %s", (setId, localId, rarity) => {
    expect(correctTcgdexCard({ localId, rarity: "Rare" }, setId, "en").rarity).toBe(rarity);
    expect(correctTcgdexCard({ localId, rarity: "Rare" }, setId, "fr").rarity).toBe("Rare");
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

  it.each<[string, string, string, number, readonly (readonly string[])[]]>([
    ["S12a", "048", "ja", 172, foil],
    ["S12a", "047", "ja", 172, standard],
    ["S12a", "048", "th", 172, standard],
    ["S8b", "003", "ja", 184, foil],
    ["S8b", "154", "ja", 184, foil],
    ["S8b", "001", "ja", 184, standard],
    ["M2a", "010", "ja", 193, foil],
    ["E1", "103", "ja", 128, [["Unlimited Foil"], ["1st Edition"]]],
    ["E1", "71", "ja", 128, [["Unlimited"], ["1st Edition"]]],
  ])(
    "reads the ordinary print of %s-%s in %s as TCGdex or the known holos say",
    (setId, localId, language, official, printings) => {
      const details = [
        { type: "normal", subtype: "unlimited" },
        { type: "normal", stamp: ["1st edition"] },
      ];
      const card = { localId, rarity: "None", set: { cardCount: { official } }, variants: ordinaryOnly };
      expect(
        read(setId, { ...card, variants_detailed: setId === "E1" ? details : [{ type: "normal" }] }, language),
      ).toEqual(printings);
    },
  );

  const mirrorToo = [foil[0]!, reverseToo[1]!];
  it.each<[string, string, string, string, string, readonly (readonly string[])[]]>([
    ["SM12a", "135", "ja", "None", "normal", reverseToo],
    ["SM12a", "006", "ja", "None", "normal", mirrorToo],
    ["SM8b", "001", "ja", "None", "normal", reverseToo],
    ["SM8b", "110", "ja", "None", "normal", mirrorToo],
    ["SM12a", "021", "ja", "Rare Holo", "holo", foil],
    ["SM12a", "001", "ja", "Double rare", "holo", foil],
    ["SM12a", "174", "ja", "Ultra Rare", "holo", foil],
    ["SM12a", "011", "ja", "None", "normal", foil],
    ["SM12a", "012", "ja", "Rare Holo", "holo", reverseToo],
    ["SM12a", "135", "th", "None", "normal", standard],
    ["SM12", "001", "ja", "None", "normal", standard],
  ])(
    "reads the prints of %s-%s in %s (%s, %s), with its mirror",
    (setId, localId, language, rarity, type, printings) => {
      const variants = { ...ordinaryOnly, normal: type === "normal", holo: type === "holo" };
      const set = { cardCount: { official: setId === "SM8b" ? 150 : 173 } };
      expect(read(setId, { localId, rarity, set, variants, variants_detailed: [{ type }] }, language)).toEqual(
        printings,
      );
    },
  );

  it.each<[string, string, string, Partial<Card>]>([
    ["135", "None", "Standard Set", {}],
    ["135", "None", "Standard Set", { variants: { normal: false, holo: false, reverse: false } }],
    ["135", "None", "Standard Set", { variants: ordinaryOnly, variants_detailed: generated }],
    ["006", "None", "Standard Set Foil", { variants: ordinaryOnly, variants_detailed: generated }],
    ["012", "Rare Holo", "Standard Set", { variants: { holo: true }, variants_detailed: generated }],
    ["012", "Rare Holo", "Standard Set", { variants: { holo: true }, pricing: sold(7, "holofoil") }],
  ])("keeps the ordinary print of SM12a-%s (%s) the card itself: %s, from %o", (localId, rarity, label, marks) => {
    const source = { localId, rarity, set: { cardCount: { official: 173 } }, ...marks };
    const variants = tcgdexCardVariants(profile, correctTcgdexCard(source, "SM12a", "ja"));
    expect(variants.map(({ displayName, isPrimaryImage }) => [displayName, isPrimaryImage])).toEqual([
      [label, true],
      ["Parallel Set - Reverse Foil", false],
    ]);
  });

  it("gives two cards of SM12a each other's rarity back", () => {
    const set = { cardCount: { official: 173 } };
    const rarityOf = (localId: string, rarity: string, language: string) =>
      correctTcgdexCard({ localId, rarity, set }, "SM12a", language).rarity;
    expect(rarityOf("011", "None", "ja")).toBe("Rare Holo");
    expect(rarityOf("012", "Rare Holo", "ja")).toBe("No rarity mark");
    expect(rarityOf("012", "Rare Holo", "th")).toBe("Rare Holo");
  });

  it("keeps the reverse foils of a Japanese holo, and believes TCGplayer's prices first", () => {
    const card = {
      localId: "005",
      rarity: "None",
      set: { cardCount: { official: 187 } },
      variants: { ...ordinaryOnly, reverse: true },
      variants_detailed: [{ type: "normal" }, { type: "reverse", foil: "masterball" }, { type: "reverse" }],
    };
    const labels = (found: readonly (readonly string[])[]) => found.map(([label]) => label);
    const plain = labels(read("SV8a", { ...card, localId: "001" }, "ja"));
    expect(plain[0]).toBe("Standard Set");
    expect(labels(read("SV8a", card, "ja"))).toEqual(["Standard Set Foil", ...plain.slice(1)]);
    expect(read("SV8a", { ...card, pricing: sold(7, "normal") }, "ja")[0]?.[0]).toBe("Standard Set");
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
});

describe("the rarity of Japanese cards TCGdex has none for", () => {
  const rarityOf = (setId: string, localId: string, rarity?: string, languageCode = "ja") =>
    correctTcgdexCard({ localId, rarity, set: { cardCount: { official: 100 } } }, setId, languageCode).rarity;

  it.each([
    ["S9", "013", "Triple Rare"],
    ["S9", "101", "Ultra Rare"],
    ["S9", "124", "Hyper rare"],
    ["S9", "127", "Secret Rare"],
    ["S9a", "026", "Radiant Rare"],
    ["S9a", "071", "Character Rare"],
    ["S9a", "084", "Character Super Rare"],
    ["S12", "122", "Hyper rare"],
    ["SV2P", "083", "Illustration rare"],
    ["SV2P", "084", "Ultra Rare"],
    ["SV5a", "055", "ACE SPEC Rare"],
    ["SV7", "103", "Illustration rare"],
    ["SV7", "135", "Hyper rare"],
    ["SV8a", "187", "ACE SPEC Rare"],
    ["SV8a", "207", "Special illustration rare"],
  ])("reads %s %s as %s, whether TCGdex leaves it out or says None", (setId, localId, rarity) => {
    expect(rarityOf(setId, localId)).toBe(rarity);
    expect(rarityOf(setId, localId, "None")).toBe(rarity);
  });

  // The cards the English prints leave without a rarity. Promoting again fills only cards of these sets.
  it.each([
    ["SV2P", "085 090 091 095 096 097 098 099"],
    ["SV3", "125 129 130 131 132 137 138 139 140 141"],
    ["SV4K", "071 084 085 086 087 091 092 093 094 095"],
    ["SV4M", "071 080 085 086 087 091 092 093 094 095"],
    ["SV7", "094 096 101 114 122 123 124 125 126 131 132 133 134 135"],
    [
      "SV8a",
      "142 146 148 149 152 159 184 187 188 189 190 191 192 193 194 195 196 197 198 199 224 227 228 229 230 231 232 233 234 235 236 237",
    ],
  ])("has one for every card of %s without an English print", (setId, localIds) => {
    for (const localId of localIds.split(" ")) {
      expect(rarityOf(setId, localId), localId).toEqual(expect.any(String));
      expect(englishSetIdsOf(`${setId}-${localId}`), localId).not.toEqual([]);
    }
  });

  it("leaves a rarity TCGdex states, unlisted cards and other languages alone", () => {
    expect(rarityOf("S9a", "071", "Rare")).toBe("Rare");
    expect(rarityOf("S9", "012")).toBeUndefined();
    expect(rarityOf("S9", "012", "None")).toBe("No rarity mark");
    expect(rarityOf("S9", "128", "None")).toBeUndefined();
    expect(rarityOf("S9a", "071", undefined, "zh-tw")).toBeUndefined();
    expect(rarityOf("sv07", "103")).toBeUndefined();
  });

  it("does not change the finish", () => {
    const card = { localId: "101", name: "card", variants: ordinaryOnly, variants_detailed: generated };
    expect(correctTcgdexCard(card, "S9", "ja").variants).toEqual(correctTcgdexCard(card, "S9", "zh-tw").variants);
  });
});
