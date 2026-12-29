import { describe, expect, it, vi } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { CatalogServices } from "../../../support/authoring-support/services";
import { seedProductMeasureProfiles } from "./seed";

function createSeedServices() {
  const productMeasures = {
    upsertProfile: vi.fn<CatalogServices["productMeasures"]["upsertProfile"]>(),
  };

  return {
    services: {
      productMeasures,
    } as unknown as CatalogServices,
    productMeasures,
  };
}

describe("product measure seed", () => {
  it("seeds the reusable profiles", async () => {
    const { services, productMeasures } = createSeedServices();

    await seedProductMeasureProfiles(services);

    expect(productMeasures.upsertProfile).toHaveBeenCalledTimes(32);
    const profiles = productMeasures.upsertProfile.mock.calls.map(([profile]) => profile);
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
    expect(new Set(profiles.map(({ profileId }) => profileId)).size).toBe(32);
    expect(new Set(profiles.map(({ key }) => key)).size).toBe(32);
  });

  it("measures every game's booster packs and boxes by the form its imports record", async () => {
    const { services, productMeasures } = createSeedServices();

    await seedProductMeasureProfiles(services);

    const { blueprints, fields, categories } = catalogSeedIds;
    const profiles = productMeasures.upsertProfile.mock.calls.map(([profile]) => profile);
    const sealedBlueprints = Object.entries(blueprints).filter(([name]) => name.endsWith("SealedProduct"));
    expect(sealedBlueprints).toHaveLength(5);
    for (const [name, blueprintId] of sealedBlueprints) {
      // Imports used to record these two games' forms as a Card Variant, and items still hold them there.
      const fieldIds = ["pokemonSealedProduct", "magicSealedProduct"].includes(name)
        ? [fields.cardVariant, fields.sealedProductForm]
        : [fields.sealedProductForm];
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
      ).toEqual([
        ...fieldIds.map((fieldId) => ({
          matchFieldValues: [{ fieldId, value: "booster-pack" }],
          unitWeightOunces: 0.9,
        })),
        ...fieldIds.map((fieldId) => ({
          matchFieldValues: [{ fieldId, value: "booster-box" }],
          unitWeightOunces: 27,
        })),
      ]);
      // A profile that asked for the Blueprint alone would size every sealed product alike.
      for (const { key, matchFieldValues, matchCategoryIds } of matching)
        expect((matchFieldValues ?? matchCategoryIds)?.length, key).toBe(1);
    }
    // Imports put every Magic sealed product in this Category, whatever it is.
    expect(profiles.flatMap(({ matchCategoryIds }) => matchCategoryIds ?? [])).not.toContain(
      categories.magicBoosterPacks,
    );
  });

  it("measures the raw and graded copies of every game's cards alike", async () => {
    const { services, productMeasures } = createSeedServices();

    await seedProductMeasureProfiles(services);

    const { form } = catalogSeedIds.dimensions;
    const profiles = productMeasures.upsertProfile.mock.calls.map(([profile]) => profile);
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

  it("flags seeded profiles with physical properties only", async () => {
    const { services, productMeasures } = createSeedServices();

    await seedProductMeasureProfiles(services);

    const flagsByProfileKey = Object.fromEntries(
      productMeasures.upsertProfile.mock.calls.map(([profile]) => [profile.key, profile.physicalFlags]),
    );
    expect(flagsByProfileKey).toEqual({
      "pokemon-raw-single": ["bendable"],
      "pokemon-psa-slab": ["rigid"],
      "pokemon-graded-slab": ["rigid"],
      "pokemon-booster-pack": [],
      "pokemon-booster-pack-card-variant": [],
      "pokemon-booster-pack-category": [],
      "pokemon-booster-box": ["rigid"],
      "pokemon-booster-box-card-variant": ["rigid"],
      "pokemon-booster-box-category": ["rigid"],
      "pokemon-elite-trainer-box": ["rigid"],
      "magic-raw-single": ["bendable"],
      "magic-psa-slab": ["rigid"],
      "magic-graded-slab": ["rigid"],
      "magic-booster-pack": [],
      "magic-booster-pack-card-variant": [],
      "magic-booster-box": ["rigid"],
      "magic-booster-box-card-variant": ["rigid"],
      "magic-booster-box-category": ["rigid"],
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
      "yugioh-raw-single": ["bendable"],
      "yugioh-graded-slab": ["rigid"],
      "yugioh-booster-pack": [],
      "yugioh-booster-box": ["rigid"],
    });
  });
});
