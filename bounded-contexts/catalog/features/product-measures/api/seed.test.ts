import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { normalizeProfile } from "../domain/profile";
import { seededProductMeasureProfiles } from "./seed";

const profiles = seededProductMeasureProfiles();

describe("product measure seed", () => {
  it("seeds the reusable profiles", () => {
    expect(profiles).toHaveLength(34);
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
    expect(new Set(profiles.map(({ profileId }) => profileId)).size).toBe(34);
    expect(new Set(profiles.map(({ key }) => key)).size).toBe(34);
  });

  it("measures sealed products by the form their imports record", () => {
    const { blueprints, fields, categories } = catalogSeedIds;
    const sealedBlueprints = Object.entries(blueprints).filter(([name]) => name.endsWith("SealedProduct"));
    expect(sealedBlueprints).toHaveLength(5);
    const listed: Record<string, readonly (readonly [string, number])[]> = {
      magicSealedProduct: [
        ["commander-deck", 12],
        ["bundle", 23.2],
        ["starter-kit", 11.6],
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
        [["booster-pack", 0.9] as const, ["booster-box", 27] as const, ...(listed[name] ?? [])].map(
          ([value, weight]) => ({
            matchFieldValues: [{ fieldId: fields.sealedProductForm, value }],
            unitWeightOunces: weight,
          }),
        ),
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
    expect(profiles.find(({ key }) => key === "magic-booster-box")).toMatchObject({ unitLengthInches: 5.5 });
  });

  it("says which sealed sizes the maker states, so that a measured one can take their place", () => {
    const stated = profiles.filter(({ confidence }) => confidence === "provider").map(({ key }) => key);
    expect(stated).toEqual([
      "magic-commander-deck",
      "magic-bundle",
      "magic-starter-kit",
      "lorcana-starter-deck",
      "lorcana-trove",
      "lorcana-gift-set",
    ]);
  });

  it("measures the raw and graded copies of every game's cards alike", () => {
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
    expect(cards.map(([name]) => name)).toContain("yugiohCardPrint");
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
    });
  });
});
