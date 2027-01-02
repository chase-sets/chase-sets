import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { normalizeProfile } from "../domain/profile";
import { seededProductMeasureProfiles } from "./seed";

const profiles = seededProductMeasureProfiles();

describe("product measure seed", () => {
  it("seeds the reusable profiles", () => {
    expect(profiles).toHaveLength(37);
    for (const profile of profiles) expect(normalizeProfile(profile), profile.key).toMatchObject(profile);
    expect(profiles.find((profile) => profile.key === "one-piece-raw-single")).toEqual({
      ...profiles.find((profile) => profile.key === "pokemon-raw-single"),
      profileId: "pmp_seed_one_piece_raw_single",
      key: "one-piece-raw-single",
      name: "One Piece raw single",
      matchBlueprintId: catalogSeedIds.blueprints.onePieceCardPrint,
    });
    expect(profiles.find((profile) => profile.key === "one-piece-booster-box-category")).toEqual({
      ...profiles.find((profile) => profile.key === "pokemon-booster-box-category"),
      profileId: "pmp_seed_one_piece_booster_box_category",
      key: "one-piece-booster-box-category",
      name: "One Piece booster box by category",
      matchBlueprintId: catalogSeedIds.blueprints.onePieceSealedProduct,
      matchCategoryIds: [catalogSeedIds.categories.onePieceBoosterBoxes],
    });
    expect(new Set(profiles.map(({ profileId }) => profileId)).size).toBe(37);
    expect(new Set(profiles.map(({ key }) => key)).size).toBe(37);
  });

  it("measures sealed products by the form their imports record", () => {
    const { blueprints, fields, categories } = catalogSeedIds;
    const sealedBlueprints = Object.entries(blueprints).filter(([name]) => name.endsWith("SealedProduct"));
    expect(sealedBlueprints).toHaveLength(5);
    const listed: Record<string, readonly (readonly [string, number])[]> = {
      magicSealedProduct: [
        ["commander-deck", 14],
        ["bundle", 30.8],
        ["starter-kit", 12.9],
        ["collector-booster-box", 14.5],
      ],
      lorcanaSealedProduct: [
        ["starter-deck", 6.7],
        ["trove", 16.7],
        ["gift-set", 10.2],
      ],
    };
    for (const [name, blueprintId] of sealedBlueprints) {
      const matching = profiles.filter(({ matchBlueprintId }) => matchBlueprintId === blueprintId);
      expect(
        matching
          .filter(({ matchFieldValues }) => matchFieldValues)
          .map(({ matchFieldValues, matchCategoryIds, unitWeightOunces }) => ({
            matchFieldValues,
            matchCategoryIds,
            unitWeightOunces,
          })),
        name,
      ).toEqual(
        [
          ["booster-pack", name === "magicSealedProduct" ? 1.2 : 0.9] as const,
          ["booster-box", name === "magicSealedProduct" ? 39.4 : 27] as const,
          ...(listed[name] ?? []),
        ].map(([value, weight]) => ({
          matchFieldValues: [{ fieldId: fields.sealedProductForm, value }],
          unitWeightOunces: weight,
        })),
      );
      // A profile that asked for the Blueprint alone would size every sealed product alike.
      for (const { key, matchFieldValues, matchCategoryIds } of matching)
        expect((matchFieldValues ?? matchCategoryIds)?.length, key).toBe(1);
    }
    // Imports put every Magic sealed product in this Category, whatever it is.
    expect(profiles.flatMap(({ matchCategoryIds }) => matchCategoryIds ?? [])).not.toContain(
      categories.magicBoosterPacks,
    );
  });

  it("gives a Lorcana booster box the length its maker states, not a Magic box's", () => {
    const boxes = profiles.filter(({ key }) => key.startsWith("lorcana-booster-box"));
    expect(boxes).toHaveLength(2);
    for (const box of boxes)
      expect(box, box.key).toMatchObject({ unitLengthInches: 8.2, unitWidthInches: 5, unitHeightInches: 1.6 });
    expect(profiles.find(({ key }) => key === "one-piece-booster-box")).toMatchObject({ unitLengthInches: 5.5 });
  });

  // One product of each shape, in inches and ounces, as wpn.wizards.com and ravensburger.de state it.
  it.each([
    ["magic-booster-pack", "Bloomburrow Collector Booster", [5.236, 2.559, 0.276], 1.06],
    ["magic-booster-pack", "Edge of Eternities Collector Booster", [4.882, 2.756, 0.236], 1.14],
    ["magic-booster-pack", "Commander Masters Draft Booster", [4.724, 2.52, 0.039], 1.2],
    ["magic-booster-box", "Bloomburrow Play Booster Display", [8.189, 5, 2.913], 39.36],
    ["magic-booster-box", "Dominaria United Set Booster Display", [8.425, 4.252, 4.055], 36.8],
    ["magic-booster-box", "Commander Masters Set Booster Display", [10.394, 5.197, 4.094], 28.8],
    ["magic-booster-box-category", "Bloomburrow Play Booster Display", [8.189, 5, 2.913], 39.36],
    ["magic-collector-booster-box", "Bloomburrow Collector Booster Display", [5.512, 5, 1.457], 12.74],
    ["magic-collector-booster-box", "Assassin's Creed Collector Booster Display", [5.512, 5.315, 0.787], 7.03],
    ["magic-collector-booster-box", "Doctor Who Collector Booster Display", [5.591, 4.882, 1.496], 14.44],
    ["magic-commander-deck", "Outlaws of Thunder Junction Commander Deck", [7.638, 5.394, 3.268], 13.91],
    ["magic-commander-deck", "Tales of Middle-earth Commander Deck", [7.52, 5.512, 3.307], 11.54],
    ["magic-commander-deck", "March of the Machine Commander Deck", [7.756, 7.047, 2.087], 12.88],
    ["magic-bundle", "Murders at Karlov Manor Bundle", [7.362, 6.496, 3.465], 30.72],
    ["magic-bundle", "Edge of Eternities Bundle", [7.598, 5.394, 3.504], 22.26],
    ["magic-bundle", "The Hobbit Bundle", [7.717, 5.591, 3.504], 20.39],
    ["magic-starter-kit", "Assassin's Creed Starter Kit", [7.638, 7.008, 1.732], 12.88],
    ["lorcana-starter-deck", "Azurite Sea Starter Deck", [6.221, 3.78, 1.142], 0],
  ])("sizes %s for the %s its maker sells", (key, _product, [length, width, height], weight) => {
    const profile = profiles.find((candidate) => candidate.key === key);
    expect(profile?.unitLengthInches).toBeGreaterThanOrEqual(length!);
    expect(profile?.unitWidthInches).toBeGreaterThanOrEqual(width!);
    expect(profile?.unitHeightInches).toBeGreaterThanOrEqual(height!);
    expect(profile?.unitWeightOunces).toBeGreaterThanOrEqual(weight);
  });

  it("leaves the booster packs of games whose makers state no size as they were", () => {
    const packs = profiles.filter(({ key }) => /-booster-pack(?:-category)?$/u.test(key) && !key.startsWith("magic-"));
    expect(packs).toHaveLength(5);
    for (const pack of packs)
      expect(pack, pack.key).toMatchObject({
        unitLengthInches: 5,
        unitWidthInches: 2.75,
        unitHeightInches: 0.18,
        unitWeightOunces: 0.9,
        confidence: "conservative-estimate",
      });
  });

  it("says which sealed sizes the maker states, so that a measured one can take their place", () => {
    const stated = profiles.filter(({ confidence }) => confidence === "provider").map(({ key }) => key);
    expect(stated).toEqual([
      "magic-booster-pack",
      "magic-booster-box",
      "magic-booster-box-category",
      "magic-commander-deck",
      "magic-bundle",
      "magic-starter-kit",
      "magic-collector-booster-box",
      "lorcana-starter-deck",
      "lorcana-trove",
      "lorcana-gift-set",
    ]);
  });

  it("measures the raw and graded copies of every card alike, whatever its game or of none", () => {
    const { form } = catalogSeedIds.dimensions;
    const measuresOf = (blueprintId: string, optionId: string) =>
      profiles
        .filter(
          ({ matchBlueprintId, matchCategoryIds, matchSelectedOptions }) =>
            matchBlueprintId === blueprintId &&
            !matchCategoryIds?.length &&
            JSON.stringify(matchSelectedOptions) === JSON.stringify([{ dimensionId: form.dimensionId, optionId }]),
        )
        .map(({ profileId, key, name, matchBlueprintId, ...measure }) => measure);
    const { pokemonCardSingle, ...others } = catalogSeedIds.blueprints;
    const cards = Object.entries(others).filter(([name]) => !name.endsWith("SealedProduct"));
    expect(cards.map(([name]) => name)).toEqual(expect.arrayContaining(["yugiohCardPrint", "collectibleCard"]));
    for (const optionId of [form.optionIds.raw, form.optionIds.graded]) {
      const expected = measuresOf(pokemonCardSingle, optionId);
      expect(expected).toHaveLength(1);
      for (const [name, blueprintId] of cards) expect(measuresOf(blueprintId, optionId), name).toEqual(expected);
    }
  });

  it("flags seeded profiles with physical properties only", () => {
    const flagsByProfileKey = Object.fromEntries(profiles.map((profile) => [profile.key, profile.physicalFlags]));
    expect(flagsByProfileKey).toEqual({
      "pokemon-raw-single": ["bendable"],
      "pokemon-psa-slab": ["rigid"],
      "pokemon-graded-slab": ["rigid"],
      "pokemon-booster-pack": [],
      "pokemon-booster-pack-category": [],
      "pokemon-booster-box": ["rigid"],
      "pokemon-booster-box-category": ["rigid"],
      "pokemon-elite-trainer-box": ["rigid"],
      "magic-raw-single": ["bendable"],
      "magic-psa-slab": ["rigid"],
      "magic-graded-slab": ["rigid"],
      "magic-booster-pack": [],
      "magic-booster-box": ["rigid"],
      "magic-booster-box-category": ["rigid"],
      "magic-commander-deck": ["rigid"],
      "magic-bundle": ["rigid"],
      "magic-starter-kit": ["rigid"],
      "magic-collector-booster-box": ["rigid"],
      "one-piece-raw-single": ["bendable"],
      "one-piece-graded-slab": ["rigid"],
      "one-piece-booster-pack": [],
      "one-piece-booster-box": ["rigid"],
      "one-piece-booster-box-category": ["rigid"],
      "lorcana-raw-single": ["bendable"],
      "lorcana-graded-slab": ["rigid"],
      "lorcana-booster-pack": [],
      "lorcana-booster-box": ["rigid"],
      "lorcana-booster-box-category": ["rigid"],
      "lorcana-starter-deck": ["rigid"],
      "lorcana-trove": ["rigid"],
      "lorcana-gift-set": ["rigid"],
      "yugioh-raw-single": ["bendable"],
      "yugioh-graded-slab": ["rigid"],
      "yugioh-booster-pack": [],
      "yugioh-booster-box": ["rigid"],
      "collectible-card-raw-single": ["bendable"],
      "collectible-card-graded-slab": ["rigid"],
    });
  });
});
