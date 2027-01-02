import { describe, expect, it, vi } from "vitest";
import {
  fetchTcgdexEnglishMirrorEntity,
  fetchTcgdexExpansionOptions,
  fetchTcgdexSeriesOptions,
  fetchTcgdexSetFacts,
  fetchTcgdexSetObservationPayloads,
  listTcgdexLanguageOptions,
  normalizeTcgdexImageAsset,
  TcgdexSetNotFound,
  type TcgdexObservationPayload,
} from "./tcgdex-client";
import type { DecodedPicture } from "../seeding/product-asset-normalization";
import {
  requireCatalogProviderSourceObservationMappingContract,
  tcgdexPokemonTcgProviderProfile,
} from "../provider-integration-profiles";
import { requireCatalogProviderSourceObservation } from "../promotion/provider-source-observation-normalizer";

const testImageProcessor = {
  async metadata() {
    return { width: 734, height: 1024 };
  },
  async normalizeDisplaySource(body: Uint8Array) {
    return { pixels: body.slice(1), width: 734, height: 1024, channels: 4 as const };
  },
  async resizeToWebp(input: { picture: DecodedPicture; width: number; quality: number }) {
    return {
      body: new Uint8Array([input.width % 251, input.quality, input.picture.pixels.byteLength]),
      width: input.width,
      height: Math.round(input.width * 1.4),
    };
  },
};

describe("TCGdex client", () => {
  it("preloads supported language options from the Catalog-owned allowlist", () => {
    expect(listTcgdexLanguageOptions(tcgdexPokemonTcgProviderProfile)).toEqual(
      expect.arrayContaining([{ languageCode: "en" }, { languageCode: "ja" }, { languageCode: "zh-tw" }]),
    );
  });

  it("reads the series, code and release date its set list leaves out, and nothing it cannot use", async () => {
    const read = (setId: string, set: unknown, status = 200) =>
      fetchTcgdexSetFacts({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "EN",
        setId,
        fetch: async (input) => {
          expect(String(input)).toBe(`https://api.tcgdex.net/v2/en/sets/${setId}`);
          return new Response(JSON.stringify(set), { status });
        },
      });

    await expect(
      read("base2", {
        id: "base2",
        serie: { id: "base", name: "Base" },
        abbreviation: { official: "JU" },
        releaseDate: "1999-06-16",
      }),
    ).resolves.toEqual({ seriesId: "base", officialSetCode: "JU", releaseDate: "1999-06-16" });
    await expect(read("basep", { id: "basep", tcgOnline: "PR", releaseDate: "July 1999" })).resolves.toEqual({
      seriesId: null,
      officialSetCode: "PR",
      releaseDate: null,
    });
    await expect(read("base2", { id: "base3" })).rejects.toThrow("answered with another set");
    await expect(read("base2", {}, 404)).rejects.toBeInstanceOf(TcgdexSetNotFound);
    await expect(read("base2", {}, 503)).rejects.toThrow("failed with 503");
  });

  it("normalizes TCGdex series and expansion metadata for import selection", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/series",
        [
          { id: "me", name: "Mega Evolution", logo: "https://assets.tcgdex.net/en/me/me01/logo" },
          { id: "sv", name: "Scarlet & Violet" },
        ],
      ],
      [
        "https://api.tcgdex.net/v2/en/series/me",
        {
          id: "me",
          name: "Mega Evolution",
          sets: [
            {
              id: "me02.5",
              name: "Ascended Heroes",
              logo: "https://assets.tcgdex.net/en/me/me02.5/logo",
              symbol: "https://assets.tcgdex.net/univ/me/me02.5/symbol",
              cardCount: { total: 295, official: 217 },
            },
          ],
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    await expect(
      fetchTcgdexSeriesOptions({ profile: tcgdexPokemonTcgProviderProfile, languageCode: "EN", fetch: fetcher }),
    ).resolves.toEqual([
      { seriesId: "me", name: "Mega Evolution", logoUrl: "https://assets.tcgdex.net/en/me/me01/logo" },
      { seriesId: "sv", name: "Scarlet & Violet", logoUrl: null },
    ]);
    await expect(
      fetchTcgdexExpansionOptions({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        seriesId: "ME",
        fetch: fetcher,
      }),
    ).resolves.toEqual([
      {
        expansionId: "me02.5",
        name: "Ascended Heroes",
        seriesId: "me",
        seriesName: "Mega Evolution",
        logoUrl: "https://assets.tcgdex.net/en/me/me02.5/logo",
        symbolUrl: "https://assets.tcgdex.net/univ/me/me02.5/symbol",
        cardCount: 295,
        officialCardCount: 217,
      },
    ]);
  });

  it("records provider image URLs for Source Observations without writing bucket assets", async () => {
    const requestedUrls: string[] = [];
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/sets/swsh3",
        {
          id: "swsh3",
          name: "Darkness Ablaze",
          releaseDate: "2020-08-14",
          cardCount: { official: 189, reverse: 155, total: 201 },
          abbreviation: { official: "DAA" },
          serie: { id: "swsh", name: "Sword & Shield" },
          cards: [{ id: "swsh3-136", localId: "136", name: "Furret" }],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/swsh3-136",
        {
          id: "swsh3-136",
          localId: "136",
          name: "Furret",
          image: "https://assets.tcgdex.net/en/swsh/swsh3/136",
          category: "Pokemon",
          illustrator: "tetsuya koizumi",
          rarity: "Uncommon",
          updated: "2026-05-15T00:00:00.000Z",
          set: { id: "swsh3", name: "Darkness Ablaze" },
          pricing: { tcgplayer: { updated: "2026-05-15T00:00:00.000Z" } },
          variants: { reverse: true, normal: true, holo: false },
        },
      ],
    ]);

    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      const response = responses.get(url);
      if (!response) {
        return new Response(null, { status: 404 });
      }

      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "EN",
        setId: "SWSH3",
        fetch: fetcher,
      }),
    );

    expect(observations).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      observationId: "tcgdex_en_swsh3_136",
      providerKey: "tcgdex",
      externalKey: "swsh3-136",
      sourceUrl: "https://api.tcgdex.net/v2/en/cards/swsh3-136",
      languageCode: "en",
      sourceUpdatedAt: "2026-05-15T00:00:00.000Z",
      normalized: {
        name: "Furret",
        cardNumber: "136",
        setId: "swsh3",
        setName: "Darkness Ablaze",
        expansionId: "swsh3",
        expansionName: "Darkness Ablaze",
        expansionAbbreviation: "DAA",
        expansionCardCount: 189,
        expansionParallelSetCardCount: 155,
        seriesName: "Sword & Shield",
        rarity: "Uncommon",
        illustrator: "tetsuya koizumi",
        releaseYear: 2020,
        imageUrls: ["https://assets.tcgdex.net/en/swsh/swsh3/136/high.webp"],
        mergeIdentity: {
          tcg: "pokemon",
          productLineName: "Pokemon",
          setName: "Darkness Ablaze",
          printedProductName: "Furret",
          collectorNumber: "136",
          languageCode: "en",
        },
        productAssetSet: null,
        parallelSet: false,
        cardVariantKey: "standard",
        cardVariantLabel: "Standard Set",
        cardVariantSourceKey: "normal",
        cardVariantIsPrimaryImage: true,
        imageDisclaimer: null,
      },
    });
    expect(observations[1]).toMatchObject({
      observationId: "tcgdex_en_swsh3_136_reverse_holo",
      externalKey: "swsh3-136:reverse-holo",
      normalized: {
        parallelSet: true,
        cardVariantKey: "reverse-holo",
        cardVariantLabel: "Parallel Set - Reverse Foil",
        cardVariantSourceKey: "reverse",
        cardVariantIsPrimaryImage: false,
        imageDisclaimer:
          "TCGDex provides one image for this card number. This Catalog Item represents the Parallel Set - Reverse Foil variant, so the image may not show the exact foil or pattern.",
      },
    });
    expect(requestedUrls).not.toContain("https://assets.tcgdex.net/en/swsh/swsh3/136/high.webp");
    expect(observations[0]?.sourceRecordHash).toHaveLength(64);
    expect(observations[0]?.sourcePayload).not.toHaveProperty("pricing");
  });

  it("uses the selected series as a reference fallback when set metadata omits serie", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/ja/sets/sv8",
        {
          id: "SV8",
          name: "Super Electric Breaker",
          cardCount: { official: 106, total: 106 },
          cards: [{ id: "SV8-001", localId: "001", name: "Pokemon A" }],
        },
      ],
      [
        "https://api.tcgdex.net/v2/ja/cards/SV8-001",
        {
          id: "SV8-001",
          localId: "001",
          name: "Pokemon A",
          image: "https://assets.tcgdex.net/ja/sv/sv8/001",
          category: "Pokemon",
          set: { id: "SV8", name: "Super Electric Breaker" },
          variants: { normal: true },
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "ja",
        seriesId: "SV",
        setId: "SV8",
        fetch: fetcher,
      }),
    );

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      observationId: "tcgdex_ja_sv8_001",
      languageCode: "ja",
      normalized: {
        setId: "SV8",
        expansionId: "SV8",
        seriesId: "sv",
      },
    });
  });

  it("uses Pokemon marketplace language for premium parallel variants", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/sets/sv4pt5",
        {
          id: "sv4pt5",
          name: "Scarlet & Violet - 151",
          cards: [{ id: "sv4pt5-025", localId: "025", name: "Pikachu" }],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/sv4pt5-025",
        {
          id: "sv4pt5-025",
          localId: "025",
          name: "Pikachu",
          image: "https://assets.tcgdex.net/en/sv/sv4pt5/025",
          category: "Pokemon",
          set: { id: "sv4pt5", name: "Scarlet & Violet - 151" },
          variants: {
            normal: true,
            holo: true,
            pokeball: true,
            masterBall: true,
            confettiFoil: true,
          },
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        setId: "sv4pt5",
        fetch: fetcher,
      }),
    );

    expect(observations.map((observation) => observation.normalized.cardVariantLabel)).toEqual([
      "Standard Set",
      "Standard Set Foil",
      "Premium Parallel Set - Poke Ball",
      "Premium Parallel Set - Master Ball",
      "Unclassified Variant - Confetti Foil",
    ]);
    expect(observations.map((observation) => observation.normalized.parallelSet)).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
    expect(observations.map((observation) => observation.externalKey)).toEqual([
      "sv4pt5-025",
      "sv4pt5-025:holofoil",
      "sv4pt5-025:poke-ball",
      "sv4pt5-025:master-ball",
      "sv4pt5-025:confetti-foil",
    ]);
  });

  it("captures unambiguous marketplace product ids as Catalog Item references", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/sets/sv1",
        {
          id: "sv1",
          name: "Scarlet & Violet",
          cards: [{ id: "sv1-001", localId: "001", name: "Sprigatito" }],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/sv1-001",
        {
          id: "sv1-001",
          localId: "001",
          name: "Sprigatito",
          category: "Pokemon",
          set: { id: "sv1", name: "Scarlet & Violet" },
          variants: {
            normal: true,
            reverse: true,
          },
          pricing: {
            tcgplayer: {
              normal: { productId: 490001 },
              "reverse-holofoil": { productId: 490002 },
            },
          },
          variants_detailed: [
            { type: "normal", tcgplayerProductId: 490001, cardmarketId: 880001 },
            { type: "reverse", tcgplayerProductId: 490002, cardmarketId: 880002 },
          ],
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        setId: "sv1",
        fetch: fetcher,
      }),
    );

    expect(observations.map((observation) => observation.normalized.externalCatalogItemReferences)).toEqual([
      [
        { providerKey: "tcgplayer", externalKey: "product:490001" },
        { providerKey: "cardmarket", externalKey: "product:880001" },
      ],
      [
        { providerKey: "tcgplayer", externalKey: "product:490002" },
        { providerKey: "cardmarket", externalKey: "product:880002" },
      ],
    ]);
    expect(observations[0]?.sourcePayload).not.toHaveProperty("pricing");
  });

  it("keeps the Japanese print's marketplace product ids off other language editions of the same card id", async () => {
    const card = (languageCode: string) => ({
      id: "sv8-001",
      localId: "001",
      name: languageCode === "ja" ? "Japanese name" : "Traditional Chinese name",
      category: "Pokemon",
      set: { id: "sv8", name: "Super Electric Breaker" },
      variants: { normal: true },
      pricing: {
        tcgplayer: { normal: { productId: 600001 } },
        cardmarket: { idProduct: 770001 },
      },
    });
    const responses = new Map<string, unknown>();
    for (const languageCode of ["ja", "zh-tw"]) {
      responses.set(`https://api.tcgdex.net/v2/${languageCode}/sets/sv8`, {
        id: "sv8",
        name: "Super Electric Breaker",
        cards: [{ id: "sv8-001", localId: "001", name: card(languageCode).name }],
      });
      responses.set(`https://api.tcgdex.net/v2/${languageCode}/cards/sv8-001`, card(languageCode));
    }
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };
    const referencesFor = async (languageCode: string) =>
      normalizeTcgdexObservationPayloads(
        await fetchTcgdexSetObservationPayloads({
          profile: tcgdexPokemonTcgProviderProfile,
          languageCode,
          setId: "sv8",
          fetch: fetcher,
        }),
      ).map((observation) => observation.normalized.externalCatalogItemReferences);

    expect(await referencesFor("ja")).toEqual([
      [
        { providerKey: "tcgplayer", externalKey: "product:600001" },
        { providerKey: "cardmarket", externalKey: "product:770001" },
      ],
    ]);
    expect(await referencesFor("zh-tw")).toEqual([[]]);
  });

  it("does not read a TCGdex card id as a marketplace product id", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/ja/sets/sv8",
        {
          id: "sv8",
          name: "Super Electric Breaker",
          cards: [{ id: "sv8-002", localId: "002", name: "Japanese name" }],
        },
      ],
      [
        "https://api.tcgdex.net/v2/ja/cards/sv8-002",
        {
          id: "sv8-002",
          localId: "002",
          name: "Japanese name",
          category: "Pokemon",
          set: { id: "sv8", name: "Super Electric Breaker" },
          variants: { normal: true },
          variants_detailed: [{ type: "normal", id: "sv8-002-normal" }],
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "ja",
        setId: "sv8",
        fetch: fetcher,
      }),
    );

    expect(observations.map((observation) => observation.normalized.externalCatalogItemReferences)).toEqual([[]]);
  });

  it("reads each print's marketplace product ids from its TCGdex variant thirdParty record", async () => {
    // Shape of TCGdex ja sv8-132: the variant names its TCGplayer product
    // while TCGdex has no TCGplayer prices for it.
    const card = (languageCode: string) => ({
      id: "sv8-132",
      localId: "132",
      name: languageCode === "ja" ? "Japanese name" : "Traditional Chinese name",
      category: "Pokemon",
      set: { id: "sv8", name: "Super Electric Breaker" },
      variants: { holo: true },
      variants_detailed: [
        {
          type: "holo",
          thirdParty: { cardmarket: 793597, tcgplayer: 587699 },
          pricing: { cardmarket: { idProduct: 793597 }, tcgplayer: null },
        },
      ],
    });
    const responses = new Map<string, unknown>();
    for (const languageCode of ["ja", "zh-tw"]) {
      responses.set(`https://api.tcgdex.net/v2/${languageCode}/sets/sv8`, {
        id: "sv8",
        name: "Super Electric Breaker",
        cards: [{ id: "sv8-132", localId: "132", name: card(languageCode).name }],
      });
      responses.set(`https://api.tcgdex.net/v2/${languageCode}/cards/sv8-132`, card(languageCode));
    }
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };
    const observationsFor = async (languageCode: string) =>
      normalizeTcgdexObservationPayloads(
        await fetchTcgdexSetObservationPayloads({
          profile: tcgdexPokemonTcgProviderProfile,
          languageCode,
          setId: "sv8",
          fetch: fetcher,
        }),
      );
    const references = (observation: { normalized: { externalCatalogItemReferences?: unknown } }) =>
      observation.normalized.externalCatalogItemReferences;

    const japanese = await observationsFor("ja");
    expect(japanese.map(references)).toEqual([
      [
        { providerKey: "tcgplayer", externalKey: "product:587699" },
        { providerKey: "cardmarket", externalKey: "product:793597" },
      ],
    ]);
    // Its daily prices are no fact about the card, so they never make an Observation look changed.
    expect(japanese[0]?.sourcePayload).toMatchObject({
      variants_detailed: [{ type: "holo", thirdParty: { cardmarket: 793597, tcgplayer: 587699 } }],
    });
    expect(JSON.stringify(japanese[0]?.sourcePayload)).not.toContain("pricing");
    expect((await observationsFor("zh-tw")).map(references)).toEqual([[]]);
  });

  it("keeps each variant's own thirdParty product ids and tells apart the variants of one TCGplayer product", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/sets/sv1",
        {
          id: "sv1",
          name: "Scarlet & Violet",
          cards: [
            { id: "sv1-001", localId: "001", name: "Sprigatito" },
            { id: "sv1-002", localId: "002", name: "Floragato" },
          ],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/sv1-001",
        {
          id: "sv1-001",
          localId: "001",
          name: "Sprigatito",
          category: "Pokemon",
          set: { id: "sv1", name: "Scarlet & Violet" },
          variants: { normal: true, reverse: true },
          variants_detailed: [
            { type: "normal", thirdParty: { tcgplayer: 490001, cardmarket: 880001 } },
            { type: "reverse", thirdParty: { tcgplayer: 490002, cardmarket: 880002 } },
          ],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/sv1-002",
        {
          id: "sv1-002",
          localId: "002",
          name: "Floragato",
          category: "Pokemon",
          set: { id: "sv1", name: "Scarlet & Violet" },
          variants: { normal: true, reverse: true },
          // Both prints are one TCGplayer and one Cardmarket product. Only TCGplayer's SKUs name the print.
          variants_detailed: [
            { type: "normal", thirdParty: { tcgplayer: 490003, cardmarket: 880003 } },
            { type: "reverse", thirdParty: { tcgplayer: 490003, cardmarket: 880003 } },
          ],
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        setId: "sv1",
        fetch: fetcher,
      }),
    );

    expect(observations.map((observation) => observation.normalized.externalCatalogItemReferences)).toEqual([
      [
        { providerKey: "tcgplayer", externalKey: "product:490001" },
        { providerKey: "cardmarket", externalKey: "product:880001" },
      ],
      [
        { providerKey: "tcgplayer", externalKey: "product:490002" },
        { providerKey: "cardmarket", externalKey: "product:880002" },
      ],
      [{ providerKey: "tcgplayer", externalKey: "product:490003" }],
      [{ providerKey: "tcgplayer", externalKey: "product:490003:reverse-holofoil" }],
    ]);
  });

  describe("facts TCGdex records wrongly", () => {
    const importCard = async (input: {
      setId: string;
      rarity?: string;
      variants: Record<string, boolean>;
      variantsDetailed?: readonly unknown[];
      localId?: string;
      name?: string;
      languageCode?: string;
      image?: string;
      officialCardCount?: number;
      setCardCount?: Readonly<{ official?: number; total?: number }>;
    }) => {
      const localId = input.localId ?? "45";
      const languageCode = input.languageCode ?? "en";
      const card = {
        id: `${input.setId}-${localId}`,
        localId,
        image: input.image,
        name: input.name ?? "Rhydon",
        category: "Pokemon",
        rarity: input.rarity,
        set: { id: input.setId, name: input.setId, cardCount: { official: input.officialCardCount } },
        variants: input.variants,
        variants_detailed: input.variantsDetailed,
      };
      const responses = new Map<string, unknown>([
        [
          `https://api.tcgdex.net/v2/${languageCode}/sets/${input.setId.toLowerCase()}`,
          {
            id: input.setId,
            name: input.setId,
            cardCount: input.setCardCount,
            cards: [{ id: card.id, localId: card.localId, name: card.name }],
          },
        ],
        [`https://api.tcgdex.net/v2/${languageCode}/cards/${card.id}`, card],
      ]);
      return normalizeTcgdexObservationPayloads(
        await fetchTcgdexSetObservationPayloads({
          profile: tcgdexPokemonTcgProviderProfile,
          languageCode,
          setId: input.setId,
          fetch: async (url) => {
            const response = responses.get(String(url));
            return response
              ? new Response(JSON.stringify(response), { status: 200 })
              : new Response(null, { status: 404 });
          },
        }),
      );
    };

    it.each(["basep", "np", "dpp", "bwp", "swshp"])("gives a promo from %s the rarity Promo", async (setId) => {
      const [observation, ...others] = await importCard({ setId, rarity: "Common", variants: { normal: true } });

      expect(others).toEqual([]);
      expect(observation?.normalized.rarity).toBe("Promo");
      expect(observation?.sourcePayload).toMatchObject({ rarity: "Common" });
    });

    it("keeps the source's rarity outside the promo sets", async () => {
      const [rated] = await importCard({ setId: "base2", rarity: "Uncommon", variants: { normal: true } });
      const [unrated] = await importCard({ setId: "base2", variants: { normal: true } });

      expect(rated?.normalized.rarity).toBe("Uncommon");
      expect(unrated?.normalized.rarity ?? null).toBeNull();
    });

    it.each([
      ["S12a", "048", 172, "No rarity mark"],
      ["tk-ex-latia", "1", 10, "No rarity mark"],
      // Above the printed count, an ACE SPEC card, and a number that is not one of the count's.
      ["SV8a", "207", 187, null],
      ["SV7", "094", 102, null],
      ["xy8", "146a", 162, null],
      ["SV7", "094", undefined, null],
    ])("never takes the word None as a rarity: %s %s of %s", async (setId, localId, officialCardCount, rarity) => {
      const input = { setId, localId, officialCardCount, variants: { normal: true } };
      const [observation] = await importCard({ ...input, rarity: "None" });

      expect(observation?.normalized.rarity ?? null).toBe(rarity);
      expect(observation?.sourcePayload).toMatchObject({ rarity: "None" });
      // A rarity TCGdex names is kept, whatever the card's number.
      expect((await importCard({ ...input, rarity: "Rare" }))[0]?.normalized.rarity).toBe("Rare");
    });

    it.each([
      ["SV8a", "188", { official: 187, total: 237 }, "Standard Set Foil"],
      ["SV8a", "101", { official: 187, total: 237 }, "Standard Set"],
      ["MF", "41", { official: 40, total: 49 }, "Unclassified Variant - Unknown Finish"],
      // The total counts the cards above the printed count too, so it says nothing about them.
      ["MF", "41", { total: 40 }, "Standard Set"],
    ])("takes the printed count from the set when the card %s %s leaves it out", async (...facts) => {
      const [setId, localId, setCardCount, finish] = facts;
      const variants = { normal: true };
      const variantsDetailed = [{ type: "normal", size: "standard", variantId: "endfynwn4n10gzq" }];
      const input = { languageCode: "ja", setId, localId, rarity: "None", variants, variantsDetailed, setCardCount };
      const observations = await importCard(input);

      expect(observations.map(({ normalized }) => normalized.cardVariantLabel)).toEqual([finish]);
      expect(observations[0]?.sourcePayload).toMatchObject({ variants, variants_detailed: variantsDetailed });
      expect(observations[0]?.sourcePayload).not.toHaveProperty("set.cardCount.official");
    });

    it("believes the card's own printed count before the set's", async () => {
      const input = { languageCode: "ja", setId: "SV8a", localId: "188", variants: { normal: true } };
      const [observation] = await importCard({ ...input, officialCardCount: 187, setCardCount: { official: 200 } });

      expect(observation?.normalized.cardVariantLabel).toBe("Standard Set Foil");
    });

    it("gives a promo without a rarity the rarity Promo", async () => {
      const [observation] = await importCard({ setId: "svp", rarity: "None", variants: { normal: true } });

      expect(observation?.normalized.rarity).toBe("Promo");
    });

    it.each([
      ["sm2", "124", "Rhydon", "Uncommon", "Rhydon"],
      ["sm2", "130", "Rhydon", "Uncommon", "Rhydon"],
      ["sm3", "116", "Rhydon", "Uncommon", "Rhydon"],
      ["xy10", "111a", "Rhydon", "Ultra Rare", "Rhydon"],
      ["dp1", "120", "Empoleon", "Rare", "Empoleon LV.X"],
      ["dp1", "121", "Infernape", "Rare", "Infernape LV.X"],
      ["dp1", "122", "Torterra", "Rare", "Torterra LV.X"],
    ] as const)(
      "corrects %s-%s in the imported normalized observation",
      async (setId, localId, name, rarity, correctedName) => {
        const [observation] = await importCard({
          setId,
          localId,
          name,
          rarity: "Rare",
          variants: { normal: true },
        });

        expect(observation?.normalized.name).toBe(correctedName);
        expect(observation?.normalized.mergeIdentity?.printedProductName).toBe(correctedName);
        expect(observation?.normalized.rarity).toBe(rarity);
        expect(observation?.sourcePayload).toMatchObject({ name, rarity: "Rare" });
      },
    );

    it.each([
      ["fr", "dp1", "120", "Pingoleon"],
      ["de", "dp1", "121", "Panferno"],
      ["fr", "xy10", "111a", "Shana"],
    ])("keeps what TCGdex says of the %s card %s-%s", async (languageCode, setId, localId, name) => {
      const [observation] = await importCard({
        languageCode,
        setId,
        localId,
        name,
        rarity: "Rare",
        variants: { normal: true },
      });

      expect(observation?.normalized).toMatchObject({ languageCode, name, rarity: "Rare" });
    });

    it("leaves out a reverse foil from an expansion printed without them", async () => {
      // TCGdex base2-45: the unlimited printing is recorded as a reverse foil.
      const observations = await importCard({
        setId: "base2",
        rarity: "Uncommon",
        variants: { firstEdition: true, holo: false, normal: true, reverse: true, wPromo: false },
        variantsDetailed: [
          { type: "normal", stamp: ["1st-edition"], thirdParty: { tcgplayer: 45148 } },
          { type: "reverse", thirdParty: { tcgplayer: 45148 } },
        ],
      });

      expect(observations.map((observation) => observation.externalKey)).toEqual(["base2-45", "base2-45:1st-edition"]);
      expect(observations.map((observation) => observation.normalized.cardVariantLabel)).toEqual([
        "Unlimited",
        "1st Edition",
      ]);
      expect(observations.map((observation) => observation.normalized.externalCatalogItemReferences)).toEqual([
        [{ providerKey: "tcgplayer", externalKey: "product:45148" }],
        [{ providerKey: "tcgplayer", externalKey: "product:45148:1st-edition" }],
      ]);
      expect(observations[0]?.sourcePayload).toMatchObject({ variants: { reverse: true } });
    });

    it.each([
      [{ reverse: true }, ["Standard Set"]],
      [{ holo: true, reverse: true }, ["Standard Set Foil"]],
      [{ firstEdition: true, reverse: true }, ["Unlimited", "1st Edition"]],
    ])("keeps the card when its marks are %o", async (variants, labels) => {
      const observations = await importCard({ setId: "neo4", variants });

      expect(observations.map((observation) => observation.normalized.cardVariantLabel)).toEqual(labels);
    });

    it.each([
      ["swsh4.5sv", "SV078", "swsh4.5"],
      ["swsh9tg", "TG01", "swsh9"],
      ["swsh10tg", "TG30", "swsh10"],
      ["swsh11tg", "TG04", "swsh11"],
      ["swsh12tg", "TG30", "swsh12"],
      ["swsh12.5gg", "GG35", "swsh12.5"],
    ])("finds the picture of a card from %s under its main set", async (setId, localId, mainSetId) => {
      const [observation, ...others] = await importCard({ setId, localId, variants: { holo: true } });

      const imageBaseUrl = `https://assets.tcgdex.net/en/swsh/${mainSetId}/${localId}`;
      expect(others).toEqual([]);
      expect(observation?.normalized).toMatchObject({ imageBaseUrl, imageUrls: [`${imageBaseUrl}/high.webp`] });
      expect(observation?.sourcePayload).not.toHaveProperty("image");
    });

    it("keeps the picture TCGdex gives a gallery card itself", async () => {
      const image = "https://assets.tcgdex.net/en/swsh/swsh12.5gg/GG35";
      const [observation] = await importCard({ setId: "swsh12.5gg", localId: "GG35", image, variants: { holo: true } });

      expect(observation?.normalized).toMatchObject({ imageBaseUrl: image, imageUrls: [`${image}/high.webp`] });
    });

    it.each([
      ["mep", "027", "me/mep"],
      ["svp", "191", "sv/svp"],
    ])("finds the picture of a promo from %s whose record names none", async (setId, localId, folder) => {
      const [observation, ...others] = await importCard({ setId, localId, variants: { holo: true } });

      const imageBaseUrl = `https://assets.tcgdex.net/en/${folder}/${localId}`;
      expect(others).toEqual([]);
      expect(observation?.normalized).toMatchObject({ imageBaseUrl, imageUrls: [`${imageBaseUrl}/high.webp`] });
      expect(observation?.sourcePayload).not.toHaveProperty("image");
    });

    it.each([
      ["sm3.5", "1", "sm/sm35"],
      ["sm7.5", "78", "sm/sm75"],
    ])("finds the picture of a card from %s in the folder without the dot", async (setId, localId, folder) => {
      const [observation] = await importCard({ setId, localId, variants: { holo: true } });

      const imageBaseUrl = `https://assets.tcgdex.net/en/${folder}/${localId}`;
      expect(observation?.normalized).toMatchObject({ imageBaseUrl, imageUrls: [`${imageBaseUrl}/high.webp`] });
      expect(observation?.sourcePayload).not.toHaveProperty("image");
    });

    it.each([
      ["S8b", "242", "S/S8b"],
      ["S12a", "258", "S/S12a"],
      ["SM8b", "120", "SM/SM8b"],
      ["SM12a", "135", "SM/SM12a"],
      ["SV5M", "001", "SV/SV5M"],
      ["SV8", "032", "SV/SV8"],
    ])("finds the picture of a Japanese card from %s whose record names none", async (setId, localId, folder) => {
      const [observation] = await importCard({ setId, localId, languageCode: "ja", variants: { holo: true } });

      const imageBaseUrl = `https://assets.tcgdex.net/ja/${folder}/${localId}`;
      expect(observation?.normalized).toMatchObject({ imageBaseUrl, imageUrls: [`${imageBaseUrl}/high.webp`] });
      expect(observation?.sourcePayload).not.toHaveProperty("image");
    });

    describe("a card TCGdex has no picture of and pokemon-tcg-data has", () => {
      const listed = { setId: "ecard2", localId: "H01", name: "Ampharos", variants: { holo: true } };
      const imageUrl = "https://images.pokemontcg.io/ecard2/H1_hires.png";

      it("gets that picture, by its address as it is", async () => {
        const [observation] = await importCard(listed);

        expect(observation?.normalized).toMatchObject({ imageBaseUrl: imageUrl, imageUrls: [imageUrl] });
        expect(observation?.sourcePayload).not.toHaveProperty("image");
      });

      it("keeps the picture TCGdex names", async () => {
        const image = "https://assets.tcgdex.net/en/ecard/ecard2/H01";
        const [observation] = await importCard({ ...listed, image });

        expect(observation?.normalized).toMatchObject({ imageBaseUrl: image, imageUrls: [`${image}/high.webp`] });
      });

      it.each([
        ["another name", { name: "Arcanine" }],
        ["another number", { localId: "H99" }],
        ["another set", { setId: "ecard1" }],
        ["another language", { languageCode: "de" }],
      ])("gets none with %s", async (_what, changed) => {
        const [observation] = await importCard({ ...listed, ...changed });

        expect(observation?.normalized).toMatchObject({ imageBaseUrl: null, imageUrls: [] });
      });

      it("says whose picture another finish shows", async () => {
        const observations = await importCard({ ...listed, variants: { holo: true, reverse: true } });

        expect(observations[1]?.normalized.imageDisclaimer).toMatch(/^Pokemon TCG Data provides one image/);
      });
    });

    describe("a card with pictures of its single prints", () => {
      const image = "https://assets.tcgdex.net/en/sv/sv08.5/001";
      const card = { setId: "sv08.5", localId: "001", image, variants: { normal: true, reverse: true } };

      it("gives each print its own, without a note", async () => {
        const [ordinary, reverse] = await importCard(card);

        const imageUrl = "https://images.scrydex.com/pokemon/sv8pt5-1rh/large";
        expect(ordinary?.normalized).toMatchObject({ imageBaseUrl: image, imageDisclaimer: null });
        expect(reverse?.normalized).toMatchObject({
          cardVariantKey: "reverse-holo",
          imageBaseUrl: imageUrl,
          imageUrls: [imageUrl],
          imageDisclaimer: null,
        });
      });

      it("keeps the card's own in another language, with its note", async () => {
        const [, reverse] = await importCard({ ...card, languageCode: "de" });

        expect(reverse?.normalized.imageBaseUrl).toBe(image);
        expect(reverse?.normalized.imageDisclaimer).toMatch(/^TCGDex provides one image/);
      });

      it("says so where it shows the print most like it", async () => {
        const [machamp] = await importCard({ setId: "base1", localId: "8", variants: { holo: true } });

        expect(machamp?.normalized.imageBaseUrl).toBe("https://images.scrydex.com/pokemon/base1-8u/large");
        expect(machamp?.normalized.imageDisclaimer).toMatch(/^There is no image of this print\./);
      });
    });

    it("guesses no picture for a Japanese set TCGdex has none of", async () => {
      const [observation] = await importCard({
        setId: "E1",
        localId: "010",
        languageCode: "ja",
        variants: { normal: true },
      });

      expect(observation?.normalized).toMatchObject({ imageUrls: [] });
    });

    it("keeps the picture TCGdex names for a promo itself", async () => {
      const image = "https://assets.tcgdex.net/en/sv/named-by-tcgdex/085";
      const [observation] = await importCard({ setId: "svp", localId: "085", image, variants: { holo: true } });

      expect(observation?.normalized).toMatchObject({ imageBaseUrl: image, imageUrls: [`${image}/high.webp`] });
    });

    it.each([
      ["ecard2", "50a"],
      ["xy8", "146a"],
    ])("guesses no picture for %s %s, whose number another print shares", async (setId, localId) => {
      const [observation] = await importCard({ setId, localId, variants: { holo: true } });

      expect(observation?.normalized).toMatchObject({ imageUrls: [] });
    });

    it.each(["swsh12.5", "xy5tg"])("guesses no picture for a card from %s", async (setId) => {
      const [observation] = await importCard({ setId, localId: "TG01", variants: { holo: true } });

      expect(observation?.normalized).toMatchObject({ imageUrls: [] });
      expect((observation?.normalized as { imageBaseUrl?: unknown }).imageBaseUrl ?? null).toBeNull();
    });

    it.each(["si1", "lc", "basep"])("keeps the reverse foil in %s", async (setId) => {
      const observations = await importCard({ setId, variants: { reverse: true } });

      expect(observations.map((observation) => observation.normalized.cardVariantLabel)).toEqual([
        "Parallel Set - Reverse Foil",
      ]);
    });
  });

  it("tells variants with one priced TCGplayer product apart and skips a repeated Cardmarket one", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/sets/swsh3",
        {
          id: "swsh3",
          name: "Darkness Ablaze",
          cards: [{ id: "swsh3-136", localId: "136", name: "Furret" }],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/swsh3-136",
        {
          id: "swsh3-136",
          localId: "136",
          name: "Furret",
          category: "Pokemon",
          set: { id: "swsh3", name: "Darkness Ablaze" },
          variants: {
            normal: true,
            reverse: true,
          },
          pricing: {
            tcgplayer: {
              normal: { productId: 219333 },
              "reverse-holofoil": { productId: 219333 },
            },
            cardmarket: { idProduct: 483559 },
          },
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        setId: "swsh3",
        fetch: fetcher,
      }),
    );

    expect(observations.map((observation) => observation.normalized.externalCatalogItemReferences)).toEqual([
      [{ providerKey: "tcgplayer", externalKey: "product:219333" }],
      [{ providerKey: "tcgplayer", externalKey: "product:219333:reverse-holofoil" }],
    ]);
  });

  it("reports set import progress while fetching cards", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/sets/swsh3",
        {
          id: "swsh3",
          name: "Darkness Ablaze",
          cards: [
            { id: "swsh3-136", localId: "136", name: "Furret" },
            { id: "swsh3-137", localId: "137", name: "Sentret" },
          ],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/swsh3-136",
        {
          id: "swsh3-136",
          localId: "136",
          name: "Furret",
          image: "https://assets.tcgdex.net/en/swsh/swsh3/136",
          category: "Pokemon",
          set: { id: "swsh3", name: "Darkness Ablaze" },
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/swsh3-137",
        {
          id: "swsh3-137",
          localId: "137",
          name: "Sentret",
          category: "Pokemon",
          set: { id: "swsh3", name: "Darkness Ablaze" },
        },
      ],
    ]);
    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      const response = responses.get(url);
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };
    const progress: unknown[] = [];

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        setId: "swsh3",
        fetch: fetcher,
        onProgress: (event) => {
          progress.push(event);
        },
      }),
    );

    expect(observations).toHaveLength(2);
    expect(progress).toEqual([
      { phase: "fetching", completed: 0, total: 2, currentName: null },
      { phase: "fetching", completed: 1, total: 2, currentName: "Furret" },
      { phase: "fetching", completed: 2, total: 2, currentName: "Sentret" },
    ]);
  });

  it("records observations without image urls when TCGdex has no image", async () => {
    const responses = new Map<string, unknown>([
      [
        "https://api.tcgdex.net/v2/en/sets/swsh3",
        {
          id: "swsh3",
          name: "Darkness Ablaze",
          cards: [{ id: "swsh3-136", localId: "136", name: "Furret" }],
        },
      ],
      [
        "https://api.tcgdex.net/v2/en/cards/swsh3-136",
        {
          id: "swsh3-136",
          localId: "136",
          name: "Furret",
          category: "Pokemon",
          set: { id: "swsh3", name: "Darkness Ablaze" },
        },
      ],
    ]);

    const fetcher: typeof globalThis.fetch = async (input) => {
      const response = responses.get(String(input));
      return response ? new Response(JSON.stringify(response), { status: 200 }) : new Response(null, { status: 404 });
    };

    const observations = normalizeTcgdexObservationPayloads(
      await fetchTcgdexSetObservationPayloads({
        profile: tcgdexPokemonTcgProviderProfile,
        languageCode: "en",
        setId: "swsh3",
        fetch: fetcher,
      }),
    );

    expect(observations).toMatchObject([
      {
        normalized: {
          imageBaseUrl: null,
          imageUrls: [],
          productAssetSet: null,
          cardVariantKey: "standard",
          cardVariantLabel: "Standard Set",
          cardVariantSourceKey: null,
          cardVariantIsPrimaryImage: true,
          imageDisclaimer: null,
        },
      },
    ]);
  });

  it("normalizes a TCGdex image into Catalog Item-owned WebP variants during promotion", async () => {
    const storedAssets: Array<{
      key: string;
      body: Uint8Array;
      contentType: string;
      cacheControl?: string;
    }> = [];
    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === "https://assets.tcgdex.net/en/swsh/swsh3/136/high.webp") {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/webp" },
        });
      }

      return new Response(null, { status: 404 });
    };

    const assetSet = await normalizeTcgdexImageAsset({
      profile: tcgdexPokemonTcgProviderProfile,
      imageBaseUrl: "https://assets.tcgdex.net/en/swsh/swsh3/136",
      storageBaseKey: "catalog/items/cat_test/product-image",
      observedAt: "2026-05-19T00:00:00.000Z",
      fetcher,
      assetStorage: {
        async putObject(input) {
          storedAssets.push(input);
          return {
            key: input.key,
            publicUrl: `https://assets.chasesets.test/${input.key}`,
          };
        },
      },
      imageProcessor: testImageProcessor,
    });

    expect(assetSet.sourceHash).toBe("039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81");
    expect(storedAssets.map((asset) => asset.key)).toEqual([
      "catalog/items/cat_test/product-image/source-039058c6f2c0.webp",
      expect.stringMatching(
        /^catalog\/items\/cat_test\/product-image\/thumbnail-96w-1x-039058c6f2c0-card-shape-v1-[a-f0-9]{12}\.webp$/,
      ),
      expect.stringMatching(
        /^catalog\/items\/cat_test\/product-image\/thumbnail-192w-2x-039058c6f2c0-card-shape-v1-[a-f0-9]{12}\.webp$/,
      ),
      expect.stringMatching(
        /^catalog\/items\/cat_test\/product-image\/search-card-224w-1x-039058c6f2c0-card-shape-v1-[a-f0-9]{12}\.webp$/,
      ),
      expect.stringMatching(
        /^catalog\/items\/cat_test\/product-image\/search-card-448w-2x-039058c6f2c0-card-shape-v1-[a-f0-9]{12}\.webp$/,
      ),
      expect.stringMatching(
        /^catalog\/items\/cat_test\/product-image\/catalog-detail-480w-1x-039058c6f2c0-card-shape-v1-[a-f0-9]{12}\.webp$/,
      ),
      expect.stringMatching(
        /^catalog\/items\/cat_test\/product-image\/catalog-detail-960w-2x-039058c6f2c0-card-shape-v1-[a-f0-9]{12}\.webp$/,
      ),
    ]);
    expect(storedAssets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contentType: "image/webp",
          cacheControl: "public, max-age=31536000, immutable",
        }),
      ]),
    );
    expect(assetSet.variants).toHaveLength(6);
  });

  it("fetches a same-id English mirror entity from the explicit English locale", async () => {
    const requestedUrls: string[] = [];
    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://api.tcgdex.net/v2/en/sets/sv1a") {
        return new Response(JSON.stringify({ id: "sv1a", name: "Triplet Beat" }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    };

    await expect(
      fetchTcgdexEnglishMirrorEntity({
        profile: tcgdexPokemonTcgProviderProfile,
        entity: "set",
        id: "sv1a",
        fetch: fetcher,
      }),
    ).resolves.toEqual({ id: "sv1a", name: "Triplet Beat" });
    expect(requestedUrls).toEqual(["https://api.tcgdex.net/v2/en/sets/sv1a"]);
  });

  it("returns null when the English mirror endpoint does not exist for a Japanese-only set", async () => {
    const fetcher: typeof globalThis.fetch = async () => new Response(null, { status: 404 });

    await expect(
      fetchTcgdexEnglishMirrorEntity({
        profile: tcgdexPokemonTcgProviderProfile,
        entity: "card",
        id: "sv1a-001",
        fetch: fetcher,
      }),
    ).resolves.toBeNull();
  });

  it.each(["https://tcgplayer-cdn.tcgplayer.com/product/1", "https://synthetic.invalid/en/swsh/swsh3/136"])(
    "never asks %s for a card's picture",
    async (imageBaseUrl) => {
      const fetcher = vi.fn<typeof globalThis.fetch>();
      const putObject = vi.fn();
      await expect(
        normalizeTcgdexImageAsset({
          profile: tcgdexPokemonTcgProviderProfile,
          imageBaseUrl,
          storageBaseKey: "catalog/items/cat_test/product-image",
          observedAt: "2026-05-19T00:00:00.000Z",
          fetcher,
          assetStorage: { putObject },
        }),
      ).rejects.toMatchObject({ name: "PictureHostRefusedError" });
      expect(fetcher).not.toHaveBeenCalled();
      expect(putObject).not.toHaveBeenCalled();
    },
  );

  it.each(["its answer", "the rest of the picture"])("stops waiting for %s after 15 seconds", async (part) => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    // Like fetch, the synthetic host gives up only when its signal tells it to.
    const fetcher: typeof globalThis.fetch = (_url, init) => {
      const aborted = new Promise<never>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );
      setTimeout(() => limit.abort(new DOMException("Synthetic limit.", "TimeoutError")));
      return part === "its answer"
        ? aborted
        : Promise.resolve(new Response(new ReadableStream({ pull: () => aborted })));
    };
    try {
      await expect(
        normalizeTcgdexImageAsset({
          profile: tcgdexPokemonTcgProviderProfile,
          imageBaseUrl: "https://assets.tcgdex.net/en/swsh/swsh3/136",
          storageBaseKey: "catalog/items/cat_test/product-image",
          observedAt: "2026-05-19T00:00:00.000Z",
          fetcher,
          assetStorage: { putObject: vi.fn() },
        }),
      ).rejects.toMatchObject({ message: "Synthetic limit.", cause: { code: "transport-failed" } });
      expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each(["says it has", "turns out to have"])("takes no picture that %s more than 10 MiB", async (how) => {
    const part = new Uint8Array(4 * 1024 * 1024);
    let sent = 0;
    const fetcher: typeof globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            sent += 1;
            controller.enqueue(part);
          },
        }),
        { headers: how === "says it has" ? { "content-length": String(10 * 1024 * 1024 + 1) } : {} },
      );
    await expect(
      normalizeTcgdexImageAsset({
        profile: tcgdexPokemonTcgProviderProfile,
        imageBaseUrl: "https://assets.tcgdex.net/en/swsh/swsh3/136",
        storageBaseKey: "catalog/items/cat_test/product-image",
        observedAt: "2026-05-19T00:00:00.000Z",
        fetcher,
        assetStorage: { putObject: vi.fn() },
      }),
    ).rejects.toMatchObject({ message: "response-too-large", cause: { code: "response-too-large" } });
    expect(sent).toBeLessThanOrEqual(5);
  });

  it("fails promotion asset normalization when a declared high quality asset cannot be mirrored", async () => {
    const fetcher: typeof globalThis.fetch = async (input) =>
      String(input) === "https://assets.tcgdex.net/en/swsh/swsh3/136/high.webp"
        ? new Response(null, { status: 502 })
        : new Response(null, { status: 404 });

    await expect(
      normalizeTcgdexImageAsset({
        profile: tcgdexPokemonTcgProviderProfile,
        imageBaseUrl: "https://assets.tcgdex.net/en/swsh/swsh3/136",
        storageBaseKey: "catalog/items/cat_test/product-image",
        observedAt: "2026-05-19T00:00:00.000Z",
        fetcher,
        assetStorage: {
          async putObject() {
            throw new Error("unexpected storage call");
          },
        },
      }),
    ).rejects.toThrow(
      "TCGdex asset request failed with 502 for https://assets.tcgdex.net/en/swsh/swsh3/136/high.webp.",
    );
  });
});

function normalizeTcgdexObservationPayloads(payloads: readonly TcgdexObservationPayload[]) {
  const contract = requireCatalogProviderSourceObservationMappingContract("tcgdex");
  return payloads.map(({ observedAt, payload }) =>
    requireCatalogProviderSourceObservation({
      contract,
      payload,
      observedAt,
    }),
  );
}
