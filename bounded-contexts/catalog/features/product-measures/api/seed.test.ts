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

    expect(productMeasures.upsertProfile).toHaveBeenCalledTimes(18);
    const profiles = productMeasures.upsertProfile.mock.calls.map(([profile]) => profile);
    expect(profiles.find((profile) => profile.key === "one-piece-raw-single")).toEqual({
      ...profiles.find((profile) => profile.key === "pokemon-raw-single"),
      profileId: "pmp_seed_one_piece_raw_single",
      key: "one-piece-raw-single",
      name: "One Piece raw single",
      matchBlueprintId: catalogSeedIds.blueprints.onePieceCardPrint,
    });
    expect(profiles.find((profile) => profile.key === "one-piece-booster-box")).toEqual({
      ...profiles.find((profile) => profile.key === "pokemon-booster-box"),
      profileId: "pmp_seed_one_piece_booster_box",
      key: "one-piece-booster-box",
      name: "One Piece booster box",
      matchBlueprintId: catalogSeedIds.blueprints.onePieceSealedProduct,
      matchCategoryIds: [catalogSeedIds.categories.onePieceBoosterBoxes],
    });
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
      "pokemon-booster-box": ["rigid"],
      "pokemon-elite-trainer-box": ["rigid"],
      "magic-raw-single": ["bendable"],
      "magic-psa-slab": ["rigid"],
      "magic-graded-slab": ["rigid"],
      "magic-booster-pack": [],
      "magic-booster-box": ["rigid"],
      "one-piece-raw-single": ["bendable"],
      "one-piece-graded-slab": ["rigid"],
      "one-piece-booster-box": ["rigid"],
      "lorcana-raw-single": ["bendable"],
      "lorcana-graded-slab": ["rigid"],
      "yugioh-raw-single": ["bendable"],
      "yugioh-graded-slab": ["rigid"],
    });
  });
});
