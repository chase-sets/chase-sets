import { describe, expect, it } from "vitest";
import { tcgdexCardReferencesByVariant, tcgdexCardVariants } from "./card-variants";
import { tcgdexPokemonTcgProviderProfile as profile } from "./profiles";

type Card = Parameters<typeof tcgdexCardVariants>[1] & Readonly<{ pricing?: Record<string, unknown> }>;

/** Each variant's label and what the import links it to; the primary one is marked with a star. */
function read(card: Card) {
  const cardVariants = tcgdexCardVariants(profile, card);
  const references = tcgdexCardReferencesByVariant({ profile, card, cardVariants, languageCode: "en" });
  return cardVariants.map((variant) => [
    `${variant.displayName}${variant.isPrimaryImage ? "*" : ""}`,
    ...(references.get(variant.key) ?? []).map((reference) => `${reference.providerKey} ${reference.externalKey}`),
  ]);
}

/** A version as TCGdex details it. */
function version(type: string, tcgplayer: number | null, more: Record<string, unknown> = {}, cardmarket?: number) {
  return {
    type,
    size: "standard",
    ...more,
    thirdParty: { ...(tcgplayer ? { tcgplayer } : {}), ...(cardmarket ? { cardmarket } : {}) },
  };
}
const firstEdition = { stamp: ["1st-edition"] };

describe("the variants of a TCGdex card", () => {
  it("tells Base Set's Unlimited, Shadowless and 1st Edition prints apart", () => {
    // TCGdex base1-4.
    const charizard = {
      variants: { firstEdition: true, holo: true, normal: false, reverse: false },
      variants_detailed: [
        version("holo", 42382, { subtype: "unlimited" }, 273699),
        version("holo", 106999, { subtype: "shadowless", ...firstEdition }, 660224),
        version("holo", 106999, { subtype: "shadowless" }, 660224),
        version("holo", null, { subtype: "1999-2000-copyright" }),
      ],
      pricing: { tcgplayer: { holofoil: { productId: 42382 } }, cardmarket: { idProduct: 273699 } },
    };
    expect(read(charizard)).toEqual([
      ["Standard Set Foil*", "tcgplayer product:42382", "cardmarket product:273699"],
      ["Shadowless", "tcgplayer product:106999"],
      ["1st Edition", "tcgplayer product:106999:1st-edition"],
    ]);
  });

  it("gives the red-cheeked Pikachu its own Item and leaves other special versions out", () => {
    // TCGdex base1-58.
    const redCheeks = { subtype: "shadowless-red-cheek" };
    const pikachu = {
      variants: { firstEdition: true, normal: true },
      variants_detailed: [
        version("normal", 42402, { subtype: "unlimited" }),
        version("normal", 107055, { subtype: "shadowless", ...firstEdition }),
        version("normal", 107055, { subtype: "shadowless" }),
        version("normal", 147229, redCheeks),
        version("normal", 147229, { ...redCheeks, ...firstEdition }),
        version("normal", 362859, { size: "jumbo" }),
        version("normal", 275586, { subtype: "unlimited", stamp: ["poketour-99"] }),
      ],
    };
    expect(read(pikachu)).toEqual([
      ["Standard Set*", "tcgplayer product:42402"],
      ["Shadowless", "tcgplayer product:107055"],
      ["Shadowless - Red Cheeks", "tcgplayer product:147229"],
      ["1st Edition", "tcgplayer product:107055:1st-edition"],
    ]);
  });

  it("links a Shadowless card without a product of its own to none, not to the Unlimited one", () => {
    // TCGdex base1-8.
    const machamp = {
      variants: { firstEdition: true, holo: true },
      variants_detailed: [
        version("holo", 42425, { subtype: "unlimited" }),
        version("holo", null, { subtype: "shadowless", ...firstEdition }),
        version("holo", null, { subtype: "shadowless" }),
      ],
      pricing: { tcgplayer: { shadowless: { productId: 42425 } }, cardmarket: { idProduct: 273703 } },
    };
    expect(read(machamp).slice(0, 2)).toEqual([["Standard Set Foil*", "tcgplayer product:42425"], ["Shadowless"]]);
  });

  it("links neither card when one product is named for two that TCGplayer does not tell apart", () => {
    const card = {
      variants: { normal: true },
      variants_detailed: [version("normal", 7), version("normal", 7, { subtype: "shadowless" })],
    };
    expect(read(card)).toEqual([["Standard Set*"], ["Shadowless"]]);
  });

  it("gives both editions of a card sold as one product a key", () => {
    // TCGdex base2-1. The print without an expansion symbol and the prerelease one are other cards.
    const clefable = {
      variants: { firstEdition: true, holo: true },
      variants_detailed: [
        version("holo", 45121, { subtype: "missing-expansion-symbol" }),
        version("holo", 45120),
        version("holo", 45120, firstEdition),
        version("holo", 45122, { stamp: ["pre-release"] }),
      ],
    };
    const editions = [
      ["Standard Set Foil*", "tcgplayer product:45120"],
      ["1st Edition", "tcgplayer product:45120:1st-edition"],
    ];
    expect(read(clefable)).toEqual(editions);
    // Without detailed versions, the prices name each edition's product.
    const prices = { "1st-edition-holofoil": { productId: 45120 }, "unlimited-holofoil": { productId: 45120 } };
    expect(read({ variants: clefable.variants, pricing: { tcgplayer: prices } })).toEqual(editions);
    const plainPrices = { "1st-edition": { productId: 45148 }, unlimited: { productId: 45148 } };
    expect(read({ variants: { firstEdition: true, normal: true }, pricing: { tcgplayer: plainPrices } })).toEqual([
      ["Standard Set*", "tcgplayer product:45148"],
      ["1st Edition", "tcgplayer product:45148:1st-edition"],
    ]);
  });

  it("gives Poke Ball and Master Ball foils their own Items beside the reverse foil", () => {
    // TCGdex sv08.5-001.
    const exeggcute = {
      variants: { normal: true, reverse: true },
      variants_detailed: [
        version("normal", 610356),
        version("reverse", 610356),
        version("reverse", 610536, { foil: "pokeball" }),
        version("reverse", 610637, { foil: "masterball" }),
      ],
    };
    expect(read(exeggcute)).toEqual([
      ["Standard Set*", "tcgplayer product:610356"],
      ["Parallel Set - Reverse Foil", "tcgplayer product:610356:reverse-holofoil"],
      ["Premium Parallel Set - Poke Ball", "tcgplayer product:610536"],
      ["Premium Parallel Set - Master Ball", "tcgplayer product:610637"],
    ]);
  });

  it("prefers the ordinary version of a variant, then another foil, then a stamped one, never a jumbo", () => {
    const holo = (...variants_detailed: readonly ReturnType<typeof version>[]) =>
      read({ variants: { holo: true }, variants_detailed })[0]?.slice(1);
    const plain = version("holo", 1);
    const cosmos = version("holo", 2, { foil: "cosmos" });
    const stamped = version("holo", 3, { stamp: ["set-logo"] });
    const jumbo = version("holo", 4, { size: "jumbo", stamp: ["winner"] });
    expect(holo(jumbo, stamped, cosmos, plain)).toEqual(["tcgplayer product:1"]);
    expect(holo(jumbo, stamped, cosmos)).toEqual(["tcgplayer product:2"]);
    expect(holo(jumbo, stamped)).toEqual(["tcgplayer product:3"]);
    expect(holo(jumbo)).toEqual([]);
    // An ordinary version without a product does not borrow a special one's.
    expect(holo(cosmos, version("holo", null))).toEqual([]);
    // Several products for equally ordinary versions name neither.
    expect(holo(cosmos, version("holo", 5, { foil: "tinsel" }))).toEqual([]);
  });

  it("keeps one Item for a card TCGdex marks no variant on", () => {
    expect(read({})).toEqual([["Standard Set*"]]);
    expect(read({ variants: { normal: false } })).toEqual([["Standard Set*"]]);
  });
});
