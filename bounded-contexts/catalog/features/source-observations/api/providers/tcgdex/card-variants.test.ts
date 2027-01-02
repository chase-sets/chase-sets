import { describe, expect, it } from "vitest";
import { correctTcgdexCard } from "./card-corrections";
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
  const ball = (foil: string) => version("reverse", null, { foil });
  const marks = { firstEdition: false, holo: false, normal: true, reverse: true, wPromo: false };
  const pokeBall = ["Premium Parallel Set - Poke Ball"];
  const masterBall = ["Premium Parallel Set - Master Ball"];
  const reverseFoil = ["Parallel Set - Reverse Foil"];

  it.each<[string, Card, readonly (readonly string[])[]]>([
    [
      "SV2a-035, with both ball patterns",
      { variants: marks, variants_detailed: [version("normal", null), ball("pokeball"), ball("masterball")] },
      [["Standard Set*"], pokeBall, masterBall],
    ],
    [
      "S11a-001, with the Poke Ball alone",
      { variants: marks, variants_detailed: [version("normal", null), ball("pokeball")] },
      [["Standard Set*"], pokeBall],
    ],
    [
      "SV8a-001, with a plain reverse foil too",
      {
        variants: marks,
        variants_detailed: [version("normal", null), ball("masterball"), version("reverse", null)],
      },
      [["Standard Set*"], reverseFoil, masterBall],
    ],
    [
      "me02.5-001, whose only reverse foil but the ball's has the energy pattern",
      { variants: marks, variants_detailed: [version("normal", null), ball("pokeball"), ball("energy")] },
      [["Standard Set*"], ["Parallel Set - Energy Foil"], pokeBall],
    ],
    [
      "M2a-001, with an energy pattern beside a plain one",
      { variants: marks, variants_detailed: [version("normal", null), version("reverse", null), ball("energy")] },
      [["Standard Set*"], reverseFoil, ["Parallel Set - Energy Foil"]],
    ],
    [
      "sve-017, whose foil has no name here",
      { variants: marks, variants_detailed: [version("normal", null), ball("tinsel")] },
      [["Standard Set*"], ["Parallel Set"]],
    ],
    [
      "dp5-92, with a league's foil beside a plain one",
      { variants: marks, variants_detailed: [version("normal", null), version("reverse", null), ball("league")] },
      [["Standard Set*"], reverseFoil],
    ],
    [
      "one marked in reverse foil alone",
      { variants: { ...marks, normal: false }, variants_detailed: [ball("masterball")] },
      [masterBall],
    ],
    [
      "one without a detailed reverse foil",
      { variants: marks, variants_detailed: [] },
      [["Standard Set*"], reverseFoil],
    ],
  ])("gives a card only the reverse foils TCGdex lists: %s", (_name, card, variants) => {
    expect(read(card)).toEqual(variants);
  });

  it("keeps a plain reverse foil that TCGplayer sells", () => {
    const card = {
      variants: marks,
      variants_detailed: [version("normal", 7), ball("pokeball")],
      pricing: { tcgplayer: { normal: { productId: 7 }, "reverse-holofoil": { productId: 7 } } },
    };
    expect(read(card).map(([name]) => name)).toEqual(["Standard Set*", ...reverseFoil, ...pokeBall]);
  });

  it("tells Base Set's four prints apart", () => {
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
    const prints = [
      ["Unlimited Foil*", "tcgplayer product:42382", "cardmarket product:273699"],
      ["Shadowless", "tcgplayer product:106999"],
      ["1st Edition", "tcgplayer product:106999:1st-edition"],
    ];
    const corrected = correctTcgdexCard(charizard, "base1", "en");
    expect(read(corrected)).toEqual([...prints.slice(0, 2), ["1999-2000 Print"], prints[2]]);

    // The same copyright line is no print of its own in Fossil, nor known of another language.
    expect(read(correctTcgdexCard(charizard, "base3", "en"))).toEqual(prints);
    expect(read(correctTcgdexCard(charizard, "base1", "de"))).toEqual(prints);

    // A stored profile version without the name goes on as before.
    const mapping = profile.normalizedObservationMapping;
    const variantRules = mapping.variantRules.filter((rule) => rule.variantKey !== "1999-2000-print");
    const older = { ...profile, normalizedObservationMapping: { ...mapping, variantRules } };
    const names = tcgdexCardVariants(older, corrected).map((variant) => variant.displayName);
    expect(names).toEqual(["Unlimited Foil", "Shadowless", "1st Edition"]);
  });

  describe("prints that did not come in a booster pack", () => {
    const labels = (card: Parameters<typeof correctTcgdexCard>[0], set = "dp5", language = "en") =>
      read(correctTcgdexCard(card, set, language) as Parameters<typeof read>[0]);
    const stamped = (type: string, product: number | null, stamp: readonly string[], more = {}) =>
      version(type, product, { stamp, ...more });
    const plain = [version("normal", 1), version("reverse", 1)];
    const reverse = ["Parallel Set - Reverse Foil", "tcgplayer product:1:reverse-holofoil"];

    it("are Items of their own, named by their stamps and foil, each with its product", () => {
      // TCGdex dp5-20, with a staff print added.
      const glaceon = {
        variants: { normal: true, reverse: true, holo: true },
        variants_detailed: [
          ...plain,
          stamped("normal", 2, ["platinum"]),
          version("holo", 3, { foil: "cosmos" }),
          stamped("holo", 4, ["staff", "pre-release"]),
          stamped("reverse", 5, ["player-rewards-program"], { foil: "cosmos" }),
        ],
      };
      expect(labels(glaceon)).toEqual([
        ["Standard Set*", "tcgplayer product:1"],
        // The only holo keeps the key an Item made before the foil had a name has.
        ["Special Print - Cosmos Foil", "tcgplayer product:3"],
        reverse,
        ["Special Print - Platinum Stamp", "tcgplayer product:2"],
        ["Special Print - Player Rewards Program Stamp, Cosmos Foil", "tcgplayer product:5"],
        ["Special Print - Prerelease Staff Stamp", "tcgplayer product:4"],
      ]);
      const keys = tcgdexCardVariants(profile, correctTcgdexCard(glaceon, "dp5", "en")).map(({ key }) => key);
      expect(keys).toEqual([
        "standard",
        "holofoil",
        "reverse-holo",
        "special-platinum",
        "special-player-rewards-program-cosmos",
        "special-pre-release-staff",
      ]);
    });

    it("have a variant beside the card's ordinary holo", () => {
      const card = {
        variants: { holo: true, reverse: true },
        variants_detailed: [version("holo", 1), version("reverse", 1), version("holo", 3, { foil: "cosmos" })],
      };
      expect(labels(card)).toEqual([
        ["Standard Set Foil*", "tcgplayer product:1"],
        reverse,
        ["Special Print - Cosmos Foil", "tcgplayer product:3"],
      ]);
    });

    it.each([
      ["a World Championship deck's copy", stamped("normal", 2, ["jason-klaczynski"])],
      ["an oversized card", stamped("normal", 2, ["snowflake"], { size: "jumbo" })],
      ["a misprint", version("normal", 2, { subtype: "no-e-reader" })],
      ["a misprint with a stamp", stamped("normal", 2, ["snowflake"], { subtype: "d-edition-error" })],
      ["a reverse foil's look", version("reverse", 2, { foil: "league" })],
      ["a stamp beside a known one", stamped("normal", 2, ["snowflake", "?"])],
      ["a foil with a stamp's name", version("holo", 2, { foil: "snowflake" })],
      ["a 1st Edition's foil", stamped("holo", 2, ["1st-edition"], { foil: "cosmos" })],
      ["two stamps written as one", stamped("normal", 2, ["pre-release+staff"])],
      ["an unknown subtype", stamped("normal", 2, ["snowflake"], { subtype: [] })],
      ["an unknown foil", stamped("normal", 2, ["snowflake"], { foil: 5 })],
      ["a name that TCGdex states", stamped("normal", 2, ["a-champion"], { specialPrint: "snowflake" })],
    ])("leave out %s", (_, detail) => {
      const card = { variants: { normal: true, reverse: true }, variants_detailed: [...plain, detail] };
      expect(labels(card).map(([label]) => label)).toEqual(["Standard Set*", "Parallel Set - Reverse Foil"]);
    });

    it("are not the holo that packs had, when the card has no other finish than that and its reverse foil", () => {
      const card = {
        variants: { holo: true, reverse: true },
        variants_detailed: [
          version("holo", 3, { foil: "cosmos" }),
          plain[1],
          version("normal", 7, { subtype: "no-e-reader" }),
        ],
      };
      expect(labels(card)).toEqual([
        ["Standard Set Foil*", "tcgplayer product:3"],
        [reverse[0], "tcgplayer product:1"],
      ]);
    });

    it("go on beside an entry that is no version", () => {
      const details = [...plain, 42, stamped("normal", 2, ["snowflake"], { specialPrint: "staff" })];
      const card = { variants: { normal: true, reverse: true }, variants_detailed: details as typeof plain };
      expect(labels(card).map(([label]) => label)).toEqual([
        "Standard Set*",
        "Parallel Set - Reverse Foil",
        "Special Print - Snowflake Stamp",
      ]);
    });

    it("leave out a name that two finishes share", () => {
      const card = {
        variants: { normal: true, reverse: true },
        variants_detailed: [...plain, stamped("normal", 2, ["snowflake"]), stamped("holo", 3, ["snowflake"])],
      };
      expect(labels(card).map(([label]) => label)).toEqual(["Standard Set*", "Parallel Set - Reverse Foil"]);
    });

    it("keep the card's own holo however TCGdex writes it, and never take a misprint for it", () => {
      const cosmos = version("holo", 3, { foil: "cosmos" });
      const card = (...more: ReturnType<typeof version>[]) =>
        labels({ variants: { normal: true, holofoil: true }, variants_detailed: [plain[0], ...more] });
      const own = [
        ["Standard Set*", "tcgplayer product:1"],
        ["Special Print - Cosmos Foil", "tcgplayer product:3"],
      ];
      expect(card(cosmos)).toEqual(own);
      expect(card(version("holo", 7, { subtype: "no-e-reader" }), cosmos)).toEqual(own);
      expect(card(version("holofoil", 2), cosmos)).toEqual([
        own[0],
        ["Standard Set Foil", "tcgplayer product:2"],
        own[1],
      ]);
    });

    it("do not take the product recorded for the whole card", () => {
      const card = {
        variants: { normal: true, holo: true },
        variants_detailed: [plain[0], version("holo", null, { foil: "cosmos" })],
        thirdParty: { tcgplayer: 9 },
        pricing: { tcgplayer: { holofoil: { productId: 9 } } },
      };
      expect(labels(card)).toEqual([["Standard Set*", "tcgplayer product:1"], ["Special Print - Cosmos Foil"]]);
    });

    it("each have a name and a key of their own", () => {
      const rules = profile.normalizedObservationMapping.variantRules;
      for (const all of [rules.map((rule) => rule.variantKey), rules.map((rule) => rule.displayName)])
        expect(new Set(all).size).toBe(all.length);
    });

    it("are the card itself where it has no ordinary print, in a promo series and in another language", () => {
      const only = { variants: { holo: true }, variants_detailed: [stamped("holo", 2, ["snowflake"])] };
      expect(labels(only).map(([label]) => label)).toEqual(["Standard Set Foil*"]);
      const card = { variants: { normal: true }, variants_detailed: [plain[0], stamped("holo", 2, ["snowflake"])] };
      expect(labels(card)).toHaveLength(2);
      for (const [set, language] of [
        ["svp", "en"],
        ["pop7", "en"],
        ["dp5", "de"],
      ])
        expect(labels(card, set, language).map(([label]) => label)).toEqual(["Standard Set*"]);
      const stated = {
        ...card,
        variants_detailed: [plain[0], stamped("holo", 2, ["staff"], { specialPrint: "staff" })],
      };
      expect(labels(stated, "dp5", "de")).toHaveLength(1);
    });

    it("stay unnamed for a stored profile version without them", () => {
      const mapping = profile.normalizedObservationMapping;
      const variantRules = mapping.variantRules.filter((rule) => !rule.variantKey.startsWith("special-"));
      const older = { ...profile, normalizedObservationMapping: { ...mapping, variantRules } };
      const card = {
        variants: { normal: true, holo: true },
        variants_detailed: [plain[0], version("holo", 3, { foil: "cosmos" }), stamped("normal", 2, ["snowflake"])],
      };
      const names = tcgdexCardVariants(older, correctTcgdexCard(card, "dp5", "en")).map((of) => of.displayName);
      expect(names).toEqual(["Standard Set", "Standard Set Foil"]);
    });
  });

  it("splits Red Cheeks by TCGplayer printing and keeps the existing Cardmarket product", () => {
    // TCGdex base1-58.
    const redCheeks = { subtype: "shadowless-red-cheek" };
    const pikachu = {
      localId: "58",
      variants: { firstEdition: true, normal: true },
      variants_detailed: [
        version("normal", 42402, { subtype: "unlimited" }),
        version("normal", 107055, { subtype: "shadowless", ...firstEdition }),
        version("normal", 107055, { subtype: "shadowless" }),
        version("normal", 147229, redCheeks, 660170),
        version("normal", 147229, { ...redCheeks, ...firstEdition }, 660170),
        version("normal", 362859, { size: "jumbo" }),
        version("normal", 275586, { subtype: "unlimited", stamp: ["poketour-99"] }),
      ],
    };
    const card = correctTcgdexCard(pikachu, "base1", "en");
    expect(read(card)).toEqual([
      ["Unlimited*", "tcgplayer product:42402"],
      ["Shadowless", "tcgplayer product:107055"],
      ["Shadowless - Red Cheeks", "tcgplayer product:147229", "cardmarket product:660170"],
      ["1st Edition", "tcgplayer product:107055:1st-edition"],
      ["Error - Red Cheeks (1st Edition)", "tcgplayer product:147229:1st-edition"],
    ]);
    expect(tcgdexCardVariants(profile, card).map(({ key }) => key)).toEqual([
      "standard",
      "shadowless",
      "shadowless-red-cheeks",
      "1st-edition",
      "error-red-cheeks-1st-edition",
    ]);
  });

  it("keeps Jungle No Symbol out of the ordinary and first-edition products, including their shared keys", () => {
    const holo = version("holo", 45129, {}, 273800);
    const missing = { subtype: "missing-expansion-symbol" };
    const jungle = (error: typeof holo, localId = "3") =>
      correctTcgdexCard(
        {
          localId,
          variants: { holo: true, firstEdition: true },
          variants_detailed: [holo, error, { ...holo, ...firstEdition }],
        },
        "base2",
        "en",
      );
    const misprint = version("holo", 45129, missing, 273800);
    const ordinary = [
      ["Unlimited Foil*", "tcgplayer product:45129"],
      ["1st Edition", "tcgplayer product:45129:1st-edition"],
    ];
    for (let number = 1; number <= 16; number++) {
      expect(read(jungle(misprint, String(number)))).toEqual([...ordinary, ["Error - No Symbol"]]);
    }
    expect(read(jungle(misprint, "17"))).toEqual(ordinary);
    expect(
      read(
        correctTcgdexCard(
          { localId: "3", variants: { holo: true }, variants_detailed: [holo, misprint] },
          "base2",
          "en",
        ),
      ),
    ).toEqual([["Standard Set Foil*", "tcgplayer product:45129", "cardmarket product:273800"], ["Error - No Symbol"]]);
    const own = jungle(version("holo", 9, missing, 10));
    expect(read(own)).toEqual([
      ["Unlimited Foil*", "tcgplayer product:45129"],
      ["1st Edition", "tcgplayer product:45129:1st-edition"],
      ["Error - No Symbol", "tcgplayer product:9", "cardmarket product:10"],
    ]);
    expect(tcgdexCardVariants(profile, own).at(-1)).toMatchObject({
      key: "error-no-symbol",
      parallelSet: false,
      isPrimaryImage: false,
    });
  });

  it("does not confuse Dark Dragonite #5 without holo with the ordinary non-holo #22", () => {
    const holo = version("holo", 84584, {}, 274058);
    const error = version("holo", 84584, { subtype: "no-holo-error" }, 274058);
    const printed = (localId: string) =>
      read(
        correctTcgdexCard(
          {
            localId,
            variants: { holo: true, firstEdition: true },
            variants_detailed: [holo, error, { ...holo, ...firstEdition }, { ...error, ...firstEdition }],
          },
          "base5",
          "en",
        ),
      );
    expect(printed("5")).toEqual([
      ["Unlimited Foil*", "tcgplayer product:84584"],
      ["1st Edition", "tcgplayer product:84584:1st-edition"],
      ["Error - No Holo"],
    ]);
    expect(printed("22")).toHaveLength(2);
  });

  it("does not borrow the whole card's product for a confirmed error without its own", () => {
    const card = correctTcgdexCard(
      {
        localId: "15",
        variants: { holo: true },
        variants_detailed: [version("holo", 44424), version("holo", null, { subtype: "evolution-box-error" })],
        pricing: { cardmarket: { idProduct: 273876 } },
      },
      "base3",
      "en",
    );
    expect(read(card)).toEqual([
      ["Standard Set Foil*", "tcgplayer product:44424", "cardmarket product:273876"],
      ["Error - Holo Cutout"],
    ]);
  });

  it("does not invent an error from the only print, an unverified detail or a different set or language", () => {
    const plain = version("holo", 1);
    const error = version("holo", 2, { subtype: "missing-expansion-symbol" });
    const card = { localId: "1", variants: { holo: true }, variants_detailed: [plain, error] };
    for (const corrected of [
      correctTcgdexCard({ ...card, variants_detailed: [error] }, "base2", "en"),
      correctTcgdexCard({ ...card, variants_detailed: [plain, { ...error, subtype: "unknown" }] }, "base2", "en"),
      correctTcgdexCard({ ...card, variants_detailed: [plain, { ...error, ...firstEdition }] }, "base2", "en"),
      correctTcgdexCard(card, "base3", "en"),
      correctTcgdexCard(card, "base2", "de"),
    ])
      expect(read(corrected)).toHaveLength(1);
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
    expect(read(machamp).slice(0, 2)).toEqual([["Unlimited Foil*", "tcgplayer product:42425"], ["Shadowless"]]);
  });

  it("links neither card when one product is named for two that TCGplayer does not tell apart", () => {
    const card = {
      variants: { normal: true },
      variants_detailed: [version("normal", 7), version("normal", 7, { subtype: "shadowless" })],
    };
    expect(read(card)).toEqual([["Unlimited*"], ["Shadowless"]]);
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
      ["Unlimited Foil*", "tcgplayer product:45120"],
      ["1st Edition", "tcgplayer product:45120:1st-edition"],
    ];
    expect(read(clefable)).toEqual(editions);
    // Without detailed versions, the prices name each edition's product.
    const prices = { "1st-edition-holofoil": { productId: 45120 }, "unlimited-holofoil": { productId: 45120 } };
    expect(read({ variants: clefable.variants, pricing: { tcgplayer: prices } })).toEqual(editions);
    const plainPrices = { "1st-edition": { productId: 45148 }, unlimited: { productId: 45148 } };
    expect(read({ variants: { firstEdition: true, normal: true }, pricing: { tcgplayer: plainPrices } })).toEqual([
      ["Unlimited*", "tcgplayer product:45148"],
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

  it("gives each pattern of Ascended Heroes its own Item and product", () => {
    // TCGdex me02.5-044.
    const hoothoot = {
      variants: { normal: true, reverse: true },
      variants_detailed: [
        version("normal", 675856),
        version("reverse", 676888, { foil: "duskball" }),
        version("reverse", 677028, { foil: "energy" }),
      ],
    };
    expect(read(hoothoot)).toEqual([
      ["Standard Set*", "tcgplayer product:675856"],
      ["Parallel Set - Energy Foil", "tcgplayer product:677028"],
      ["Premium Parallel Set - Dusk Ball", "tcgplayer product:676888"],
    ]);
    // The Item made before the pattern had a name stays the same one.
    expect(tcgdexCardVariants(profile, hoothoot).map(({ key }) => key)).toEqual([
      "standard",
      "reverse-holo",
      "dusk-ball",
    ]);
  });

  it("names no look that a stored profile version has no rule for", () => {
    const older = {
      ...profile,
      normalizedObservationMapping: {
        ...profile.normalizedObservationMapping,
        variantRules: profile.normalizedObservationMapping.variantRules.filter(({ variantKey }) =>
          ["standard", "holofoil", "reverse-holo", "poke-ball", "master-ball"].includes(variantKey),
        ),
      },
    };
    for (const foil of ["duskball", "energy", "tinsel"]) {
      const card = { variants: marks, variants_detailed: [version("normal", null), ball(foil), ball("pokeball")] };
      expect(tcgdexCardVariants(older, card).map(({ key, displayName }) => [key, displayName])).toEqual([
        ["standard", "Standard Set"],
        ["reverse-holo", "Parallel Set - Reverse Foil"],
        ["poke-ball", "Premium Parallel Set - Poke Ball"],
      ]);
    }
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

  it("makes no Item of a World Championship deck's copy, and keeps the card's own source key free", () => {
    // TCGdex swsh10.5-029 and swsh10.5-058, holos copied without foil for the decks of two players.
    const zapdos = {
      variants: { holo: true, normal: true, reverse: true },
      variants_detailed: [
        version("holo", 276954),
        version("reverse", 276954),
        version("normal", 637603, { stamp: ["jesse-parker"] }, 815464),
      ],
      pricing: { tcgplayer: { holofoil: { productId: 276954 }, "reverse-holofoil": { productId: 276954 } } },
    };
    expect(read(zapdos)).toEqual([
      ["Standard Set Foil", "tcgplayer product:276954"],
      ["Parallel Set - Reverse Foil", "tcgplayer product:276954:reverse-holofoil"],
    ]);
    const slaking = {
      variants: { holo: true, normal: true },
      variants_detailed: [version("holo", 276980), version("normal", 541774, { stamp: ["gabriel-fernandez"] })],
      pricing: { tcgplayer: { holofoil: { productId: 276980 } } },
    };
    expect(read(slaking)).toEqual([["Standard Set Foil", "tcgplayer product:276980"]]);
  });

  it.each([
    ["a player nobody listed yet", "holo", "normal", ["some-later-champion"]],
    ["prize packs", "normal", "holo", ["player-rewards-program"]],
    ["pre-release staff", "normal", "holo", ["pre-release", "staff"]],
    ["a pre-release, with the set's logo", "holo", "normal", ["set-logo"]],
    ["a league", "normal", "holo", ["poke-ball-league"]],
    ["a championship", "normal", "holo", ["regional-championships"]],
    ["a holiday calendar", "normal", "holo", ["snowflake"]],
    ["a store", "normal", "holo", ["build-a-bear"]],
  ])("makes no Item of a finish printed only for %s", (_name, ordinary, stamped, stamp) => {
    const card = {
      variants: { [ordinary]: true, [stamped]: true },
      variants_detailed: [version(ordinary, 1), version(stamped, 2, { stamp })],
    };
    const label = ordinary === "holo" ? "Standard Set Foil" : "Standard Set*";
    expect(read(card)).toEqual([[label, "tcgplayer product:1"]]);
  });

  it.each([
    ["the card's marks", ["holofoil", "standard", "reverse-holofoil"], ["holo", "normal", "reverse"]],
    ["the detailed versions", ["holo", "normal", "reverse"], ["holofoil", "standard", "reverseholo"]],
  ])("recognizes a special copy when %s use the profile's other names", (_name, marks, types) => {
    const [holo = "", normal = "", reverse = ""] = types;
    const card = {
      variants: Object.fromEntries(marks.map((mark) => [mark, true])),
      variants_detailed: [version(holo, 1), version(reverse, 1), version(normal, 2, { stamp: ["jesse-parker"] })],
    };
    expect(read(card)).toEqual([
      ["Standard Set Foil", "tcgplayer product:1"],
      ["Parallel Set - Reverse Foil", "tcgplayer product:1:reverse-holofoil"],
    ]);
  });

  it("recognizes an ordinary print by any name the profile knows its finish by", () => {
    const labels = (card: Card) => read(card).map(([label]) => label);
    const holo = [version("holofoil", 1), version("holo", 2, { stamp: ["winner"] }), version("normal", 3)];
    expect(labels({ variants: { holo: true, normal: true }, variants_detailed: holo })).toEqual([
      "Standard Set*",
      "Standard Set Foil",
    ]);
    const reverse = (stamp: string) => ({
      variants: { normal: true, reverse: true },
      variants_detailed: [version("normal", 1), version("reverseholo", 1, { stamp: [stamp] })],
    });
    const both = ["Standard Set*", "Parallel Set - Reverse Foil"];
    expect(labels(reverse("set-logo"))).toEqual(both);
    const sold = { normal: { productId: 1 }, "reverse-holofoil": { productId: 1 } };
    expect(labels({ ...reverse("pokemon-center"), pricing: { tcgplayer: sold } })).toEqual(both);
  });

  it("keeps the finishes of a card that has no ordinary print at all", () => {
    // TCGdex 30th-001: the stamp is on every copy there is.
    const stamped = version("holo", 1, { stamp: ["30th-anniversary"] });
    expect(read({ variants: { holo: true }, variants_detailed: [stamped] })).toEqual([
      ["Standard Set Foil*", "tcgplayer product:1"],
    ]);
    // Neither a jumbo nor another stamped finish is an ordinary print.
    const both = [version("normal", 2, { size: "jumbo" }), version("normal", 3, { stamp: ["winner"] }), stamped];
    expect(read({ variants: { holo: true, normal: true }, variants_detailed: both })).toEqual([
      ["Standard Set*", "tcgplayer product:3"],
      ["Standard Set Foil", "tcgplayer product:1"],
    ]);
  });

  it("keeps the reverse foil that carries the set's logo, priced or not", () => {
    // TCGdex ex7 to ex10, where every reverse foil has the logo.
    const card = {
      variants: { normal: true, reverse: true },
      variants_detailed: [version("normal", 1), version("reverse", 1, { stamp: ["set-logo"] })],
    };
    expect(read(card)).toEqual([
      ["Standard Set*", "tcgplayer product:1"],
      ["Parallel Set - Reverse Foil", "tcgplayer product:1:reverse-holofoil"],
    ]);
  });

  it("keeps a finish TCGplayer sells, whatever TCGdex stamps it with", () => {
    // TCGdex bw4-90, a card named Pokemon Center.
    const card = {
      variants: { normal: true, reverse: true },
      variants_detailed: [version("normal", 1), version("reverse", 1, { stamp: ["pokemon-center"] })],
    };
    const labels = (...sections: readonly string[]) => {
      const tcgplayer = Object.fromEntries(sections.map((section) => [section, { productId: 1 }]));
      return read({ ...card, pricing: { tcgplayer } }).map(([label]) => label);
    };
    expect(labels("normal", "reverse-holofoil")).toEqual(["Standard Set*", "Parallel Set - Reverse Foil"]);
    expect(labels("normal")).toEqual(["Standard Set*"]);
    expect(labels()).toEqual(["Standard Set*"]);
  });

  it("does not take a 1st Edition stamp for a special print", () => {
    const card = {
      variants: { firstEdition: true, holo: true, normal: true },
      variants_detailed: [version("holo", 1), version("normal", 2, firstEdition)],
    };
    expect(read(card).map(([label]) => label)).toEqual(["Unlimited*", "Unlimited Foil", "1st Edition"]);
    expect(tcgdexCardVariants(profile, card).map(({ key }) => key)).toEqual(["standard", "holofoil", "1st-edition"]);
  });

  it("keeps one Item for a card TCGdex marks no variant on", () => {
    expect(read({})).toEqual([["Standard Set*"]]);
    expect(read({ variants: { normal: false } })).toEqual([["Standard Set*"]]);
  });
});
